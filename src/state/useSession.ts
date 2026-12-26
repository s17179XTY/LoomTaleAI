import { create } from 'zustand';
import { db, newId } from '../core/storage/db';
import { readRecentPlays, recordRecentPlay } from './useRecentPlay';
import { useComposer } from './useComposer';
import { CHAT_IMAGE_ASSET_PREFIX, deleteChatMessages, validateChatImages, type ChatImage } from '../core/storage/chatImages';
import { PARTIAL_REPLY_KEY } from '../core/storage/chatCopies';
import { rememberRoute, selectReplyPath } from '../core/storage/replyVersions';
import { sniffImageMime } from '../core/storage/imageHeader';
import type { ConfigRecord, MemoryOrigin, MemoryRecord, MessageRecord, ThinkingLevel } from '../core/storage/types';
import {
  DEFAULT_CAPABILITY, DEFAULT_CONTEXT_LIMIT, DEFAULT_CONTEXT_MODE, DEFAULT_PARAMS,
  DEFAULT_SUMMARY_BATCH, DEFAULT_SUMMARY_TRIGGER, SETTING_CONTEXT_LIMIT, SETTING_CONTEXT_MODE,
  SETTING_SUMMARY_BATCH, SETTING_SUMMARY_ENABLED, SETTING_SUMMARY_TRIGGER,
  SUMMARY_FAIL_LIMIT, SUMMARY_MAX_CHARS, SUMMARY_MAX_PAIRS_PER_RUN, SUMMARY_TARGET_PERCENT,
  SUMMARY_TRIGGER_MAX, SUMMARY_TRIGGER_MIN,
  type ContextMode,
} from '../core/storage/types';
import { assemble } from '../core/assembler/assemble';
import { estimateTokens } from '../core/assembler/budget';
import { buildExchanges, computeWindow, coveredMessageIds, type Exchange } from '../core/assembler/window';
import { planSummaryGroups } from '../core/assembler/summaryPlan';
import { skeletonSummary, summarizePairs, type SummaryPart } from '../core/assembler/summarize';
import { IMAGE_INPUT_UNSUPPORTED, isAbortError, type ChatImagePart, type ChatMessage, type ProviderAdapter, type ProviderConfig } from '../core/providers/types';
import { ensureSeedCard, listCards, loadCardPackage, worldbookOf } from '../core/storage/cardRepo';
import { findText } from '../core/cards/package';
import { getActive } from '../core/storage/providerRepo';
import {
  availableThinkingLevels, readChatThinkingValue, resolveThinkingLevel, withChatThinkingValue,
} from '../core/providers/thinking';
import { displayRules, loadRulesForChat, promptRules } from '../core/storage/regexRepo';
import { applyRegexRules, stripThink, type RegexRule } from '../core/cards/regex';
import { addSummary, deleteSummary, listSummaryCoverage, summariesForPath, toSummaryItems, trimSummaries, updateSummaryText } from '../core/storage/memoryStore';
import { listEnabledMods } from '../core/storage/modRepo';
import { migrateMemorySchema } from '../core/storage/migrate';
import { adapterFor } from '../core/providers/registry';
import type { CardPackage } from '../core/cards/package';
import type { AssembledRequest, EntrySource, ModItem, SummaryItem } from '../core/assembler/types';

export const NO_MODEL_LABEL = '尚未选择模型';
const NO_MODEL_ERROR = '尚未选择模型。请到设置添加服务商并选择一个模型，草稿已保留。';
// 留出信封与 AES-GCM/base64 开销，避免单条摘要超过云端 256 KiB 密文上限。
const SUMMARY_MAX_SYNC_BYTES = 160 * 1024;
const MAX_REQUEST_IMAGE_BYTES = 16 * 1024 * 1024;

function imageBase64(bytes: Uint8Array): string {
  // 按 3 的倍数编码，避免大数组一次展开或在中间产生 base64 填充。
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x6000) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 0x6000))));
  }
  return parts.join('');
}

async function resolvePromptMessages(assembled: AssembledRequest, signal: AbortSignal): Promise<ChatMessage[]> {
  const target = db;
  const cached = new Map<string, { image: ChatImagePart; size: number }>();
  const messages: ChatMessage[] = [];
  let bytesInRequest = 0;
  for (const { role, content, position, imageAssetIds } of assembled.entries) {
    const message: ChatMessage = { role, content, position };
    if (imageAssetIds?.length) {
      message.images = [];
      for (const id of imageAssetIds) {
        signal.throwIfAborted();
        let loaded = cached.get(id);
        if (!loaded) {
          const row = await target.assets.get(id);
          if (!row?.bytes?.byteLength) throw new Error('有聊天图片尚未下载或已丢失。请先同步图片，再重试。');
          if (bytesInRequest + row.bytes.byteLength > MAX_REQUEST_IMAGE_BYTES) {
            throw new Error('上下文中的图片总量过大。请减少本轮图片或缩小上下文窗口。');
          }
          const bytes = new Uint8Array(row.bytes);
          const mime = sniffImageMime(bytes);
          if (!mime || mime !== row.mime) throw new Error('有聊天图片损坏，未发送模型请求。');
          loaded = { image: { mime, base64: imageBase64(bytes) }, size: bytes.byteLength };
          cached.set(id, loaded);
        }
        bytesInRequest += loaded.size;
        if (bytesInRequest > MAX_REQUEST_IMAGE_BYTES) throw new Error('上下文中的图片总量过大。请减少本轮图片或缩小上下文窗口。');
        message.images.push(loaded.image);
      }
    }
    messages.push(message);
  }
  return messages;
}

interface RevertInput {
  message: MessageRecord;
  images: readonly ChatImage[];
  composerText?: string;
}

async function undoPendingInput(input: RevertInput, vars?: Record<string, string>) {
  const target = db;
  const { message, images, composerText } = input;
  const chatId = message.chatId;
  await target.transaction('rw', [target.chats, target.assets, target.messages, target.localDrafts], async () => {
    await deleteChatMessages([message], target);
    await target.chats.update(chatId, {
      currentLeafId: message.parentId, updatedAt: Date.now(), ...(vars ? { vars } : {}),
    });
    if (composerText !== undefined) {
      if (composerText) await target.localDrafts.put({ chatId, part: 'text', text: composerText });
      if (images.length) await target.localDrafts.put({ chatId, part: 'images', images });
    }
  });
  if (target === db && composerText !== undefined) await useComposer.getState().load(chatId);
}

// 只允许 Vitest 注入测试夹具；应用没有内置或备用模拟模型。
let injectedAdapter: ProviderAdapter | null = null;
export function setAdapter(a: ProviderAdapter | null): void {
  if (import.meta.env.MODE === 'test') injectedAdapter = a;
}
const testAdapter = () => import.meta.env.MODE === 'test' ? injectedAdapter : null;

/** 目前這輪生成的取消把手。使用者按「停止」就是 abort 它。 */
let currentAbort: AbortController | null = null;

/** 摘要壓縮的取消把手（與主生成分開，但一樣可以被「停止」打斷） */
let summarizeAbort: AbortController | null = null;

/** 同一段連續失敗幾次（key = chatId|第一批的訊息 id）。連續失敗 SUMMARY_FAIL_LIMIT 次就退化成本地骨架 */
const summaryFailures = new Map<string, number>();

export interface ContextSettings {
  mode: ContextMode;
  limit: number;
  summaryEnabled: boolean;
  batch: number;
  /** 上下文占用达到这个百分比就主动压缩旧对话（默认 90，上限 92） */
  triggerPercent: number;
}

export async function readContextSettings(): Promise<ContextSettings> {
  const [mode, limit, enabled, batch, trigger] = await Promise.all([
    db.settings.get(SETTING_CONTEXT_MODE).catch(() => undefined),
    db.settings.get(SETTING_CONTEXT_LIMIT).catch(() => undefined),
    db.settings.get(SETTING_SUMMARY_ENABLED).catch(() => undefined),
    db.settings.get(SETTING_SUMMARY_BATCH).catch(() => undefined),
    db.settings.get(SETTING_SUMMARY_TRIGGER).catch(() => undefined),
  ]);
  const n = Number(limit?.value ?? DEFAULT_CONTEXT_LIMIT);
  const b = Number(batch?.value ?? DEFAULT_SUMMARY_BATCH);
  const t = Number(trigger?.value ?? DEFAULT_SUMMARY_TRIGGER);
  return {
    mode: mode?.value === 'all' ? 'all' : DEFAULT_CONTEXT_MODE,
    limit: Number.isInteger(n) && n >= 1 ? n : DEFAULT_CONTEXT_LIMIT,
    summaryEnabled: enabled?.value !== '0',
    batch: Number.isInteger(b) && b >= 1 ? b : DEFAULT_SUMMARY_BATCH,
    triggerPercent: Number.isFinite(t) && t >= SUMMARY_TRIGGER_MIN && t <= SUMMARY_TRIGGER_MAX
      ? t
      : DEFAULT_SUMMARY_TRIGGER,
  };
}

function formatDateLabel(messages: MessageRecord[]): string {
  const fmt = (ts: number) => {
    const d = new Date(ts);
    return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')}`;
  };
  if (messages.length === 0) return '';
  const first = fmt(messages[0].createdAt);
  const last = fmt(messages[messages.length - 1].createdAt);
  return first === last ? first : `${first} ~ ${last}`;
}


export function isStreamingAbortable(): boolean {
  return currentAbort !== null;
}

export interface SessionState {
  ready: boolean;
  cardId: string | null;
  cardName: string;
  card: CardPackage | null;
  modelLabel: string;
  /** 當前模型支援的思考檔位（沒啟用＝空陣列，⋮ 菜單就不顯示） */
  thinkingLevels: ThinkingLevel[];
  /** 當前對話實際生效的思考檔位（發送值）；null = 不傳 reasoning_effort */
  thinkingLevel: string | null;
  /** 設定當前對話的思考檔位；null = 回到模型配置的預設 */
  setThinkingLevel: (value: string | null) => Promise<void>;
  regexRules: RegexRule[];
  cardUiHtml: string | null;
  memoryCount: number;
  memories: MemoryRecord[];
  openChat: (chatId: string, trackVisit?: boolean) => Promise<void>;
  newChat: () => Promise<void>;
  renameChat: (chatId: string, title: string) => Promise<void>;
  deleteChat: (chatId: string) => Promise<void>;
  deleteMessage: (messageId: string) => Promise<void>;
  removeMemory: (id: string) => Promise<void>;
  editMemory: (id: string, text: string) => Promise<void>;
  chatId: string | null;
  messages: MessageRecord[];
  draft: string;
  streaming: boolean;
  /** 正在把掉出窗口的交换压成摘要（期间禁止发送） */
  summarizing: boolean;
  /** 在第一个字之前按了停止：把使用者刚发的那句放回输入框，让他们改完再发 */
  restoreInput: string | null;
  restoreImages: readonly ChatImage[];
  consumeRestoreInput: () => void;
  error: string | null;
  init: () => Promise<void>;
  /** 換庫 / 清空本機資料 / 登出之後把整份會話狀態歸零（避免還顯示上一個帳號的卡片與對話） */
  reset: () => void;
  openCard: (cardId: string, trackVisit?: boolean) => Promise<void>;
  reloadCard: () => Promise<void>;
  /** 換庫 / 同步之後把畫面上的資料重讀一次（沒有它就會「同步完 UI 沒更新」） */
  reload: () => Promise<void>;
  refreshModelLabel: () => Promise<void>;
  restartSummary: () => void;
  /** 上下文占用预览（HUD 用）：跑一次本地组装，不发请求 */
  preview: () => Promise<ContextPreview>;
  startFromUi: (cardId: string, prompt: string) => Promise<void>;
  send: (text: string, images?: readonly ChatImage[], fromComposer?: boolean) => Promise<void>;
  /** 停止生成：保住已經吐出來的部分，不當成錯誤 */
  stop: () => void;
  branchTo: (messageId: string) => Promise<void>;
  switchReply: (from: string, to: string) => Promise<boolean>;
  regenerate: () => Promise<void>;
}

export interface ContextPreview {
  rows: { label: string; tokens: number }[];
  totalTokens: number;
  budget: number;
  droppedHistory: number;
  droppedWorldbook: number;
  windowCount: number;
  windowLimit: number | null;
  mode: ContextMode;
  summaryCount: number;
}

async function pathToLeaf(chatId: string, leafId: string | null): Promise<MessageRecord[]> {
  if (!leafId) return [];
  const all = await db.messages.where('chatId').equals(chatId).toArray();
  const byId = new Map(all.map((m) => [m.id, m]));
  const path: MessageRecord[] = [];
  let cur: MessageRecord | null = byId.get(leafId) ?? null;
  while (cur) {
    path.push(cur);
    const parentId: string | null = cur.parentId;
    cur = parentId ? byId.get(parentId) ?? null : null;
  }
  return path.reverse();
}

// 与请求组装使用同一覆盖判定：先选中当前路径，再隐藏删除标记，其他路线仍留在库中。
async function pathMemories(chatId: string, messages: MessageRecord[]) {
  const memories = summariesForPath(await listSummaryCoverage(chatId), messages)
    .filter((row) => row.origin !== 'deleted');
  return { memories, memoryCount: memories.length };
}

async function pathState(chatId: string, leafId: string | null) {
  const messages = await pathToLeaf(chatId, leafId);
  return { messages, ...await pathMemories(chatId, messages) };
}

function macroContext(cardName: string, persona: string) {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    user: '我',
    char: cardName,
    persona,
    date: now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()),
    time: pad(now.getHours()) + ':' + pad(now.getMinutes()),
    weekday: '周' + '日一二三四五六'[now.getDay()],
  };
}

/** 記憶托管是否開啟（＝要不要自動生成摘要；關掉就完全不生成、不注入摘要） */
export async function memoryEnabled(): Promise<boolean> {
  return (await readContextSettings()).summaryEnabled;
}

/**
 * assemble 按预算裁剪历史时，裁剪边界必须对齐到「交换」。
 *
 * assemble 是一条一条消息裁的（最旧的先裁），可能只把一对里的 user 裁掉、assistant 还留着。
 * 这里以「最后一条被裁掉的消息」为界，把它所在的整个交换都算窗口外，
 * 这样窗口外的那段才能整段进摘要库，不会出现「既没进提示词、也没进摘要」的黑洞。
 */
/**
 * iOS PWA 長時間聊天會被系統回收 WebProcess（黑屏 1~2 秒後自己回來）。
 * 串流中的內容只存在記憶體 draft，回來就整段被吞掉。
 * 做法：把「正在生成的回覆」定期塞進 chat.vars（同一筆 chats 列，寫入很輕），
 * 下次開對話時若發現它還在，就補成一條 incomplete 訊息，內容不會丟。
 */
interface PartialReply {
  parentId: string | null;
  raw: string;
  at: number;
}

function readPartialReply(vars: Record<string, string> | undefined): PartialReply | null {
  const raw = vars?.[PARTIAL_REPLY_KEY];
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<PartialReply>;
    if (typeof p.raw !== 'string' || !p.raw.trim()) return null;
    return { parentId: p.parentId ?? null, raw: p.raw, at: typeof p.at === 'number' ? p.at : 0 };
  } catch {
    return null;
  }
}

function withPartialReply(vars: Record<string, string> | undefined, partial: PartialReply | null): Record<string, string> {
  const next = { ...(vars ?? {}) };
  if (partial && partial.raw.trim()) next[PARTIAL_REPLY_KEY] = JSON.stringify(partial);
  else delete next[PARTIAL_REPLY_KEY];
  return next;
}

/** 開對話時把「上次被系統中斷的半條回覆」補回訊息樹（內容不吞） */
async function recoverPartialReply(
  chatId: string,
  path: MessageRecord[],
  vars: Record<string, string> | undefined,
): Promise<MessageRecord[]> {
  const partial = readPartialReply(vars);
  if (!partial) return path;
  try {
    const msg: MessageRecord = {
      id: newId('m_'), chatId, parentId: partial.parentId, role: 'assistant', raw: partial.raw,
      status: 'incomplete', tokensIn: 0, tokensOut: 0, model: 'recovered', createdAt: Date.now(),
    };
    await db.messages.add(msg);
    await db.chats.update(chatId, {
      currentLeafId: msg.id,
      updatedAt: Date.now(),
      vars: withPartialReply(vars, null),
    });
    return [...path, msg];
  } catch {
    return path;
  }
}

function trimHistoryToExchanges(messages: MessageRecord[], droppedIds: Set<string>): MessageRecord[] {
  if (droppedIds.size === 0) return messages;
  const exchanges = buildExchanges(messages.map((m) => ({ id: m.id, role: m.role })));
  const indexOf = new Map(messages.map((m, i) => [m.id, i]));
  let lastDropped = -1;
  messages.forEach((m, i) => {
    if (droppedIds.has(m.id)) lastDropped = i;
  });
  if (lastDropped < 0) return messages;
  for (const ex of exchanges) {
    const first = indexOf.get(ex.ids[0]) ?? -1;
    const end = first + ex.ids.length - 1;
    if (lastDropped >= first && lastDropped <= end) return messages.slice(end + 1);
  }
  return messages;
}

/** 一次装配的完整结果：提示词内容 + 窗口内外 + 预算（send / preview / 摘要判断共用） */
interface AssemblyResult {
  assembled: AssembledRequest;
  budget: number;
  summaries: SummaryItem[];
  mods: ModItem[];
  summaryWindowIds: string[];
  uncoveredDropped: number;
  window: {
    windowIds: string[];
    outsideIds: string[];
    mode: 'recent' | 'all';
    limit: number | null;
  };
}

export const useSession = create<SessionState>((set, get) => {
  /**
   * 把「攒够的交换」交给模型压成摘要。
   *
   * 使用者 2026-10-15 回饋後定稿：
   * - **已经压成摘要的消息绝不再进提示词**（否则原文 + 摘要双份注入，上下文只会越压越大）；
   *   压缩永远从「最后一条摘要覆盖的消息之后」开始，压过的不会重复压。
   * - 两种触发取先到者：① 掉出窗口的交换（必须压，否则直接丢失）；
   *   ② 上下文占用 ≥ summaryTriggerPercent（主动压到约 SUMMARY_TARGET_PERCENT）。
   * - `summaryBatchPairs` = **攒够几对，合成一条摘要**（不是每对一条）。
   * - 压缩结果**不比原文长**：模型摘要、本地骨架、原文保留三者取最短；都不更短就保留原文，
   *   避免「1 个字压成一整句」反而更占上下文。
   * - 失败不吞：连续失败 SUMMARY_FAIL_LIMIT 次 → 本地骨架兜底。
   */
  const ensureSummaries = async (input: {
    chatId: string;
    path: MessageRecord[];
    settings: ContextSettings;
    streamer: ProviderAdapter | null;
    cfg: { id: string; baseUrl: string; apiKey: string; extraHeaders: Record<string, string> };
    model: string;
    signal: AbortSignal;
    /** 本轮真正要发送的装配结果：窗口内外、占用与预算都以它为准（与 preview 同一套） */
    pre: AssemblyResult;
  }): Promise<number> => {
    const { chatId, path, settings, streamer, cfg, model, signal, pre } = input;
    if (!settings.summaryEnabled || path.length === 0) return 0;
    if (signal.aborted) return 0;

    const existing = summariesForPath(await listSummaryCoverage(chatId), path);
    const plan = planSummaryGroups({
      path: path.map((m) => ({ id: m.id, role: m.role, raw: m.raw, imageCount: m.imageAssetIds?.length })),
      windowIds: pre.summaryWindowIds,
      summaries: existing,
      totalTokens: pre.assembled.totalTokens,
      budget: pre.budget,
      triggerPercent: settings.triggerPercent,
      batchPairs: settings.batch,
      maxPairsPerRun: SUMMARY_MAX_PAIRS_PER_RUN,
      targetPercent: SUMMARY_TARGET_PERCENT,
    });
    const { groups, picked } = plan;
    if (picked.length === 0) return 0;

    const idxOf = new Map(path.map((m, i) => [m.id, i]));
    const rowsOfGroup = (g: Exchange[]): MessageRecord[] =>
      g.flatMap((ex) => ex.ids.map((id) => path[idxOf.get(id)!]));
    const payloads = groups.map((g) => rowsOfGroup(g).map((r) => ({ role: r.role, content: r.raw })));

    // 攒够 N 对合成一条时，允许的字数也按 N 放大：200 字装不下多条对话，会把信息压丢
    const maxChars = SUMMARY_MAX_CHARS * Math.max(1, ...groups.map((g) => g.length));
    const failKey = `${chatId}|${picked[0].ids[0]}`;
    const firstPickedIndex = idxOf.get(picked[0].ids[0]) ?? 0;
    const usable = existing.filter((row) => row.origin !== 'deleted'
      && row.toMessageId !== undefined && (idxOf.get(row.toMessageId) ?? Infinity) < firstPickedIndex);
    const previousTail = usable.length > 0
      ? (usable[usable.length - 1].assistantText ?? usable[usable.length - 1].text).slice(-200)
      : undefined;

    let modelParts: SummaryPart[] = [];
    let modelFailed = false;
    if (streamer) {
      const controller = new AbortController();
      summarizeAbort = controller;
      const relay = () => controller.abort();
      signal.addEventListener('abort', relay, { once: true });
      set({ summarizing: true });
      try {
        if (controller.signal.aborted) return 0;
        modelParts = await summarizePairs({
          adapter: streamer, cfg, model, pairs: payloads, previousTail, maxChars, signal: controller.signal,
        });
        summaryFailures.delete(failKey);
      } catch (err) {
        if (controller.signal.aborted || isAbortError(err)) return 0; // 使用者取消：不写入，下次再试
        const n = (summaryFailures.get(failKey) ?? 0) + 1;
        summaryFailures.set(failKey, n);
        if (n < SUMMARY_FAIL_LIMIT) return 0;                          // 还没到阈值：保留 pending，下次重试
        modelFailed = true;
      } finally {
        signal.removeEventListener('abort', relay);
        if (summarizeAbort === controller) summarizeAbort = null;
        set({ summarizing: false });
      }
    }

    for (let i = 0; i < groups.length; i += 1) {
      const rows = rowsOfGroup(groups[i]);
      const rawUser = rows.filter((r) => r.role === 'user').map((r) => r.raw).join('\n');
      const rawAssistant = rows.filter((r) => r.role === 'assistant').map((r) => r.raw).join('\n');
      // 「原文保留」：格式与摘要条目一致，长度就是原文本身，绝不会更大
      const verbatimText = `[用户] ${rawUser}\n[叙事] ${rawAssistant}`;
      const modelPart = modelFailed ? undefined : modelParts[i];
      const startNo = idxOf.get(rows[0].id)! + 1;
      const endNo = idxOf.get(rows[rows.length - 1].id)! + 1;
      const skeleton = skeletonSummary(payloads[i], startNo, endNo);

      const verbatim = { text: verbatimText, userText: rawUser, assistantText: rawAssistant, origin: 'verbatim' as MemoryOrigin };
      let best = verbatim;
      if (modelPart && !modelPart.incomplete) {
        const modelChoice = {
          text: modelPart.userText
            ? `[用户] ${modelPart.userText}\n[叙事] ${modelPart.assistantText}`
            : `[叙事] ${modelPart.assistantText}`,
          userText: modelPart.userText,
          assistantText: modelPart.assistantText,
          origin: 'model' as MemoryOrigin,
        };
        // 模型成功时不再让更短但信息更少的骨架挤掉摘要。
        if (estimateTokens(modelChoice.text) < estimateTokens(verbatim.text)) best = modelChoice;
      } else if (modelFailed || !streamer) {
        const fallback = { text: `[叙事] ${skeleton.assistantText}`, userText: skeleton.userText,
          assistantText: skeleton.assistantText, origin: 'local-skeleton' as MemoryOrigin };
        if (estimateTokens(fallback.text) < estimateTokens(verbatim.text)) best = fallback;
      }

      const messageIds = rows.map((row) => row.id);
      const payloadSize = new TextEncoder().encode(JSON.stringify({
        chatId, fromMessageId: rows[0].id, toMessageId: rows[rows.length - 1].id,
        text: best.text, userText: best.userText, assistantText: best.assistantText, messageIds,
      })).byteLength;
      // 原文仍在消息表；宁可暂不压缩，也不能写出无法同步或被截断的摘要。
      if (payloadSize > SUMMARY_MAX_SYNC_BYTES) break;
      await addSummary({
        chatId,
        text: best.text,
        userText: best.userText || undefined,
        assistantText: best.assistantText || undefined,
        dateLabel: formatDateLabel(rows),
        rangeLabel: `第 ${startNo}–${endNo} 条`,
        fromMessageId: rows[0].id,
        toMessageId: rows[rows.length - 1].id,
        messageCount: rows.length,
        messageIds,
        origin: best.origin,
        maxChars: Math.max(SUMMARY_MAX_CHARS * groups[i].length, best.text.length, best.userText.length, best.assistantText.length),
      });
    }
    await trimSummaries(chatId, path);
    set(await pathMemories(chatId, path));
    return picked.length;
  };

  /** 把「要送进提示词的东西」组一遍；streamReply / preview / 阈值判断共用，避免三处逻辑漂移 */
  const buildAssembly = async (
    chatId: string,
    card: CardPackage,
    path: MessageRecord[],
    userText: string,
    userImageAssetIds: string[] | undefined,
    configRow: ConfigRecord | undefined,
    settings: ContextSettings,
    active: Awaited<ReturnType<typeof getActive>>,
  ): Promise<AssemblyResult> => {
    const summaryRows = settings.summaryEnabled ? summariesForPath(await listSummaryCoverage(chatId), path) : [];
    const summaries = toSummaryItems(summaryRows);
    // 只移除被摘要或用户主动删除标记覆盖的区间；旧数据缺口保留原文。
    const covered = coveredMessageIds(path, summaryRows);
    const uncovered = path.filter((m) => !covered.has(m.id));
    const uncoveredWindow = uncovered.map((m) => ({ id: m.id, role: m.role }));

    let historyMsgs = uncovered;
    let summaryWindowIds = uncovered.map((m) => m.id);
    if (settings.mode === 'recent') {
      const windowed = computeWindow({ messages: uncoveredWindow, mode: 'recent', limit: settings.limit });
      summaryWindowIds = windowed.windowIds;
      const inWindow = new Set(windowed.windowIds);
      // 摘要尚未完成的旧消息暂时保留，不能因为尚未攒够批次而从提示词消失。
      if (!settings.summaryEnabled) historyMsgs = uncovered.filter((m) => inWindow.has(m.id));
    }

    const mods = await listEnabledMods();
    const toPromptRules = promptRules(await loadRulesForChat(chatId, card));
    const limits = {
      contextLength: active?.preset.params.contextLength ?? DEFAULT_PARAMS.contextLength,
      maxTokens: active?.preset.params.maxTokens ?? DEFAULT_PARAMS.maxTokens,
      reserve: 512,
      worldbookTokenBudget: 2000,
    };
    const historyOf = (msgs: MessageRecord[]) => msgs.map((m) => {
      let content = stripThink(m.raw);
      if (toPromptRules.length > 0) content = applyRegexRules(content, toPromptRules);
      return { id: m.id, role: m.role, content, imageAssetIds: m.imageAssetIds };
    });
    const assembleWith = (msgs: MessageRecord[]) => assemble({
      card: {
        pre: card.json.prompts.pre,
        prompt: card.json.prompts.prompt,
        post: card.json.prompts.post,
        description: card.json.description,
        persona: card.json.persona.intro,
        scenario: card.json.scenario,
      },
      config: {
        prompt: configRow?.prompt ?? '',
        prePrompt: configRow?.prePrompt ?? '',
        postPrompt: configRow?.postPrompt ?? '',
      },
      worldbook: worldbookOf(card),
      summaries,
      mods,
      history: historyOf(msgs),
      userInput: userText,
      userImageAssetIds,
      macros: macroContext(card.json.name, card.json.persona.intro),
      limits,
    });

    // all 模式靠 assemble 的预算裁剪；裁剪后要按「整对」回退，避免半对被裁掉
    let assembled = assembleWith(historyMsgs);
    for (let pass = 0; pass < 3; pass += 1) {
      const droppedIds = new Set(
        assembled.dropped.filter((d) => d.source === 'history').map((d) => d.sourceMessageId)
          .filter((id): id is string => Boolean(id)),
      );
      if (droppedIds.size === 0) break;
      const kept = trimHistoryToExchanges(historyMsgs, droppedIds);
      if (kept.length === historyMsgs.length) break;
      historyMsgs = kept;
      assembled = assembleWith(historyMsgs);
    }

    const windowSet = new Set(historyMsgs.map((m) => m.id));
    const windowIds = path.filter((m) => windowSet.has(m.id)).map((m) => m.id);
    const outsideIds = path.filter((m) => !windowSet.has(m.id)).map((m) => m.id);
    if (settings.mode === 'all') summaryWindowIds = windowIds;
    else summaryWindowIds = summaryWindowIds.filter((id) => windowSet.has(id));
    // 顯示/壓縮閾值一律以「模型能吃的上下文大小」為分母，不做任何減法
    const budget = limits.contextLength;
    return {
      assembled,
      budget,
      summaries,
      mods,
      summaryWindowIds,
      uncoveredDropped: uncovered.filter((m) => !windowSet.has(m.id)).length,
      window: {
        windowIds,
        outsideIds,
        mode: settings.mode,
        limit: settings.mode === 'recent' ? settings.limit : null,
      },
    };
  };

  /**
   * 真的去串流並把 assistant 訊息落地。
   * send 與 regenerate 共用它：差別只在「掛在誰下面」與「這一輪的使用者輸入是什麼」，
   * 串流以前是寫在 send 裡，導致「重新生成」只能再叫一次 send——那會多插一條使用者訊息。
   */
  const streamReply = async (input: {
    chatId: string;
    parentId: string;
    messages: ChatMessage[];
    card: CardPackage;
    active: Awaited<ReturnType<typeof getActive>>;
    streamer: ProviderAdapter;
    cfg: ProviderConfig;
    /**
     * 由呼叫端**同步**建立並交進來。
     * 不能在這裡才 new：從 `set({streaming:true})` 到真正開始串流之間還有一串 await
     * （讀正則、讀記憶、組提示詞）。那段時間按「停止」如果沒有 controller 可 abort，
     * 就會被默默忽略、生成照跑——使用者看到的就是「按了沒反應、停不下來」。
     */
    controller: AbortController;
    /**
     * 在「第一个字都还没吐出来」时按停止 → 撤回这条使用者讯息并把文字放回输入框。
     * 为什么必须这样：否则会留下一条没人回复的使用者讯息，
     * 下一次发送就变成两条使用者讯息连着 —— 正好破掉「只能一对」的规则。
     */
    revertOnEmptyStop?: RevertInput;
    restoreLeafOnEmpty?: string | null;
  }): Promise<void> => {
    const { chatId, parentId, messages, card, active, controller, streamer, cfg } = input;
    const modelName = active?.preset.model ?? 'test-fixture';
    const params = active ? active.preset.params : DEFAULT_PARAMS;
    const capabilities = active ? active.preset.capabilities : DEFAULT_CAPABILITY;

    let acc = '';
    let failure: string | null = null;
    // 節流：每次 delta 都 set({draft}) 會在長對話（大量氣泡）下每 24ms 全畫面重排，
    // 這正是 iOS WebProcess 被記憶體/CPU 壓力回收（黑屏）的誘因之一。
    let lastUiAt = 0;
    let lastPersistAt = 0;
    const chatRow = await db.chats.get(chatId);
    const baseVars = chatRow?.vars ?? {};
    const persistPartial = async (force = false): Promise<void> => {
      const now = Date.now();
      if (!force && now - lastPersistAt < 1200) return;
      lastPersistAt = now;
      try {
        await db.chats.update(chatId, { vars: withPartialReply(baseVars, acc.trim() ? { parentId, raw: acc, at: now } : null) });
      } catch {
        // 落庫失敗不影響生成
      }
    };

    try {
      // 準備階段就被按了停止（組提示詞那些 await 很花時間）：直接收工，不必再打模型
      if (controller.signal.aborted) {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
      for await (const ev of streamer.streamChat(cfg, {
        model: modelName,
        messages,
        params,
        thinkingLevel: resolveThinkingLevel(active?.preset.thinking, readChatThinkingValue(chatRow?.vars)) ?? undefined,
        capabilities,
        signal: controller.signal,
      })) {
        if (ev.type === 'text') {
          acc += ev.delta;
          const now = Date.now();
          if (now - lastUiAt >= 80) {
            lastUiAt = now;
            set({ draft: acc });
          }
          void persistPartial();
        } else if (ev.type === 'error') {
          failure = ev.message;
        }
      }
    } catch (err) {
      if (!isAbortError(err) && !controller.signal.aborted) {
        failure = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (currentAbort === controller) currentAbort = null;
    }

    const stopped = controller.signal.aborted;
    // 一個字都還沒吐就被停掉：不要留一條空的 assistant 訊息
    if (stopped && !acc.trim()) {
      const revert = input.revertOnEmptyStop;
      if (revert) {
        // 撤回刚发的那条使用者讯息，世界线回到发送前，并把文字放回输入框
        await undoPendingInput(revert, withPartialReply(baseVars, null));
        set({
          ...await pathState(chatId, revert.message.parentId),
          draft: '',
          streaming: false,
          error: null,
          restoreInput: revert.composerText === undefined ? revert.message.raw : null,
          restoreImages: revert.composerText === undefined ? revert.images : [],
        });
      } else {
        await persistPartial(true);
        const restoreLeaf = input.restoreLeafOnEmpty ?? parentId;
        await db.chats.update(chatId, {
          currentLeafId: restoreLeaf,
          updatedAt: Date.now(),
          vars: withPartialReply(baseVars, null),
        });
        set({
          ...await pathState(chatId, restoreLeaf),
          draft: '',
          streaming: false,
          error: null,
        });
      }
      return;
    }

    const status = failure ? (acc.trim() ? 'incomplete' : 'error') : stopped ? 'incomplete' : 'complete';
    const assistantMsg: MessageRecord = {
      id: newId('m_'), chatId, parentId, role: 'assistant', raw: acc,
      status, tokensIn: 0, tokensOut: 0, model: modelName, createdAt: Date.now(),
    };
    await db.messages.add(assistantMsg);
    await db.chats.update(chatId, {
      currentLeafId: assistantMsg.id,
      updatedAt: Date.now(),
      vars: withPartialReply(baseVars, null),
    });

    // 记忆托管不再把 AI 回复里的记忆块抓进表里 —— 窗口外的内容由摘要库接管（见 ensureSummaries）
    const freshRules = await loadRulesForChat(chatId, card);
    set({
      ...await pathState(chatId, assistantMsg.id),
      regexRules: displayRules(freshRules),
      draft: '',
      streaming: false,
      error: failure,
    });
  };

  /**
   * 一次完整的「生成一輪」：先压摘要（若需要）→ 再串流主回覆。
   * send 与 branchTo 共用它，顺序固定，两条流不会并发。
   */
  const runTurn = async (input: {
    chatId: string;
    card: CardPackage;
    parentId: string;
    userText: string;
    userImageAssetIds?: string[];
    before: MessageRecord[];
    controller: AbortController;
    revertOnEmptyStop?: RevertInput;
    restoreLeafOnEmpty?: string | null;
  }): Promise<void> => {
    const { chatId, card, parentId, userText, before, controller } = input;
    const settings = await readContextSettings();
    const active = await getActive();
    const configRow = await db.configs.where('scope').equals('global').first();
    const streamer = active ? adapterFor(active.provider.protocol) : testAdapter();
    const cfg = active
      ? {
          id: active.provider.id, baseUrl: active.provider.baseUrl,
          apiKey: active.provider.apiKey, extraHeaders: active.provider.extraHeaders,
        }
      : { id: 'test-fixture', baseUrl: '', apiKey: '', extraHeaders: {} };

    const stopBeforeReply = async (error: string | null) => {
      if (currentAbort === controller) currentAbort = null;
      const revert = input.revertOnEmptyStop;
      if (revert) {
        await undoPendingInput(revert);
        set({ ...await pathState(chatId, revert.message.parentId), draft: '', streaming: false,
          error, restoreInput: revert.composerText === undefined ? revert.message.raw : null,
          restoreImages: revert.composerText === undefined ? revert.images : [] });
      } else {
        const restoreLeaf = input.restoreLeafOnEmpty ?? parentId;
        if (input.restoreLeafOnEmpty !== undefined) {
          await db.chats.update(chatId, { currentLeafId: restoreLeaf, updatedAt: Date.now() });
        }
        set({ ...await pathState(chatId, restoreLeaf), draft: '', streaming: false, error });
      }
    };

    if (controller.signal.aborted) {
      await stopBeforeReply(null);
      return;
    }
    if (!streamer) {
      await stopBeforeReply(NO_MODEL_ERROR);
      return;
    }

    // 先量一次现在的占用：决定要不要按阈值主动压（① 掉出窗口 ② 达到 triggerPercent，两者取先到者）
    const build = () => buildAssembly(chatId, card, before, userText, input.userImageAssetIds, configRow, settings, active);
    const pre = await build();
    if (!active?.preset.capabilities.imageInput && pre.assembled.entries.some((entry) => entry.imageAssetIds?.length)) {
      await stopBeforeReply(IMAGE_INPUT_UNSUPPORTED);
      return;
    }
    if (pre.assembled.totalTokens > pre.budget) {
      await stopBeforeReply('固定提示词或输入已超出模型上下文，请增大上下文或缩短内容。');
      return;
    }
    await ensureSummaries({
      chatId,
      path: before,
      settings,
      streamer,
      cfg,
      model: active?.preset.model ?? 'test-fixture',
      signal: controller.signal,
      pre,
    });
    if (controller.signal.aborted) {
      await stopBeforeReply(null);
      return;
    }
    const final = await build();
    if (final.assembled.totalTokens > final.budget || (settings.summaryEnabled && final.uncoveredDropped > 0)) {
      await stopBeforeReply('上下文空间不足以保留尚未整理的对话，请增大上下文或调整摘要批次。');
      return;
    }

    let messages: ChatMessage[];
    try {
      messages = await resolvePromptMessages(final.assembled, controller.signal);
    } catch (err) {
      await stopBeforeReply(controller.signal.aborted ? null : err instanceof Error ? err.message : String(err));
      return;
    }
    await streamReply({
      chatId,
      parentId,
      messages,
      card,
      active,
      streamer,
      cfg,
      controller,
      revertOnEmptyStop: input.revertOnEmptyStop,
      restoreLeafOnEmpty: input.restoreLeafOnEmpty,
    });
  };

  return {
    ready: false,
    cardId: null,
    cardName: '',
    card: null,
    modelLabel: NO_MODEL_LABEL,
    thinkingLevels: [],
    thinkingLevel: null,
    regexRules: [],
    cardUiHtml: null,
    memoryCount: 0,
    memories: [],
    chatId: null,
    messages: [],
    draft: '',
    streaming: false,
    summarizing: false,
    restoreInput: null,
    restoreImages: [],
    error: null,

    consumeRestoreInput: () => set({ restoreInput: null, restoreImages: [] }),

    /**
     * 把會話狀態歸零。
     *
     * 為什麼需要：切到設定頁時 PlayScreen 會卸載，但 zustand 的 useSession 是模組層、不會被卸載。
     * 在設定頁登出 / 換帳號 / 清空本機資料之後再切回「遊玩」，init() 的冪等守衛（ready === true）
     * 會直接 return，畫面就仍顯示**上一個帳號**的卡片與對話——資料隔離在這裡破功。
     */
    reset: () => {
      // 進行中的串流／摘要必須先停：否則它收尾時會把訊息寫進「換庫後的新 db」（孤兒資料）
      currentAbort?.abort();
      currentAbort = null;
      summarizeAbort?.abort();
      summarizeAbort = null;
      summaryFailures.clear();
      set({
      ready: false,
      cardId: null,
      cardName: '',
      card: null,
      chatId: null,
      messages: [],
      draft: '',
      streaming: false,
      summarizing: false,
      restoreInput: null,
      restoreImages: [],
      error: null,
      memories: [],
      memoryCount: 0,
      cardUiHtml: null,
      regexRules: [],
      modelLabel: NO_MODEL_LABEL,
      thinkingLevels: [],
      thinkingLevel: null,
      });
    },

    init: async () => {
      /**
       * 幂等守卫：切到别的 tab 时 PlayScreen 会被卸载，切回来会重新挂载并再叫一次 init()。
       * 没有这个守卫的话，openCard() 会把 streaming / draft 重置掉 ——
       * 生成其实还在后台跑，但停止按钮变回发送、吐到一半的草稿消失，
       * 使用者看到的就是「切页面 AI 回复被截停、回来没办法停」。
       */
      if (get().ready) return;
      const target = db;
      await target.open();
      if (target !== db || get().ready) return;
      // 旧版的「近期/永久记忆」条目一律清掉（逐条删 → 产生墓碑 → 云端也会一起清）
      await migrateMemorySchema();
      const visits = await readRecentPlays(target).catch(() => ({} as Awaited<ReturnType<typeof readRecentPlays>>));
      const recent = Object.entries(visits).sort(([, a], [, b]) => b.playedAt - a.playedAt);
      for (const [cardId, visit] of recent) {
        if (target !== db || get().ready) return;
        if ((await target.chats.get(visit.chatId))?.cardId !== cardId) continue;
        if (target !== db || get().ready) return;
        await get().openChat(visit.chatId, false);
        if (get().ready) return;
      }

      // Upgrade fallback for devices that haven't collected visits yet; don't create a new chat if one can be opened.
      const candidateChats = await target.chats.orderBy('updatedAt').reverse().toArray();
      for (const chat of candidateChats) {
        if (target !== db || get().ready) return;
        await get().openChat(chat.id, false);
        if (get().ready) return;
      }
      if (target !== db || get().ready) return;
      const cards = await listCards();
      for (const c of cards) {
        if (await loadCardPackage(c.id)) {
          if (target !== db || get().ready) return;
          await get().openCard(c.id, false);
          return;
        }
      }
      if (target !== db || get().ready) return;
      const cardId = await ensureSeedCard();
      if (target === db && !get().ready) await get().openCard(cardId, false);
    },

    openCard: async (cardId: string, trackVisit = true) => {
      if (currentAbort) return;
      const target = db;
      if (trackVisit) {
        const visit = (await readRecentPlays(target).catch(() => null))?.[cardId];
        if (target !== db || currentAbort) return;
        if (visit && (await target.chats.get(visit.chatId))?.cardId === cardId) {
          if (target !== db) return;
          await get().openChat(visit.chatId);
          if (get().cardId === cardId && get().chatId === visit.chatId) return;
        }
      }
      const card = await loadCardPackage(cardId);
      if (target !== db) return;
      if (!card) {
        set({ ready: true, error: '这张卡片的数据不完整（多半来自旧版本）。请到「卡片」里删掉它，再重新导入或新建一张。' });
        return;
      }
      const chats = await target.chats.where('cardId').equals(cardId).toArray();
      if (target !== db || currentAbort) return;
      let chat = chats.sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (!chat) {
        const id = newId('chat_');
        chat = {
          // 默认名字也从「对话N」开始递增（跟 newChat 一致）
          id, cardId, title: `对话${chats.length + 1}`, vars: {}, promptSnapshot: '',
          providerId: null, modelPresetId: null, currentLeafId: null,
          createdAt: Date.now(), updatedAt: Date.now(), archived: 0,
        };
        await db.chats.add(chat);
        if (card.json.firstMessage) {
          const first: MessageRecord = {
            id: newId('m_'), chatId: id, parentId: null, role: 'assistant',
            raw: card.json.firstMessage, status: 'complete', tokensIn: 0, tokensOut: 0,
            model: 'seed', createdAt: Date.now(),
          };
          await db.messages.add(first);
          await db.chats.update(id, { currentLeafId: first.id });
          chat.currentLeafId = first.id;
        }
      }
      const activePreset = await getActive();
      const thinkingCfg = activePreset?.preset.thinking;
      const thinkingLevels = availableThinkingLevels(thinkingCfg);
      const thinkingLevel = resolveThinkingLevel(thinkingCfg, readChatThinkingValue(chat.vars));
      const rules = await loadRulesForChat(chat.id, card);
      if (currentAbort || target !== db) return;
      const inFlight = get().streaming || get().summarizing;
      const messages = inFlight
        ? get().messages
        : await recoverPartialReply(chat.id, await pathToLeaf(chat.id, chat.currentLeafId), chat.vars);
      const memoryState = await pathMemories(chat.id, messages);
      if (target === db) await useComposer.getState().load(chat.id);
      if (currentAbort || target !== db) return;
      set({
        ready: true,
        cardId,
        card,
        modelLabel: activePreset ? activePreset.provider.label + ' · ' + activePreset.preset.model : NO_MODEL_LABEL,
        thinkingLevels,
        thinkingLevel,
        cardName: card.json.name,
        chatId: chat.id,
        // 正在生成时不要把画面重设：draft / streaming 必须原样留着；
        // 若上次被系統回收，把留在 chat.vars 的半條回覆補回訊息樹
        messages,
        regexRules: displayRules(rules),
        cardUiHtml: card.json.ui?.entry ? findText(card, card.json.ui.entry) ?? null : null,
        ...memoryState,
        error: null,
        draft: inFlight ? get().draft : '',
        streaming: inFlight ? get().streaming : false,
      });
      if (trackVisit) await recordRecentPlay(cardId, chat.id, undefined, target);
    },

    reloadCard: async () => {
      const { cardId } = get();
      if (!cardId) return;
      const card = await loadCardPackage(cardId);
      if (card) set({ card, cardName: card.json.name });
    },

    /**
     * 換庫（登入 / 登出 / 恢復碼救援）或同步之後，把畫面上的資料重讀一次。
     * 目前的會話在新庫裡不存在時退回 init()：帳號分庫之後本來就沒有那筆對話。
     */
    reload: async () => {
      if (get().streaming) return;
      const { chatId, cardId } = get();
      if (chatId && (await db.chats.get(chatId).catch(() => undefined))) {
        await get().openChat(chatId, false);
        return;
      }
      if (cardId && (await db.cards.get(cardId).catch(() => undefined))) {
        await get().openCard(cardId, false);
        return;
      }
      set({
        ready: false, cardId: null, card: null, cardName: '', chatId: null,
        messages: [], memories: [], memoryCount: 0, draft: '', streaming: false, error: null,
      });
      await get().init();
    },

    refreshModelLabel: async () => {
      const active = await getActive();
      const cfg = active?.preset.thinking;
      const chatId = get().chatId;
      const chat = chatId ? await db.chats.get(chatId).catch(() => undefined) : undefined;
      set({
        modelLabel: active ? active.provider.label + ' · ' + active.preset.model : NO_MODEL_LABEL,
        thinkingLevels: availableThinkingLevels(cfg),
        thinkingLevel: resolveThinkingLevel(cfg, readChatThinkingValue(chat?.vars)),
      });
    },

    setThinkingLevel: async (value: string | null) => {
      const { chatId, thinkingLevels } = get();
      if (!chatId) return;
      const valid = value && thinkingLevels.some((l) => l.value === value) ? value : null;
      const chat = await db.chats.get(chatId);
      if (!chat) return;
      await db.chats.update(chatId, {
        vars: withChatThinkingValue(chat.vars, valid),
        updatedAt: Date.now(),
      });
      set({ thinkingLevel: valid });
    },

    restartSummary: () => {
      // 取消当前压缩：不写入，下次发送前会重试
      summarizeAbort?.abort();
    },

    preview: async (): Promise<ContextPreview> => {
      const { chatId, card, messages } = get();
      const composer = useComposer.getState();
      const settings = await readContextSettings();
      const empty: ContextPreview = {
        rows: [], totalTokens: 0, budget: 0, droppedHistory: 0, droppedWorldbook: 0,
        windowCount: 0, windowLimit: settings.mode === 'recent' ? settings.limit : null,
        mode: settings.mode, summaryCount: 0,
      };
      if (!chatId || !card) return empty;

      const configRow = await db.configs.where('scope').equals('global').first();
      // 预览只用草稿图片数量算预算，不持久化图片，也不把 AI 正在输出的文字当作玩家输入。
      const draftIds = composer.images[chatId]?.map((_, i) => `preview:${i}`);
      const built = await buildAssembly(
        chatId, card, messages, composer.texts[chatId]?.trim() ?? '', draftIds, configRow, settings, await getActive(),
      );

      const LABELS: Record<EntrySource, string> = {
        'card-system': '系统提示词', mod: '系统提示词',
        'card-pre': '前置词', 'config-pre': '前置词',
        'config-prompt': '全局提示词',
        worldbook: '世界书', memory: '更早的对话摘要', history: '历史',
        'config-post': '后置词', 'card-post': '后置词', user: '本轮输入',
      };
      const ORDER = ['系统提示词', '前置词', '全局提示词', '世界书', '更早的对话摘要', '历史', '后置词', '本轮输入', '其他'];
      const orderOf = (label: string) => {
        const base = label.replace(/（.*$/, '');
        const at = ORDER.indexOf(base);
        return at < 0 ? ORDER.length : at;
      };
      const totals = new Map<string, number>();
      for (const e of built.assembled.entries) {
        const label = LABELS[e.source] ?? '其他';
        totals.set(label, (totals.get(label) ?? 0) + e.tokens);
      }
      const rows = ORDER
        .filter((label) => (totals.get(label) ?? 0) > 0)
        .map((label) => ({
          label: label === '历史' ? `历史（${built.window.windowIds.length} 条）` : label,
          tokens: totals.get(label) ?? 0,
        }));
      if (built.summaries.length > 0 && !rows.some((r) => r.label.startsWith('更早的对话摘要'))) {
        rows.push({ label: `更早的对话摘要（${built.summaries.length} 条）`, tokens: 0 });
      }
      rows.sort((a, b) => orderOf(a.label) - orderOf(b.label));

      return {
        rows,
        totalTokens: built.assembled.totalTokens,
        budget: built.budget,
        droppedHistory: built.uncoveredDropped,
        droppedWorldbook: built.assembled.dropped.filter((d) => d.source === 'worldbook').length,
        windowCount: built.window.windowIds.length,
        windowLimit: built.window.limit,
        mode: built.window.mode,
        summaryCount: built.summaries.length,
      };
    },

    startFromUi: async (cardId: string, prompt: string) => {
      if (currentAbort) return;
      const card = await loadCardPackage(cardId);
      if (!card) return;
      const chatId = newId('chat_');
      await db.chats.add({
        id: chatId, cardId, title: card.json.name, vars: {}, promptSnapshot: '',
        providerId: null, modelPresetId: null, currentLeafId: null,
        createdAt: Date.now(), updatedAt: Date.now(), archived: 0,
      });
      set({
        ready: true, cardId, card, cardName: card.json.name, chatId,
        messages: [], draft: '', streaming: false, error: null,
      });
      await recordRecentPlay(cardId, chatId);
      await get().send(prompt);
    },

    send: async (text: string, images: readonly ChatImage[] = [], fromComposer = false) => {
      const { chatId, card, cardId } = get();
      const target = db;
      const clean = text.trim();
      // 输入框在消息成功落库前保持原草稿，无需跨页面暂存第二份待恢复输入。
      const restore = fromComposer ? { restoreInput: null, restoreImages: [] } : { restoreInput: clean, restoreImages: images };
      // 压缩期间禁止发送：它要读当前上下文，中途发消息会让摘要对不上
      if (!chatId || (!clean && !images.length) || get().streaming || get().summarizing || currentAbort || !card) return;
      // 同步建立取消把手（見 streamReply 的說明）：這之後到真正串流之間還有一串 await
      const controller = new AbortController();
      currentAbort = controller;
      set({ streaming: true, error: null });
      let inserted = false;
      try {
        validateChatImages(images);
        const active = await getActive();
        if (!active && !testAdapter()) {
          set({ streaming: false, error: NO_MODEL_ERROR, ...restore });
          return;
        }
        if (images.length && !active?.preset.capabilities.imageInput) {
          set({ streaming: false, error: IMAGE_INPUT_UNSUPPORTED, ...restore });
          return;
        }
        const chat = await db.chats.get(chatId);
        if (!chat) throw new Error('找不到当前对话');
        const parentId = chat.currentLeafId ?? null;
        // 严格一对：上一句还是使用者讯息时不再插入第二条。
        if (parentId) {
          const tail = await db.messages.get(parentId);
          if (tail?.role === 'user') {
            set({ streaming: false, ...restore, error: '上一轮还没有回复。请先按「重新生成」，或删掉那条消息再发。' });
            return;
          }
        }
        if (controller.signal.aborted) {
          set({ streaming: false, error: null, ...restore });
          return;
        }
        const assets = images.map(({ bytes, mime }) => ({ id: newId(CHAT_IMAGE_ASSET_PREFIX), bytes, mime, size: bytes.byteLength }));
        const userMsg: MessageRecord = {
          id: newId('m_'), chatId, parentId, role: 'user', raw: clean,
          status: 'complete', tokensIn: 0, tokensOut: 0, model: '', createdAt: Date.now(),
          ...(assets.length ? { imageAssetIds: assets.map(({ id }) => id) } : {}),
        };
        if (target !== db) return;
        await target.transaction('rw', [target.messages, target.chats, target.assets, target.localDrafts], async () => {
          if (assets.length) await target.assets.bulkAdd(assets);
          await target.messages.add(userMsg);
          if (!await target.chats.update(chatId, { currentLeafId: userMsg.id, updatedAt: Date.now() })) throw new Error('找不到当前对话');
          if (fromComposer) await target.localDrafts.where('chatId').equals(chatId).delete();
        });
        if (target !== db) return;
        if (fromComposer) useComposer.getState().forget(chatId);
        inserted = true;
        if (cardId) await recordRecentPlay(cardId, chatId, undefined, target);
        const historyPath = await pathToLeaf(chatId, userMsg.id);
        const before = historyPath.slice(0, -1);
        set({ messages: historyPath, draft: '', streaming: true, error: null });

        await runTurn({
          chatId, card, parentId: userMsg.id, userText: clean, userImageAssetIds: userMsg.imageAssetIds, before, controller,
          revertOnEmptyStop: { message: userMsg, images, composerText: fromComposer ? text : undefined },
        });
      } catch (err) {
        set({ streaming: false, error: err instanceof Error ? err.message : String(err),
          ...(inserted ? {} : restore) });
      } finally {
        if (currentAbort === controller) currentAbort = null;
      }
    },

    stop: () => {
      // 可能還在「組提示詞」階段：abort 之後 streamReply 會在最前面就收工
      currentAbort?.abort();
      summarizeAbort?.abort();
    },

    openChat: async (chatId: string, trackVisit = true) => {
      if (currentAbort) return;
      const target = db;
      const chat = await target.chats.get(chatId);
      if (!chat || target !== db) return;
      const card = await loadCardPackage(chat.cardId);
      if (!card) return;
      const rules = await loadRulesForChat(chatId, card);
      const activePreset = await getActive();
      const thinkingCfg = activePreset?.preset.thinking;
      const thinkingLevels = availableThinkingLevels(thinkingCfg);
      const thinkingLevel = resolveThinkingLevel(thinkingCfg, readChatThinkingValue(chat.vars));
      if (currentAbort || target !== db) return;
      const recoveredPath = await recoverPartialReply(
        chatId,
        await pathToLeaf(chatId, chat.currentLeafId),
        chat.vars,
      );
      const memoryState = await pathMemories(chatId, recoveredPath);
      if (target === db) await useComposer.getState().load(chatId);
      if (currentAbort || target !== db) return;
      set({
        ready: true, cardId: chat.cardId, card, cardName: card.json.name, chatId,
        modelLabel: activePreset ? activePreset.provider.label + ' · ' + activePreset.preset.model : NO_MODEL_LABEL,
        thinkingLevels,
        thinkingLevel,
        messages: recoveredPath,
        regexRules: displayRules(rules),
        cardUiHtml: card.json.ui?.entry ? findText(card, card.json.ui.entry) ?? null : null,
        ...memoryState,
        draft: '', streaming: false, error: null,
      });
      if (trackVisit) await recordRecentPlay(chat.cardId, chatId, undefined, target);
    },

    newChat: async () => {
      if (currentAbort) return;
      const { cardId, card } = get();
      if (!cardId || !card) return;
      const chatId = newId('chat_');
      // 默认名字从「对话1」开始递增（使用者要求：不要再叫「卡片名 + 日期」）
      const existing = await db.chats.where('cardId').equals(cardId).count();
      await db.chats.add({
        id: chatId, cardId, title: `对话${existing + 1}`,
        vars: {}, promptSnapshot: '', providerId: null, modelPresetId: null, currentLeafId: null,
        createdAt: Date.now(), updatedAt: Date.now(), archived: 0,
      });
      if (card.json.firstMessage) {
        const first: MessageRecord = {
          id: newId('m_'), chatId, parentId: null, role: 'assistant',
          raw: card.json.firstMessage, status: 'complete', tokensIn: 0, tokensOut: 0,
          model: 'seed', createdAt: Date.now(),
        };
        await db.messages.add(first);
        await db.chats.update(chatId, { currentLeafId: first.id });
      }
      await get().openChat(chatId);
    },

    renameChat: async (chatId: string, title: string) => {
      const clean = title.trim();
      if (!clean) return;
      await db.chats.update(chatId, { title: clean, updatedAt: Date.now() });
    },

    deleteChat: async (chatId: string) => {
      if (currentAbort || get().streaming || get().summarizing) return;
      const target = db;
      const removed = await target.transaction('rw', [
        target.chats, target.messages, target.assets, target.memories, target.regexScripts, target.configs, target.localDrafts,
      ], async () => {
        if (!(await target.chats.get(chatId))) return false;
        await deleteChatMessages(await target.messages.where('chatId').equals(chatId).toArray(), target);
        await target.memories.where('chatId').equals(chatId).delete();
        await target.localDrafts.where('chatId').equals(chatId).delete();
        await target.regexScripts.where('chatId').equals(chatId).filter((r) => r.scope === 'chat').delete();
        await target.configs.where('refId').equals(chatId).filter((c) => c.scope === 'chat').delete();
        await target.chats.delete(chatId);
        return true;
      });
      if (!removed || target !== db) return;
      useComposer.getState().forget(chatId);
      const { chatId: current, cardId: cid } = get();
      if (current !== chatId || !cid) return;
      const rest = (await target.chats.where('cardId').equals(cid).toArray())
        .sort((a, b) => b.updatedAt - a.updatedAt);
      if (target !== db || get().chatId !== chatId) return;
      if (rest.length > 0) {
        await get().openChat(rest[0].id);
        return;
      }
      // 与正常打开卡片共用开场白、当前叶子和最近游玩记录的初始化。
      await get().openCard(cid);
    },

    deleteMessage: async (messageId: string) => {
      if (currentAbort || get().streaming || get().summarizing) return;
      const { chatId } = get();
      if (!chatId) return;
      const database = db;
      const all = await database.messages.where('chatId').equals(chatId).toArray();
      const target = all.find((m) => m.id === messageId);
      if (!target || database !== db || get().chatId !== chatId) return;
      const doomed = new Set<string>([messageId]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const m of all) {
          if (m.parentId && doomed.has(m.parentId) && !doomed.has(m.id)) {
            doomed.add(m.id);
            grew = true;
          }
        }
      }
      const newLeaf = target.parentId;
      await database.transaction('rw', database.messages, database.assets, database.chats, async () => {
        await deleteChatMessages(all.filter((m) => doomed.has(m.id)), database);
        await database.chats.update(chatId, { currentLeafId: newLeaf, updatedAt: Date.now() });
      });
      if (database !== db || get().chatId !== chatId) return;
      const next = await pathState(chatId, newLeaf);
      if (database === db && get().chatId === chatId) set(next);
    },

    editMemory: async (id, text) => {
      const { chatId, memories, streaming, summarizing } = get();
      if (!chatId || streaming || summarizing || !memories.some((row) => row.id === id)) {
        throw new Error('当前无法修改这条摘要，请稍后重试。');
      }
      const target = db;
      const updated = await updateSummaryText(id, text);
      if (target !== db || get().chatId !== chatId) return;
      set((state) => ({ memories: state.memories.map((row) => row.id === id ? updated : row) }));
    },

    removeMemory: async (id: string) => {
      const target = db;
      const { chatId, messages } = get();
      if (!chatId) return;
      await deleteSummary(id);
      if (target !== db || get().chatId !== chatId) return;
      const next = await pathMemories(chatId, messages);
      if (target === db && get().messages === messages) set(next);
    },

    switchReply: async (from, to) => {
      const { chatId, messages, streaming, summarizing } = get();
      const leaf = messages.at(-1);
      if (!chatId || !leaf || streaming || summarizing || currentAbort) return false;
      const target = db;
      const guard = new AbortController();
      currentAbort = guard;
      try {
        const state = await target.transaction('rw', [target.messages, target.chats, target.syncState, target.memories], async () => {
          const path = await selectReplyPath(target, chatId, leaf.id, from, to);
          if (target !== db || guard.signal.aborted) throw new Error('对话已切换。');
          return { messages: path, ...await pathMemories(chatId, path) };
        });
        if (target !== db || get().chatId !== chatId || guard.signal.aborted) return false;
        set({ ...state, error: null });
        return true;
      } finally {
        if (currentAbort === guard) currentAbort = null;
      }
    },

    /**
     * 重新生成指定用户消息的回复，保留同一对话中的旧路径。
     * 独立对话分支用 copyConversation，不经这里发模型请求。
     */
    branchTo: async (messageId: string) => {
      const { chatId, card, messages, memories } = get();
      if (!chatId || !card || get().streaming || get().summarizing || currentAbort) return;
      const controller = new AbortController();
      currentAbort = controller;
      const oldLeaf = messages[messages.length - 1]?.id ?? null;
      set({ draft: '', streaming: true, error: null });
      try {
        const path = await pathToLeaf(chatId, messageId);
        const target = path[path.length - 1];
        if (!target || target.role !== 'user') {
          set({ streaming: false, error: '找不到可重新生成的用户消息。' });
          return;
        }
        const previous = messages.find((row) => row.parentId === messageId && row.role === 'assistant');
        if (previous && oldLeaf) await rememberRoute(db, previous, oldLeaf);
        await db.chats.update(chatId, { currentLeafId: messageId, updatedAt: Date.now() });
        set({ messages: path, ...await pathMemories(chatId, path), error: null });
        await runTurn({
          chatId,
          card,
          parentId: target.id,
          userText: target.raw,
          userImageAssetIds: target.imageAssetIds,
          before: path.slice(0, -1),
          controller,
          restoreLeafOnEmpty: oldLeaf,
        });
      } catch (err) {
        await db.chats.update(chatId, { currentLeafId: oldLeaf, updatedAt: Date.now() }).catch(() => undefined);
        set({ messages, memories, memoryCount: memories.length, streaming: false, error: err instanceof Error ? err.message : String(err) });
      } finally {
        if (currentAbort === controller) currentAbort = null;
      }
    },

    regenerate: async () => {
      // 末轮重试与指定轮次走同一路径，停止时一并还原原来的消息和记忆。
      const lastUser = [...get().messages].reverse().find((m) => m.role === 'user');
      if (lastUser) await get().branchTo(lastUser.id);
    },
  };
});
