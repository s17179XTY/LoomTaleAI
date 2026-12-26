import { checkConversation, insertConversation, PARTIAL_REPLY_KEY, readConversation, type ConversationSnapshot } from './chatCopies';
import { db } from './db';
import { sniffImageMime } from './imageHeader';
import type { AssetRecord, ChatRecord, ConfigRecord, MemoryRecord, MessageRecord, RegexScriptRecord } from './types';
import { fromBase64Url, toBase64Url } from '../sync/bytes';

const FORMAT = 'loomtaleai-conversation/1';
export const CONVERSATION_FILE_LIMIT = 48 * 1024 * 1024;
export const CONVERSATION_FILE_SUFFIX = '.loomtale-chat.json';
const tooLarge = () => new Error('单个对话文件不能超过 48 MiB。');
const malformed = () => new Error('无法读取：文件不是有效的织境AI 单一对话备份。');
const encoder = new TextEncoder();

/** Collect only this chat and its own images. Credentials, card packages and drafts are not exported. */
export async function exportConversation(chatId: string, target = db): Promise<{ title: string; bytes: Uint8Array }> {
  return target.transaction('r', [
    target.chats, target.messages, target.memories, target.assets, target.regexScripts, target.configs,
  ], async () => {
    const snapshot = await readConversation(target, chatId);
    checkConversation(snapshot);
    const vars = { ...snapshot.chat.vars };
    delete vars[PARTIAL_REPLY_KEY];
    snapshot.chat = { ...snapshot.chat, vars, providerId: null, modelPresetId: null, promptSnapshot: '' };
    const archive = { format: FORMAT, ...snapshot, images: [] as { id: string; mime: string; data: string }[] };
    let size = encoder.encode(JSON.stringify(archive)).byteLength;
    if (size > CONVERSATION_FILE_LIMIT) throw tooLarge();
    const ids = new Set(snapshot.messages.flatMap((row) => row.imageAssetIds ?? []));
    for (const id of ids) {
      const asset = await target.assets.get(id);
      if (!asset?.bytes?.byteLength) throw new Error('有聊天图片尚未下载，请先同步图片再匯出。');
      const binary = new Uint8Array(asset.bytes);
      if (sniffImageMime(binary) !== asset.mime) throw new Error('有聊天图片损坏，无法匯出完整的对话。');
      const metadata = { id, mime: asset.mime, data: '' };
      size += encoder.encode(JSON.stringify(metadata)).byteLength + Math.ceil(binary.length / 3) * 4 + 1;
      if (size > CONVERSATION_FILE_LIMIT) throw tooLarge();
      archive.images.push({ ...metadata, data: toBase64Url(binary) });
    }
    const bytes = encoder.encode(JSON.stringify(archive));
    if (bytes.length > CONVERSATION_FILE_LIMIT) throw tooLarge();
    return { title: snapshot.chat.title, bytes };
  });
}

type Obj = Record<string, unknown>;
function object(value: unknown): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw malformed();
  return value as Obj;
}
function string(value: unknown): string {
  if (typeof value !== 'string') throw malformed();
  return value;
}
function id(value: unknown): string {
  const key = string(value);
  if (!key.trim() || key.length > 256) throw malformed();
  return key;
}
function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw malformed();
  return value;
}
const ref = (value: unknown) => value === null ? null : id(value);
const optional = <T>(read: (value: unknown) => T, value: unknown) => value === undefined ? undefined : read(value);
function array<T>(read: (value: unknown) => T, value: unknown, max = 50000): T[] {
  if (!Array.isArray(value) || value.length > max) throw malformed();
  return value.map(read);
}
function oneOf<T extends string>(allowed: readonly T[], value: unknown): T {
  if (!allowed.includes(value as T)) throw malformed();
  return value as T;
}

function readArchive(bytes: Uint8Array): { snapshot: ConversationSnapshot; images: Map<string, AssetRecord> } {
  if (bytes.byteLength > CONVERSATION_FILE_LIMIT) throw tooLarge();
  let archive: Obj;
  try {
    archive = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch {
    throw malformed();
  }
  if (archive.format !== FORMAT) throw malformed();
  const c = object(archive.chat);
  const chatId = id(c.id);
  const vars = Object.fromEntries(Object.entries(object(c.vars))
    .filter(([key]) => key !== PARTIAL_REPLY_KEY).map(([key, value]) => [key, string(value)]));
  const chat: ChatRecord = {
    id: chatId, cardId: id(c.cardId), title: string(c.title).trim() || '导入的对话', vars,
    currentLeafId: ref(c.currentLeafId), createdAt: number(c.createdAt), updatedAt: number(c.updatedAt),
    archived: 0, providerId: null, modelPresetId: null, promptSnapshot: '',
  };
  const messages = array<MessageRecord>((value) => {
    const m = object(value);
    if (m.chatId !== chatId) throw malformed();
    return {
      id: id(m.id), chatId, parentId: ref(m.parentId), role: oneOf(['user', 'assistant'], m.role),
      raw: string(m.raw), status: oneOf(['complete', 'incomplete', 'streaming', 'error'], m.status),
      tokensIn: number(m.tokensIn), tokensOut: number(m.tokensOut), model: string(m.model),
      createdAt: number(m.createdAt), imageAssetIds: optional((v) => array(id, v, 4), m.imageAssetIds),
    };
  }, archive.messages);
  const memories = array<MemoryRecord>((value) => {
    const m = object(value);
    if (m.chatId !== chatId) throw malformed();
    return {
      id: id(m.id), chatId, tier: oneOf(['summary', 'recent', 'permanent'], m.tier),
      text: string(m.text), dateLabel: string(m.dateLabel), sourceMessageId: ref(m.sourceMessageId),
      archivedAt: m.archivedAt === null ? null : number(m.archivedAt), order: number(m.order),
      userText: optional(string, m.userText), assistantText: optional(string, m.assistantText),
      fromMessageId: optional(id, m.fromMessageId), toMessageId: optional(id, m.toMessageId),
      messageCount: optional(number, m.messageCount), messageIds: optional((v) => array(id, v), m.messageIds),
      rangeLabel: optional(string, m.rangeLabel), tokenCount: optional(number, m.tokenCount), createdAt: optional(number, m.createdAt),
      origin: optional((v) => oneOf(['model', 'merged', 'local-skeleton', 'verbatim', 'deleted'] as const, v), m.origin),
    };
  }, archive.memories);
  const rules = array<RegexScriptRecord>((value) => {
    const r = object(value);
    if (r.scope !== 'chat' || r.chatId !== chatId || typeof r.enabled !== 'boolean') throw malformed();
    return {
      id: id(r.id), chatId, scope: 'chat', name: string(r.name), order: number(r.order), target: oneOf(['display','prompt'], r.target),
      pattern: string(r.pattern), flags: string(r.flags), replacement: string(r.replacement), enabled: r.enabled,
    };
  }, archive.rules);
  const configs = array<ConfigRecord>((value) => {
    const c = object(value);
    if (c.scope !== 'chat' || c.refId !== chatId) throw malformed();
    return {
      id: id(c.id), refId: chatId, scope: 'chat', memoryLimit: number(c.memoryLimit),
      prePrompt: string(c.prePrompt), postPrompt: string(c.postPrompt), prompt: string(c.prompt),
    };
  }, archive.configs);

  const snapshot = { chat, messages, memories, rules, configs };
  checkConversation(snapshot);
  const references = new Set(messages.flatMap((message) => message.imageAssetIds ?? []));
  const images = new Map<string, AssetRecord>();
  for (const value of array(object, archive.images)) {
    const key = id(value.id);
    if (!references.has(key) || images.has(key)) throw malformed();
    const data = string(value.data);
    let binary: Uint8Array<ArrayBuffer>;
    try {
      if (!/^[A-Za-z0-9_-]+$/.test(data)) throw malformed();
      binary = fromBase64Url(data);
    } catch {
      throw malformed();
    }
    const mime = sniffImageMime(binary);
    if (!mime || mime !== value.mime) throw malformed();
    images.set(key, { id: key, mime, bytes: binary.buffer, size: binary.byteLength });
  }
  if (images.size !== references.size) throw new Error('对话备份不完整：缺少聊天图片。');
  return { snapshot, images };
}

/** Import into the current card as a new chat, even when the file's IDs already exist locally. */
export async function importConversation(bytes: Uint8Array, cardId: string, target = db): Promise<ChatRecord> {
  const { snapshot, images } = readArchive(bytes);
  return target.transaction('rw', [
    target.cards, target.chats, target.messages, target.memories, target.assets, target.regexScripts, target.configs,
  ], async () => {
    if (!await target.cards.get(cardId)) throw new Error('找不到要导入的卡片。');
    return insertConversation(target, snapshot, cardId, snapshot.chat.title, (id) => images.get(id));
  });
}
