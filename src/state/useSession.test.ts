import { describe, it, expect, beforeEach, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import { db, DEFAULT_DB_NAME, switchDatabase } from '../core/storage/db';
import { createMockAdapter } from '../test/mockAdapter';
import { setAdapter, useSession } from './useSession';
import { addSummary, listSummaries } from '../core/storage/memoryStore';
import { SETTING_CONTEXT_LIMIT, SETTING_CONTEXT_MODE } from '../core/storage/types';
import { saveProvider, savePreset, setActive } from '../core/storage/providerRepo';
import type { ProviderAdapter, StreamEvent } from '../core/providers/types';

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' });
}

/** 一直吐字直到被 abort 的假模型：拿來測「停止生成」 */
function hangingAdapter(firstChunk: string): ProviderAdapter {
  return {
    id: 'mock',
    async listModels() {
      return [];
    },
    async *streamChat(_cfg, req): AsyncGenerator<StreamEvent> {
      if (firstChunk) yield { type: 'text', delta: firstChunk };
      await new Promise<void>((_resolve, reject) => {
        if (req.signal?.aborted) {
          reject(abortError());
          return;
        }
        req.signal?.addEventListener('abort', () => reject(abortError()));
      });
      yield { type: 'text', delta: '不该出现的后半段' };
    },
  };
}

beforeEach(async () => {
  await db.messages.clear();
  await db.chats.clear();
  await db.cards.clear();
  await db.memories.clear();
  await db.settings.clear();
  await db.configs.clear();
  useSession.setState({
    ready: false, cardId: null, cardName: '', card: null, modelLabel: 'mock', chatId: null,
    messages: [], draft: '', streaming: false, summarizing: false, error: null,
    regexRules: [], memories: [], memoryCount: 0, cardUiHtml: null, thinkingLevels: [], thinkingLevel: null,
  });
  setAdapter(createMockAdapter('回复内容', { chunkSize: 100, delayMs: 0 }));
});

describe('会话 store', () => {
  const image = { mime: 'image/png' as const, bytes: Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10).buffer };
  const reply = () => new Response('data: {"choices":[{"delta":{"content":"收到"}}]}\n\ndata: [DONE]\n\n');

  async function selectImageModel(imageInput: boolean) {
    const providerId = await saveProvider({ label: '图片测试', protocol: 'openai', baseUrl: 'https://model.test' });
    const presetId = await savePreset({ providerId, model: 'test-model', capabilities: { imageInput } });
    await setActive(providerId, presetId);
  }

  it('没有配置模型时，提示设置并保留草稿，不保存模拟回复', async () => {
    setAdapter(null);
    await useSession.getState().init();
    await useSession.getState().send('请保存这份未发送的草稿');
    expect(useSession.getState().modelLabel).toBe('尚未选择模型');
    expect(useSession.getState().error).toContain('请到设置');
    expect(useSession.getState().restoreInput).toBe('请保存这份未发送的草稿');
    expect(await db.messages.count()).toBe(0);
  });

  it('旧快照里的互动页设定不独立注入；第一条用户消息只随历史窗口出现', async () => {
    const setup = '【初始信息设定】本轮独有设定';
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => reply());
    vi.stubGlobal('fetch', fetcher);
    try {
      await selectImageModel(false);
      await db.settings.bulkPut([
        { key: 'summaryEnabled', value: '0' },
        { key: SETTING_CONTEXT_MODE, value: 'recent' },
        { key: SETTING_CONTEXT_LIMIT, value: '2' },
      ]);
      await useSession.getState().init();
      await db.chats.update(useSession.getState().chatId!, { promptSnapshot: setup });
      await useSession.getState().send(setup);
      await useSession.getState().send('后续一');
      await useSession.getState().send('后续二');
      expect(fetcher.mock.calls.map(([, req]) => JSON.parse(req.body as string).messages
        .filter((m: { content: string }) => m.content === setup).map((m: { role: string }) => m.role)))
        .toEqual([['user'], ['user'], []]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('只发图片也会落库，重开后发送历史图片，移出窗口后不再发送', async () => {
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => reply());
    vi.stubGlobal('fetch', fetcher);
    try {
      await selectImageModel(true);
      await db.settings.put({ key: 'summaryEnabled', value: '0' });
      await db.settings.put({ key: SETTING_CONTEXT_MODE, value: 'recent' });
      await db.settings.put({ key: SETTING_CONTEXT_LIMIT, value: '2' });
      await useSession.getState().init();
      const chatId = useSession.getState().chatId!;
      const picture = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } };
      await useSession.getState().send('', [image]);
      const first = useSession.getState().messages[0];
      expect(first?.raw).toBe('');
      const stored = await db.assets.get(first.imageAssetIds![0]);
      expect(new Uint8Array(stored!.bytes)).toEqual(new Uint8Array(image.bytes));
      useSession.getState().reset();
      await useSession.getState().openChat(chatId);
      expect(useSession.getState().messages[0].imageAssetIds).toEqual(first.imageAssetIds);
      await useSession.getState().send('看看第二张', [image]);
      await useSession.getState().send('最近的是？');
      const userContents = fetcher.mock.calls.map(([, req]) =>
        JSON.parse(req.body as string).messages.filter((m: { role: string }) => m.role === 'user')
          .map((m: { content: unknown }) => m.content));
      expect(userContents).toEqual([
        [[picture]],
        [[picture], [{ type: 'text', text: '看看第二张' }, picture]],
        [[{ type: 'text', text: '看看第二张' }, picture], '最近的是？'],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('文字模型不会把本轮图片或历史图片静默丢弃', async () => {
    await selectImageModel(false);
    await useSession.getState().init();
    const fetcher = vi.fn(async () => reply());
    vi.stubGlobal('fetch', fetcher);
    try {
      await useSession.getState().send('保留草稿', [image]);
      expect(useSession.getState().error).toContain('不支持图片');
      expect(useSession.getState().restoreImages).toEqual([image]);
      expect(await db.messages.count()).toBe(0);
      await selectImageModel(true);
      await useSession.getState().send('', [image]);
      await selectImageModel(false);
      await useSession.getState().send('跟进');
      expect(useSession.getState().error).toContain('不支持图片');
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(await db.messages.count()).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('图片请求等待期间不切换对话，首字前停止会归还图片草稿并移除素材', async () => {
    await selectImageModel(true);
    await useSession.getState().init();
    const another = useSession.getState().chatId!;
    await useSession.getState().newChat();
    const current = useSession.getState().chatId!;
    const fetcher = vi.fn((_url: string, req: RequestInit) => new Promise<Response>((_, reject) =>
      req.signal?.addEventListener('abort', () => reject(abortError())),
    ));
    vi.stubGlobal('fetch', fetcher);
    try {
      const pending = useSession.getState().send('', [image]);
      await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      const assetId = useSession.getState().messages[0].imageAssetIds![0];
      await useSession.getState().openChat(another);
      expect(useSession.getState().chatId).toBe(current);
      expect(useSession.getState().streaming).toBe(true);
      useSession.getState().stop();
      await pending;
      expect(useSession.getState().restoreInput).toBe('');
      expect(useSession.getState().restoreImages).toEqual([image]);
      expect(await db.assets.get(assetId)).toBeUndefined();
    } finally {
      useSession.getState().stop();
      vi.unstubAllGlobals();
    }
  });

  it('网络中断保留半条回复并标为未完成，重新生成保留旧分支且不重复用户消息', async () => {
    setAdapter({
      id: 'mock', async listModels() { return []; },
      async *streamChat() {
        yield { type: 'text', delta: '已收到的半段' };
        yield { type: 'error', message: '网络连接中断' };
      },
    });
    await useSession.getState().init();
    await useSession.getState().send('我的选择');
    const partial = useSession.getState().messages[1];
    expect(partial.status).toBe('incomplete');
    expect(partial.raw).toBe('已收到的半段');
    expect(useSession.getState().streaming).toBe(false);
    setAdapter(createMockAdapter('恢复后的完整回复', { chunkSize: 100, delayMs: 0 }));
    await useSession.getState().regenerate();
    expect(useSession.getState().messages[1].raw).toBe('恢复后的完整回复');
    expect((await db.messages.get(partial.id))?.raw).toBe('已收到的半段');
    expect((await db.messages.toArray()).filter((row) => row.role === 'user')).toHaveLength(1);
  });

  it('init 会种下演示卡并建会话', async () => {
    await useSession.getState().init();
    const s = useSession.getState();
    expect(s.ready).toBe(true);
    expect(s.chatId).toBeTruthy();
    expect(await db.cards.count()).toBe(1);
    expect(s.messages).toHaveLength(0);
    expect(s.cardUiHtml).toContain('generated-content-preview');
  });

  it('send 落库两条消息并用 parentId 串成树', async () => {
    await useSession.getState().init();
    await useSession.getState().send('你好');
    const s = useSession.getState();
    expect(s.messages).toHaveLength(2);
    expect(s.messages[0].role).toBe('user');
    expect(s.messages[1].parentId).toBe(s.messages[0].id);
    expect(s.messages[1].raw).toContain('回复内容');
    expect(s.streaming).toBe(false);
  });

  it('第二次 send 会把世界线延长而不是覆盖', async () => {
    await useSession.getState().init();
    await useSession.getState().send('第一句');
    await useSession.getState().send('第二句');
    expect(useSession.getState().messages).toHaveLength(4);
  });

  it('两次发送同时触发时只接受第一句，不产生隐藏的并发分支', async () => {
    await useSession.getState().init();
    await Promise.all([useSession.getState().send('第一句'), useSession.getState().send('第二句')]);
    const rows = await db.messages.where('chatId').equals(useSession.getState().chatId!).toArray();
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.role === 'user').map((row) => row.raw)).toEqual(['第一句']);
    expect(useSession.getState().messages).toHaveLength(2);
  });

  it('上一轮没有回复时保留新输入，避免草稿丢失', async () => {
    await useSession.getState().init();
    await useSession.getState().send('第一句');
    const first = useSession.getState().messages[0];
    await db.chats.update(useSession.getState().chatId!, { currentLeafId: first.id });
    await useSession.getState().send('尚未发送的草稿');
    expect(useSession.getState().restoreInput).toBe('尚未发送的草稿');
    expect(useSession.getState().error).toMatch(/上一轮还没有回复/);
    expect(await db.messages.count()).toBe(2);
  });

  it('从不存在或非用户消息重开时保留原有世界线', async () => {
    await useSession.getState().init();
    await useSession.getState().send('第一句');
    const before = useSession.getState().messages;
    const chatId = useSession.getState().chatId!;
    for (const id of ['missing-message', before[1].id]) {
      await useSession.getState().branchTo(id);
      expect((await db.chats.get(chatId))?.currentLeafId).toBe(before[1].id);
      expect(useSession.getState().messages.map((m) => m.id)).toEqual(before.map((m) => m.id));
    }
  });

  it('AI 输出里的记忆块不再被存成条目；窗口内的原文保留它、也不独立注入', async () => {
    const seen: string[][] = [];
    setAdapter({
      id: 'mock',
      async listModels() { return []; },
      async *streamChat(_cfg, req) {
        seen.push(req.messages.map((m) => m.content));
        yield { type: 'text', delta: '<plot>正文</plot>' };
        yield {
          type: 'text',
          delta: '<details><summary>近期记忆</summary>[1]（2026-10-13 傍晚）她拆穿了偷窥者。</details>',
        };
        yield { type: 'done', finishReason: 'stop' };
      },
    });
    await useSession.getState().init();
    await useSession.getState().send('第一句');
    // 新设计：记忆块不再解析进表（表里只放「掉出窗口的交换」压出来的摘要）
    expect(await db.memories.count()).toBe(0);

    await useSession.getState().send('第二句');
    const secondCall = seen[seen.length - 1].join('\n');
    // 窗口内的原文完整保留（不再剥离记忆块）…
    expect(secondCall).toContain('拆穿了偷窥者');
    // …但不会被归成【近期记忆】独立注入（那是旧设计，会造成重复）
    expect(secondCall).not.toContain('【近期记忆】');
    expect(secondCall).not.toContain('【永久记忆】');
  });

  it('删除消息会连同其后的分支一起删除', async () => {
    await useSession.getState().init();
    await useSession.getState().send('第一句');
    const before = useSession.getState().messages.length;
    const userMsg = useSession.getState().messages[0];
    await useSession.getState().deleteMessage(userMsg.id);
    const after = useSession.getState().messages.length;
    expect(after).toBe(before - 2);
    const left = await db.messages.where('chatId').equals(useSession.getState().chatId!).toArray();
    expect(left.length).toBe(before - 2);
  });

  it('branchTo 之后世界线缩短，并**自动长出一条新的 AI 回复**（不用自己再送一次）', async () => {
    await useSession.getState().init();
    await useSession.getState().send('第一句');
    const firstUser = useSession.getState().messages[0];
    const oldAssistant = useSession.getState().messages[1];

    await useSession.getState().branchTo(firstUser.id);

    const after = useSession.getState().messages;
    expect(after).toHaveLength(2);
    expect(after[0].id).toBe(firstUser.id);
    expect(after[1].role).toBe('assistant');
    expect(after[1].id).not.toBe(oldAssistant.id);   // 是新生成的分支

    await useSession.getState().send('换个方向');
    expect(useSession.getState().messages).toHaveLength(4);
    const all = await db.messages.where('chatId').equals(useSession.getState().chatId!).toArray();
    // 原助理回复仍留在库里，但已不在当前世界线上
    expect(all.length).toBe(5);
  });

  it('stop() 中止生成：保住已吐出的内容、状态是 incomplete、不算错误', async () => {
    setAdapter(hangingAdapter('第一段'));
    await useSession.getState().init();
    const pending = useSession.getState().send('第一句');
    await waitFor(() => expect(useSession.getState().draft).toBe('第一段'));

    useSession.getState().stop();
    await pending;

    const s = useSession.getState();
    expect(s.streaming).toBe(false);
    expect(s.error).toBeNull();
    expect(s.draft).toBe('');
    expect(s.messages).toHaveLength(2);
    expect(s.messages[1].role).toBe('assistant');
    expect(s.messages[1].raw).toBe('第一段');
    expect(s.messages[1].raw).not.toContain('不该出现');
    expect(s.messages[1].status).toBe('incomplete');
  });

  it('stop() 在第一個字之前：撤回那条使用者訊息，并把文字放回输入框（保持严格一对）', async () => {
    setAdapter(hangingAdapter(''));
    await useSession.getState().init();
    const pending = useSession.getState().send('第一句');
    await waitFor(() => expect(useSession.getState().streaming).toBe(true));

    useSession.getState().stop();
    await pending;

    const s = useSession.getState();
    expect(s.streaming).toBe(false);
    expect(s.error).toBeNull();
    // 世界线回到发送前：不留一条没人回覆的使用者讯息（否则下一次发送就变成两条用户讯息连着）
    expect(s.messages).toHaveLength(0);
    // 文字放回输入框，让人改完再发
    expect(s.restoreInput).toBe('第一句');
    const stored = await db.messages.where('chatId').equals(s.chatId!).toArray();
    expect(stored).toHaveLength(0);
  });

  /**
   * 回歸：取消把手以前是在 streamReply 裡才建立，而那之前還有一串 await（讀正則、讀記憶、組提示詞）。
   * 使用者在這個空窗按「停止」會完全沒反應、生成照跑。
   */
  it('stop() 在「還在準備提示詞」階段按下也要生效', async () => {
    setAdapter(hangingAdapter(''));
    await useSession.getState().init();
    const pending = useSession.getState().send('第一句');
    // 不等 streaming 變 true，立刻按停止（模擬「按了沒反應」的情境）
    useSession.getState().stop();
    await pending;

    const s = useSession.getState();
    expect(s.streaming).toBe(false);
    expect(s.error).toBeNull();
    expect(s.messages).toHaveLength(0);
    expect(s.restoreInput).toBe('第一句');
  });

  it('regenerate 只重做助理回覆，不会多插一条使用者訊息', async () => {    await useSession.getState().init();
    await useSession.getState().send('第一句');
    const before = useSession.getState().messages;
    expect(before).toHaveLength(2);

    await useSession.getState().regenerate();
    const after = useSession.getState().messages;
    expect(after).toHaveLength(2);
    expect(after[0].id).toBe(before[0].id);      // 還是同一條使用者訊息
    expect(after[1].id).not.toBe(before[1].id);  // 助理回覆是新的分支

    const all = await db.messages.where('chatId').equals(useSession.getState().chatId!).toArray();
    expect(all.filter((m) => m.role === 'user')).toHaveLength(1);
    expect(all.filter((m) => m.role === 'assistant')).toHaveLength(2); // 舊分支留在庫裡
  });

  it('记忆托管关掉时：不解析、不归档（但文字照常显示）', async () => {
    const reply = '<plot>正文</plot><details><summary>近期记忆</summary>[1]（2026-10-13 傍晚）她拆穿了偷窥者。</details>';
    setAdapter(createMockAdapter(reply, { chunkSize: 500, delayMs: 0 }));
    await db.settings.put({ key: 'memoryEnabled', value: '0' });
    await useSession.getState().init();
    await useSession.getState().send('第一句');

    expect(await db.memories.count()).toBe(0);
    expect(useSession.getState().memories).toHaveLength(0);
    // 記憶區塊仍然留在訊息原文裡（顯示用）
    expect(useSession.getState().messages[1].raw).toContain('拆穿了偷窥者');
  });

  /**
   * 回歸：登入 / 登出會把整個 IndexedDB 連線換成帳號專屬的庫，同步則會拉進另一台裝置的變更。
   * 這兩件事都不會經過 React 的 state——沒有 reload() 的話畫面就停在換庫前，看起來像資料沒了。
   */
  it('reload：換庫之後用新庫的資料重畫（不管是自己的對話還是剛種下的內置卡）', async () => {
    await useSession.getState().init();
    await useSession.getState().send('第一句');
    expect(useSession.getState().messages).toHaveLength(2);
    const oldChat = useSession.getState().chatId;

    // 模擬登入：換到一個全新的帳號庫（那裡沒有剛才那筆對話）
    const other = `dsh-roleplay@reload-${Math.random().toString(36).slice(2)}`;
    await switchDatabase(other);
    await useSession.getState().reload();

    const s = useSession.getState();
    expect(s.ready).toBe(true);
    expect(s.chatId).not.toBe(oldChat);
    expect(s.cardId).toBeTruthy();                       // 新庫自動種回內置卡
    expect(await db.chats.count()).toBeGreaterThan(0);
    expect(s.messages).toHaveLength(0);                  // 新庫沒有剛才那些訊息

    // 還原，別影響後面的用例
    await switchDatabase(DEFAULT_DB_NAME);
  });

  /**
   * 回归：切到别的 tab 时 PlayScreen 会被卸载，切回来会重新挂载并再叫一次 init()。
   * 没有幂等守卫的话 openCard() 会把 streaming / draft 重置掉 ——
   * 生成其实还在跑，但停止按钮变回发送、吐到一半的草稿消失。
   */
  it('init 是幂等的：再叫一次不会重置 streaming / draft', async () => {
    await useSession.getState().init();
    useSession.setState({ streaming: true, draft: '吐到一半' });
    await useSession.getState().init();
    expect(useSession.getState().streaming).toBe(true);
    expect(useSession.getState().draft).toBe('吐到一半');
  });

  it('reset()：換庫/清空資料後把會話狀態歸零（避免切回遊玩還顯示上一個帳號）', async () => {
    await useSession.getState().init();
    await useSession.getState().send('第一句');
    expect(useSession.getState().messages.length).toBeGreaterThan(0);
    expect(useSession.getState().ready).toBe(true);

    useSession.getState().reset();

    const s = useSession.getState();
    expect(s.ready).toBe(false);
    expect(s.cardId).toBeNull();
    expect(s.card).toBeNull();
    expect(s.chatId).toBeNull();
    expect(s.messages).toHaveLength(0);
    expect(s.memories).toHaveLength(0);
    expect(s.draft).toBe('');

    // 再 init() 會像第一次打開一樣重新種卡／建會話
    await useSession.getState().init();
    expect(useSession.getState().ready).toBe(true);
    expect(useSession.getState().chatId).toBeTruthy();
  });

  it('窗口外的交换会被压成摘要，注入时带「不是最新消息」前缀', async () => {
    const seen: string[][] = [];
    setAdapter({
      id: 'mock',
      async listModels() { return []; },
      async *streamChat(_cfg, req) {
        seen.push(req.messages.map((m) => m.content));
        const isSummary = req.messages.some((m) => m.content.includes('要压缩的对话'));
        yield { type: 'text', delta: isSummary ? '用户：1\n叙事：2' : '<plot>正文</plot>' };
        yield { type: 'done', finishReason: 'stop' };
      },
    });
    await db.settings.put({ key: SETTING_CONTEXT_MODE, value: 'recent' });
    await db.settings.put({ key: SETTING_CONTEXT_LIMIT, value: '2' });
    await useSession.getState().init();
    for (let i = 1; i <= 4; i += 1) await useSession.getState().send(`第${i}句`);

    const chatId = useSession.getState().chatId!;
    const summaries = await listSummaries(chatId);
    expect(summaries.length).toBeGreaterThan(0);
    expect(summaries[0].origin).toBe('model');
    expect(summaries[0].fromMessageId).toBeTruthy();
    expect(summaries[0].rangeLabel).toContain('第');

    const lastCall = seen[seen.length - 1].join('\n');
    expect(lastCall).toContain('更早的对话摘要');
    expect(lastCall).toContain('不是最新消息');
  });

  it('压缩期间禁止发送', async () => {
    await useSession.getState().init();
    useSession.setState({ summarizing: true });
    await useSession.getState().send('不该送出去');
    expect(useSession.getState().streaming).toBe(false);
    expect(useSession.getState().messages.some((m) => m.raw === '不该送出去')).toBe(false);
    useSession.setState({ summarizing: false });
  });

  it('preview() 的数字来自真实的 assemble（与发送时同一套）', async () => {
    await useSession.getState().init();
    await useSession.getState().send('你好');
    const p = await useSession.getState().preview();
    expect(p.totalTokens).toBeGreaterThan(0);
    expect(p.budget).toBeGreaterThan(0);
    expect(p.mode).toBe('recent');
    expect(p.windowLimit).toBe(6);
    expect(p.windowCount).toBe(2);
    expect(p.rows.some((r) => r.label.startsWith('历史'))).toBe(true);
    expect(p.rows.some((r) => r.label === '系统提示词')).toBe(true);
  });

  it('固定提示词已超上下文时不发送请求，撤回本轮输入并保留文字', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('不应发送请求'));
    try {
      await useSession.getState().init();
      const pid = await saveProvider({ label: '小上下文', protocol: 'openai', baseUrl: 'https://invalid.example', apiKey: '' });
      const mid = await savePreset({ providerId: pid, model: 'small', params: { contextLength: 10 } });
      await setActive(pid, mid);
      await useSession.getState().send('请保留这条输入');
      expect(useSession.getState().error).toMatch(/上下文|超出/);
      expect(useSession.getState().restoreInput).toBe('请保留这条输入');
      expect(await db.messages.count()).toBe(0);
      expect(useSession.getState().streaming).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('重新生成因上下文不足被拒时恢复先前可见的回复', async () => {
    await useSession.getState().init();
    await useSession.getState().send('第一句');
    const oldMessages = useSession.getState().messages;
    const oldLeaf = oldMessages.at(-1)!.id;
    const pid = await saveProvider({ label: '小上下文', protocol: 'openai', baseUrl: 'https://invalid.example', apiKey: '' });
    const mid = await savePreset({ providerId: pid, model: 'small', params: { contextLength: 10 } });
    await setActive(pid, mid);
    await useSession.getState().regenerate();
    expect(useSession.getState().error).toMatch(/上下文|超出/);
    expect(useSession.getState().messages.at(-1)?.id).toBe(oldLeaf);
    expect((await db.chats.get(useSession.getState().chatId!))?.currentLeafId).toBe(oldLeaf);
  });

  it('重新生成在新回复出现前被停止时保留原回复', async () => {
    await useSession.getState().init();
    await useSession.getState().send('第一句');
    const oldLeaf = useSession.getState().messages.at(-1)!.id;
    setAdapter(hangingAdapter(''));
    const pending = useSession.getState().regenerate();
    await waitFor(() => expect(useSession.getState().streaming).toBe(true));
    useSession.getState().stop();
    await pending;
    expect(useSession.getState().messages.at(-1)?.id).toBe(oldLeaf);
    expect((await db.chats.get(useSession.getState().chatId!))?.currentLeafId).toBe(oldLeaf);
  });

describe('摘要压缩（第二轮修正：不重复压、不膨胀、攒够成一条）', () => {
  /** 捕获模型收到的提示词；主回复与摘要请求分开记录 */
  function captureAdapter(opts: { summaryText?: string; summaryAlwaysLong?: boolean } = {}) {
    const main: string[][] = [];
    setAdapter({
      id: 'mock',
      async listModels() { return []; },
      async *streamChat(_cfg, req) {
        const texts = req.messages.map((m) => m.content);
        const isSummary = texts.some((t) => t.includes('要压缩的对话'));
        if (!isSummary) main.push(texts);
        const delta = isSummary
          ? (opts.summaryAlwaysLong ? '长'.repeat(500) : (opts.summaryText ?? '用户：短\n叙事：短'))
          : '<plot>回复</plot>';
        yield { type: 'text', delta };
        yield { type: 'done', finishReason: 'stop' };
      },
    });
    return { main };
  }

  it('已压成摘要的原文不再进提示词（否则原文 + 摘要双份，越压越大）', async () => {
    await db.settings.put({ key: SETTING_CONTEXT_MODE, value: 'recent' });
    await db.settings.put({ key: SETTING_CONTEXT_LIMIT, value: '2' });
    const { main } = captureAdapter();
    await useSession.getState().init();
    for (let i = 1; i <= 4; i += 1) await useSession.getState().send('第' + i + '句');

    const chatId = useSession.getState().chatId!;
    expect((await listSummaries(chatId)).length).toBeGreaterThan(0);
    const last = main[main.length - 1].join('\n');
    expect(last).toContain('更早的对话摘要');
    expect(last).not.toContain('第1句');
    expect(last).not.toContain('第2句');
    expect(last).toContain('第3句');
  });

  it('全部带模式：没掉出窗口的旧对话照常注入；被摘要覆盖的原文不再注入', async () => {
    await db.settings.put({ key: SETTING_CONTEXT_MODE, value: 'all' });
    const { main } = captureAdapter();
    await useSession.getState().init();
    await useSession.getState().send('AAA');
    await useSession.getState().send('BBB');
    const msgs = useSession.getState().messages;
    const chatId = useSession.getState().chatId!;
    // 模拟第一对已经压成摘要
    await addSummary({
      chatId,
      text: '旧记忆：上一段剧情',
      userText: '上一段选择',
      assistantText: '旧记忆：上一段剧情',
      dateLabel: '10-14',
      fromMessageId: msgs[0].id,
      toMessageId: msgs[1].id,
      messageCount: 2,
      origin: 'model',
    });
    await useSession.getState().send('CCC');

    const last = main[main.length - 1].join('\n');
    expect(last).toContain('旧记忆：上一段剧情');
    expect(last).toContain('BBB');     // 全部带：窗口内的旧对话仍然注入
    expect(last).not.toContain('AAA'); // 已压成摘要的那对不再塞原文
  });

  it('只注入当前分支的摘要，共同祖先保留，其他分支不进入提示词', async () => {
    await db.settings.put({ key: SETTING_CONTEXT_MODE, value: 'all' });
    const { main } = captureAdapter();
    await useSession.getState().init();
    await useSession.getState().send('共同经历');
    await useSession.getState().send('当前分支');
    const msgs = useSession.getState().messages;
    const chatId = useSession.getState().chatId!;
    await addSummary({ chatId, text: '共同祖先记忆', dateLabel: '10-01', fromMessageId: msgs[0].id,
      toMessageId: msgs[1].id, messageCount: 2, origin: 'model' });
    await addSummary({ chatId, text: '另一世界线角色死亡', dateLabel: '10-02', fromMessageId: msgs[2].id,
      toMessageId: 'other-branch-leaf', messageCount: 2, origin: 'model' });
    expect((await useSession.getState().preview()).summaryCount).toBe(1);
    await useSession.getState().send('继续');
    expect(main.at(-1)!.join('\n')).toContain('共同祖先记忆');
    expect(main.at(-1)!.join('\n')).not.toContain('另一世界线角色死亡');
    expect(await listSummaries(chatId)).toHaveLength(2);
  });

  it('关闭摘要时不再把已有摘要注入上下文', async () => {
    await db.settings.put({ key: SETTING_CONTEXT_MODE, value: 'all' });
    const { main } = captureAdapter();
    await useSession.getState().init();
    await useSession.getState().send('先前对话');
    const msgs = useSession.getState().messages;
    await addSummary({ chatId: useSession.getState().chatId!, text: '应被关闭的摘要', dateLabel: '10-01',
      fromMessageId: msgs[0].id, toMessageId: msgs[1].id, messageCount: 2, origin: 'model' });
    await db.settings.put({ key: 'summaryEnabled', value: '0' });
    await useSession.getState().send('继续');
    expect(main.at(-1)!.join('\n')).not.toContain('应被关闭的摘要');
    expect(main.at(-1)!.join('\n')).toContain('先前对话');
  });

  it('删除前面的摘要后，后续人工修正的摘要仍生效，已删除内容不自动复活', async () => {
    await db.settings.put({ key: SETTING_CONTEXT_MODE, value: 'all' });
    const { main } = captureAdapter();
    await useSession.getState().init();
    await useSession.getState().send('应被遗忘的原文');
    await useSession.getState().send('后续原文');
    const rows = useSession.getState().messages;
    const chatId = useSession.getState().chatId!;
    const first = await addSummary({ chatId, text: '准备删除', dateLabel: '10-01', origin: 'model',
      fromMessageId: rows[0].id, toMessageId: rows[1].id, messageCount: 2 });
    await addSummary({ chatId, text: '用户修正的后续记忆', dateLabel: '10-02', origin: 'model',
      fromMessageId: rows[2].id, toMessageId: rows[3].id, messageCount: 2 });
    await useSession.getState().removeMemory(first.id);
    await useSession.getState().send('继续');
    const sent = main.at(-1)!.join('\n');
    expect(sent).toContain('用户修正的后续记忆');
    expect(sent).not.toContain('应被遗忘的原文');
    expect(sent).not.toContain('后续原文');
    expect((await listSummaries(chatId)).some((row) => row.text === '准备删除')).toBe(false);
  });

  it('有效模型摘要虽比骨架长，但比原文短时优先保留模型摘要', async () => {
    await db.settings.put({ key: SETTING_CONTEXT_MODE, value: 'recent' });
    await db.settings.put({ key: SETTING_CONTEXT_LIMIT, value: '2' });
    captureAdapter({ summaryText: '用户：' + '选择'.repeat(25) + '\n叙事：' + '关系'.repeat(25) });
    await useSession.getState().init();
    await useSession.getState().send('甲'.repeat(400));
    await useSession.getState().send('第二句');
    await useSession.getState().send('第三句');
    const summaries = await listSummaries(useSession.getState().chatId!);
    expect(summaries[0].origin).toBe('model');
    expect(summaries[0].text).toContain('关系'.repeat(25));
  });

  it('原文比模型摘要短时完整保留原文，不按摘要字数限制截断', async () => {
    await db.settings.put({ key: SETTING_CONTEXT_MODE, value: 'recent' });
    await db.settings.put({ key: SETTING_CONTEXT_LIMIT, value: '2' });
    captureAdapter({ summaryAlwaysLong: true });
    await useSession.getState().init();
    await useSession.getState().send('甲'.repeat(350));
    await useSession.getState().send('第二句');
    await useSession.getState().send('第三句');
    const summaries = await listSummaries(useSession.getState().chatId!);
    expect(summaries[0].origin).toBe('verbatim');
    expect(summaries[0].text).toContain('甲'.repeat(350));
  });

  it('过大的原文保留摘要不写入无法同步的记录，原文继续用于上下文', async () => {
    await db.settings.put({ key: SETTING_CONTEXT_MODE, value: 'recent' });
    await db.settings.put({ key: SETTING_CONTEXT_LIMIT, value: '2' });
    const { main } = captureAdapter({ summaryAlwaysLong: true });
    await useSession.getState().init();
    const raw = '甲'.repeat(40000);
    await useSession.getState().send(raw);
    await useSession.getState().send('第二句');
    await useSession.getState().send('第三句');
    expect(await listSummaries(useSession.getState().chatId!)).toHaveLength(0);
    expect(main.at(-1)!.some((text) => text === raw)).toBe(true);
    expect(useSession.getState().messages[0].raw).toBe(raw);
  });

  it('压缩结果不比原文长：模型输出很长时退化为「原文保留」', async () => {
    await db.settings.put({ key: SETTING_CONTEXT_MODE, value: 'recent' });
    await db.settings.put({ key: SETTING_CONTEXT_LIMIT, value: '2' });
    captureAdapter({ summaryAlwaysLong: true });
    await useSession.getState().init();
    for (const t of ['甲', '乙', '丙']) await useSession.getState().send(t);

    const chatId = useSession.getState().chatId!;
    const summaries = await listSummaries(chatId);
    expect(summaries.length).toBe(1);
    expect(summaries[0].origin).toBe('verbatim');
    expect(summaries[0].text).not.toContain('长长长');
    expect(summaries[0].text.length).toBeLessThan(60);
    expect(summaries[0].text).toContain('甲');
  });

  it('攒够 3 对之后压成一条摘要（不是每对一条）', async () => {
    await db.settings.put({ key: SETTING_CONTEXT_MODE, value: 'recent' });
    await db.settings.put({ key: SETTING_CONTEXT_LIMIT, value: '2' });
    await db.settings.put({ key: 'summaryBatchPairs', value: '3' });
    const { main } = captureAdapter();
    await useSession.getState().init();
    for (let i = 1; i <= 5; i += 1) await useSession.getState().send('第' + i + '句');

    const chatId = useSession.getState().chatId!;
    const summaries = await listSummaries(chatId);
    expect(summaries.length).toBe(1);
    expect(summaries[0].messageCount).toBe(6);
    expect(summaries[0].rangeLabel).toBe('第 1–6 条');
    const last = main[main.length - 1].join('\n');
    expect(last).toContain('更早的对话摘要');
    expect(last).not.toContain('第1句');
    expect(last).toContain('第4句');
  });

  it('摘要尚未攒够批次时，预算足够则继续带上尚未压缩的原文', async () => {
    await db.settings.put({ key: SETTING_CONTEXT_MODE, value: 'recent' });
    await db.settings.put({ key: SETTING_CONTEXT_LIMIT, value: '2' });
    await db.settings.put({ key: 'summaryBatchPairs', value: '3' });
    const { main } = captureAdapter();
    await useSession.getState().init();
    for (const input of ['待压原文一', '待压原文二', '当前输入']) await useSession.getState().send(input);
    expect(main.at(-1)!.join('\n')).toContain('待压原文一');
    expect(main.at(-1)!.join('\n')).toContain('待压原文二');
    expect(await listSummaries(useSession.getState().chatId!)).toHaveLength(0);
  });
});

  it('系統中斷（iOS 黑屏回收）：chat.vars 裡的半條回覆會補回訊息樹，內容不被吞', async () => {
    await useSession.getState().init();
    const s0 = useSession.getState();
    const chatId = s0.chatId!;
    const parentId = s0.messages[s0.messages.length - 1]?.id ?? null;
    await db.chats.update(chatId, {
      vars: { __partialReply: JSON.stringify({ parentId, raw: '已經吐到一半的內容', at: Date.now() }) },
    });

    await useSession.getState().openChat(chatId);

    const after = useSession.getState();
    const last = after.messages[after.messages.length - 1];
    expect(last.raw).toBe('已經吐到一半的內容');
    expect(last.status).toBe('incomplete');
    expect((await db.chats.get(chatId))?.vars.__partialReply).toBeUndefined();
    // 而且 currentLeaf 指向它：之後可以從這裡繼續
    expect((await db.chats.get(chatId))?.currentLeafId).toBe(last.id);
  });

  it('思考档位：按当前模型配置显示；切换后写进当前对话，换模型后无效值回退默认', async () => {
    const pid = await saveProvider({ label: '测试服务商', protocol: 'openai', baseUrl: 'https://x.test', apiKey: '' });
    const mid = await savePreset({
      providerId: pid,
      model: 'agnes-3.0-flash',
      thinking: {
        enabled: true,
        levels: [
          { label: '无', value: 'none' },
          { label: '中', value: 'medium' },
          { label: '超高', value: 'xhigh' },
        ],
        defaultLevel: 'medium',
      },
    });
    await setActive(pid, mid);
    setAdapter(createMockAdapter('回复内容', { chunkSize: 100, delayMs: 0 }));
    await useSession.getState().init();

    const s0 = useSession.getState();
    expect(s0.thinkingLevels.map((l) => l.value)).toEqual(['none', 'medium', 'xhigh']);
    expect(s0.thinkingLevel).toBe('medium'); // 没选过 → 用模型配置默认

    const chatId = s0.chatId!;
    await useSession.getState().setThinkingLevel('xhigh');
    expect(useSession.getState().thinkingLevel).toBe('xhigh');
    expect((await db.chats.get(chatId))?.vars.__thinkingLevel).toBe('xhigh');

    // 重新打开对话，选择要保留
    await useSession.getState().openChat(chatId);
    expect(useSession.getState().thinkingLevel).toBe('xhigh');

    // 换成另一个不支持 xhigh 的模型 → 按新模型默认回退
    const mid2 = await savePreset({
      providerId: pid,
      model: 'deepseek-v41-flash',
      thinking: {
        enabled: true,
        levels: [{ label: '低', value: 'low' }, { label: '高', value: 'high' }],
        defaultLevel: 'low',
      },
    });
    await setActive(pid, mid2);
    await useSession.getState().openChat(chatId);
    expect(useSession.getState().thinkingLevels.map((l) => l.value)).toEqual(['low', 'high']);
    expect(useSession.getState().thinkingLevel).toBe('low');

    await setActive(null, null);
  });
});
