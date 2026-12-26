import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import PlayScreen from './PlayScreen';
import { db } from '../../core/storage/db';
import { createMockAdapter, mockReplyFor } from '../../test/mockAdapter';
import { setAdapter, useSession } from '../../state/useSession';
import type { ProviderAdapter, StreamEvent } from '../../core/providers/types';
import { useComposer } from '../../state/useComposer';
import { addSummary } from '../../core/storage/memoryStore';
import { saveCardPackage } from '../../core/storage/cardRepo';
import { seedPackage } from '../../core/storage/seedPackage';
import { ESTIMATED_TOKENS_PER_IMAGE } from '../../core/assembler/budget';

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' });
}

/** 等使用者按「停止」才結束的假模型；firstChunk 為空字串代表一個字都還沒吐 */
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
    },
  };
}

beforeEach(async () => {
  await db.messages.clear();
  await db.chats.clear();
  await db.cards.clear();
  useSession.setState({
    ready: false, cardName: '', chatId: null, messages: [], draft: '', streaming: false, error: null,
  });
  setAdapter(createMockAdapter(mockReplyFor('测试', '演示卡'), { chunkSize: 500, delayMs: 0 }));
  useComposer.setState({ texts: {}, images: {} });
});

afterEach(async () => {
  // 點選項會在後台再發一輪；先確定沒有任何殘留的生成，
  // 否則 jsdom 環境銷毀後串流回呼仍會執行（曾報 "DOMParser is not defined" 未處理拒絕，把 vitest 退出碼拖成 1）。
  useSession.getState().stop();
  try {
    await waitFor(() => expect(useSession.getState().streaming).toBe(false));
  } catch {
    // 用例本身已經失敗了，不要在 afterEach 再噴一次
  }
  // 一定要 unmount：少了這步，下一個用例會在多份 DOM 裡 getBy*，變成「找到多個元素」
  cleanup();
});

describe('游玩页', () => {
  const photo = { mime: 'image/png' as const, bytes: Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10).buffer };

  async function enterReader() {
    setAdapter(createMockAdapter('渡轮离开了。\n\n雨还在下。', { chunkSize: 100, delayMs: 0 }));
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    expect(screen.queryByRole('button', { name: '沉浸阅读' })).toBeNull();
    await act(() => useSession.getState().send('我接过信。'));
    const original = screen.getByRole('textbox');
    fireEvent.change(original, { target: { value: '我要打开信封。' } });
    fireEvent.click(screen.getByRole('button', { name: '沉浸阅读' }));
    return original;
  }

  it('沉浸阅读：轻触显隐同一输入框，保留草稿并在阅读中发送，不唤起消息操作', async () => {
    const box = await enterReader();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByText('渡轮离开了。'));
    expect(screen.getByRole('textbox')).toBe(box);
    expect(screen.queryByRole('group', { name: '消息操作' })).toBeNull();
    fireEvent.click(screen.getByText('我接过信。'));
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByTestId('message-scroll'));
    expect(screen.getByDisplayValue('我要打开信封。')).toBe(box);
    fireEvent.click(screen.getByText('发送'));
    await screen.findByText('我要打开信封。');
    await waitFor(() => expect(useSession.getState().streaming).toBe(false));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(useSession.getState().messages).toHaveLength(4);
    fireEvent.click(screen.getByText('我要打开信封。'));
    fireEvent.click(screen.getByRole('button', { name: '返回聊天' }));
    expect(screen.getByRole('textbox')).toBe(box);
    fireEvent.click(screen.getByText('我接过信。'));
    expect(screen.getByRole('group', { name: '消息操作' })).toBeTruthy();
  });

  it('沉浸阅读：调整与还原排版不改原文，停止生成仍能继续编辑', async () => {
    await enterReader();
    const original = useSession.getState().messages.map((m) => m.raw);
    fireEvent.click(screen.getByTestId('message-scroll'));
    fireEvent.click(screen.getByRole('button', { name: '阅读设置' }));
    const dialog = screen.getByRole('dialog', { name: '阅读设置' });
    const size = within(dialog).getByRole('slider', { name: '字体大小' }) as HTMLInputElement;
    fireEvent.change(size, { target: { value: '22' } });
    expect(size.value).toBe('22');
    fireEvent.click(within(dialog).getByLabelText('显示头像'));
    fireEvent.click(within(dialog).getByLabelText('显示聊天气泡'));
    fireEvent.click(within(dialog).getByText('还原'));
    expect(size.value).toBe('18');
    fireEvent.click(within(dialog).getByText('完成'));
    setAdapter(hangingAdapter(''));
    fireEvent.click(screen.getByText('发送'));
    await screen.findByText('我要打开信封。');
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    await waitFor(() => expect(useSession.getState().streaming).toBe(false));
    expect(useSession.getState().messages.map((m) => m.raw)).toEqual(original);
    if (!screen.queryByRole('textbox')) fireEvent.click(screen.getByTestId('message-scroll'));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('我要打开信封。');
  });

  it('重新打开恢复本机图文草稿和取景，不进入素材库，手动清空不会复活', async () => {
    await useSession.getState().init();
    const id = useSession.getState().chatId!;
    const assets = await db.assets.count();
    const image = { ...photo, original: photo.bytes, framing: { zoom: 2, x: .2, y: .6 } };
    useComposer.getState().setImages(id, [image]);
    useComposer.getState().setText(id, '没写完');
    useComposer.getState().setText(id, '没写完的行动');
    await useSession.getState().newChat();
    expect(useComposer.getState().texts[useSession.getState().chatId!]).toBeUndefined();
    useComposer.setState({ texts: {}, images: {} });
    await useSession.getState().openChat(id);
    expect(useComposer.getState().texts[id]).toBe('没写完的行动');
    expect(useComposer.getState().images[id]).toEqual([image]);
    expect(await db.assets.count()).toBe(assets);
    expect(await db.messages.count()).toBe(0);
    useComposer.getState().setText(id, '');
    useComposer.getState().setImages(id, []);
    useComposer.setState({ texts: {}, images: {} });
    await useSession.getState().openChat(id);
    expect(useComposer.getState().texts[id]).toBeUndefined();
    expect(useComposer.getState().images[id]).toBeUndefined();
    expect(await db.localDrafts.where('chatId').equals(id).count()).toBe(0);
  });

  it('首字前停止后刷新仍可续写；正式发送后重开不再显示旧草稿', async () => {
    setAdapter(hangingAdapter(''));
    const page = render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    const id = useSession.getState().chatId!;
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '晚点再发' } });
    fireEvent.click(screen.getByText('发送'));
    await screen.findByText('晚点再发');
    fireEvent.click(screen.getByTestId('composer-stop'));
    await waitFor(() => expect(useSession.getState().streaming).toBe(false));
    page.unmount();
    useComposer.setState({ texts: {}, images: {} });
    useSession.getState().reset();
    render(<PlayScreen />);
    await screen.findByDisplayValue('晚点再发');
    setAdapter(createMockAdapter('到了', { delayMs: 0 }));
    fireEvent.click(screen.getByText('发送'));
    await screen.findByText('到了');
    await waitFor(() => expect(useSession.getState().streaming).toBe(false));
    await act(() => useSession.getState().openChat(id));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  });

  it('左右切换同轮回复保留各自后续和记忆，重开不重发', async () => {
    const row = await openMemory();
    fireEvent.click(screen.getByText('关闭'));
    const model = createMockAdapter('另一艘船', { chunkSize: 100, delayMs: 0 });
    const calls = vi.spyOn(model, 'streamChat');
    setAdapter(model);
    await act(() => useSession.getState().send('老路线的后续'));
    const oldLeaf = useSession.getState().messages.at(-1)!.id;
    await act(() => useSession.getState().branchTo(row.fromMessageId!));
    const alt = useSession.getState().messages.at(-1)!;
    await act(() => useSession.getState().send('新路线的后续'));
    const newLeaf = useSession.getState().messages.at(-1)!.id;
    calls.mockClear();
    fireEvent.click(screen.getAllByText('另一艘船')[0]);
    fireEvent.click(await screen.findByRole('button', { name: '上一个回复版本' }));
    await screen.findByText('老路线的后续');
    expect(useSession.getState().messages.at(-1)?.id).toBe(oldLeaf);
    expect(useSession.getState().memories.map((m) => m.id)).toEqual([row.id]);
    expect((await db.chats.get(alt.chatId))?.currentLeafId).toBe(oldLeaf);
    fireEvent.click(await screen.findByRole('button', { name: '下一个回复版本' }));
    await screen.findByText('新路线的后续');
    await act(() => useSession.getState().openChat(alt.chatId));
    expect(useSession.getState().messages.at(-1)?.id).toBe(newLeaf);
    expect(useSession.getState().memories).toHaveLength(0);
    expect(calls).not.toHaveBeenCalled();
    expect(await db.messages.count()).toBe(7);
  });

  it('点剧情选项后首字前停止，不覆盖正在写的图文草稿', async () => {
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    await act(() => useSession.getState().send('你好'));
    const id = useSession.getState().chatId!;
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '我想自己写的行动' } });
    act(() => useComposer.getState().setImages(id, [photo]));
    setAdapter(hangingAdapter(''));
    fireEvent.click(screen.getByText(/逼近一步/));
    fireEvent.click(await screen.findByTestId('composer-stop'));
    await waitFor(() => expect(useSession.getState().streaming).toBe(false));
    expect(useComposer.getState().texts[id]).toBe('我想自己写的行动');
    expect(useComposer.getState().images[id]).toEqual([photo]);
    expect(useSession.getState().messages).toHaveLength(2);
  });

  it('上下文预览统计本对话未发送的图文，不把模型的流式回复当成本轮输入', async () => {
    await useSession.getState().init();
    const id = useSession.getState().chatId!;
    useComposer.getState().setText(id, '去码头');
    useComposer.getState().setImages(id, [photo]);
    const input = async () => (await useSession.getState().preview()).rows.find((r) => r.label === '本轮输入');
    expect((await input())?.tokens).toBe(3 + ESTIMATED_TOKENS_PER_IMAGE);
    await useSession.getState().newChat();
    useSession.setState({ draft: '模型正在回答' });
    expect(await input()).toBeUndefined();
    expect(await db.messages.count()).toBe(0);
  });

  it('删掉最后一个对话后，新对话如常显示卡片开场白并释放旧草稿', async () => {
    const card = seedPackage();
    card.json.firstMessage = '船已经靠岸。';
    await useSession.getState().openCard(await saveCardPackage(card));
    const id = useSession.getState().chatId!;
    useComposer.getState().setText(id, '离开');
    useComposer.getState().setImages(id, [photo]);
    await useSession.getState().deleteChat(id);
    const replacement = useSession.getState();
    expect(replacement.chatId).not.toBe(id);
    expect(replacement.messages.map((m) => m.raw)).toEqual(['船已经靠岸。']);
    expect((await db.chats.get(replacement.chatId!))?.currentLeafId).toBe(replacement.messages[0].id);
    expect(useComposer.getState().texts[id]).toBeUndefined();
    expect(useComposer.getState().images[id]).toBeUndefined();
    expect(await db.localDrafts.where('chatId').equals(id).count()).toBe(0);
  });

  async function openMemory() {
    await useSession.getState().init();
    await useSession.getState().send('登船');
    const { messages, chatId } = useSession.getState();
    const row = await addSummary({ chatId: chatId!, origin: 'model', text: '旧剧情', assistantText: '旧剧情',
      dateLabel: '01-01', fromMessageId: messages[0].id, toMessageId: messages[1].id, messageCount: 2 });
    await useSession.getState().openChat(chatId!);
    render(<PlayScreen />);
    fireEvent.click(screen.getByTestId('play-menu'));
    fireEvent.click(await screen.findByRole('button', { name: /^记忆/ }));
    await screen.findByText('旧剧情');
    return row;
  }

  it('修正记忆后立即显示新内容，再编辑和后续摘要不会读到旧叙事', async () => {
    const row = await openMemory();
    fireEvent.click(screen.getByText('编辑'));
    fireEvent.change(screen.getByDisplayValue('旧剧情'), { target: { value: '我们在码头相遇' } });
    fireEvent.click(screen.getByText('保存'));
    await waitFor(() => expect(screen.queryByText('保存')).toBeNull());
    expect(useSession.getState().memories[0].text).toBe('我们在码头相遇');
    expect((await db.memories.get(row.id))?.assistantText).not.toBe('旧剧情');
    fireEvent.click(screen.getByText('编辑'));
    expect(screen.getByDisplayValue('我们在码头相遇')).toBeTruthy();
  });

  it('重新生成后记忆库不显示旧路线的摘要，也不删除旧记录', async () => {
    const row = await openMemory();
    fireEvent.click(screen.getByText('关闭'));
    await act(() => useSession.getState().branchTo(row.fromMessageId!));
    fireEvent.click(screen.getByTestId('play-menu'));
    fireEvent.click(await screen.findByRole('button', { name: /^记忆/ }));
    expect(screen.queryByText('旧剧情')).toBeNull();
    expect((await db.memories.get(row.id))?.text).toBe('旧剧情');
  });

  it('重新生成出字前停止，原来的路线和记忆一同恢复', async () => {
    const row = await openMemory();
    fireEvent.click(screen.getByText('关闭'));
    setAdapter(hangingAdapter(''));
    let done: Promise<void>;
    act(() => { done = useSession.getState().regenerate(); });
    await waitFor(() => expect(useSession.getState().memoryCount).toBe(0));
    await act(async () => {
      useSession.getState().stop();
      await done;
    });
    expect(useSession.getState().messages.at(-1)?.id).toBe(row.toMessageId);
    expect(useSession.getState().memories.map((m) => m.id)).toEqual([row.id]);
  });

  it('未配置模型时提供直达设置的入口，切换前可继续写草稿', async () => {
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    const chatId = useSession.getState().chatId!;
    const box = screen.getByPlaceholderText('可先写草稿，配置模型后发送');
    fireEvent.change(box, { target: { value: '继续保留的草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '尚未选择模型 · 去配置' }));
    expect(window.location.hash).toBe('#/settings');
    expect(useComposer.getState().texts[chatId]).toBe('继续保留的草稿');
  });
  it('输入框左侧有图片选择入口，重开对话后能显示随讯息保存的图片', async () => {
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    expect(screen.getByRole('button', { name: '添加图片' })).toBeTruthy();
    const chatId = useSession.getState().chatId!;
    const bytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10).buffer;
    await db.assets.add({ id: 'msgimg_playtest', mime: 'image/png', size: bytes.byteLength, bytes });
    await db.messages.add({ id: 'm_playtest', chatId, parentId: null, role: 'user', raw: '',
      status: 'complete', tokensIn: 0, tokensOut: 0, model: '', createdAt: 1, imageAssetIds: ['msgimg_playtest'] });
    await db.chats.update(chatId, { currentLeafId: 'm_playtest' });
    await useSession.getState().openChat(chatId);
    expect(await screen.findByRole('img', { name: '聊天图片 1' })).toBeTruthy();
    await useSession.getState().deleteMessage('m_playtest');
    expect(await db.assets.get('msgimg_playtest')).toBeUndefined();
  });

  it('网络中断后直接点重新生成能恢复，半条原文仍留在旧分支', async () => {
    setAdapter({
      id: 'mock', async listModels() { return []; },
      async *streamChat() {
        yield { type: 'text', delta: '中断前的内容' };
        yield { type: 'error', message: '连接中断，请重试' };
      },
    });
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    fireEvent.change(screen.getByPlaceholderText(/开始你的第一次 AI 聊天吧|可先写草稿，配置模型后发送/), { target: { value: '继续剧情' } });
    fireEvent.click(screen.getByText('发送'));
    await waitFor(() => expect(useSession.getState().streaming).toBe(false));
    expect(screen.getByText('中断前的内容')).toBeTruthy();
    const partialId = useSession.getState().messages[1].id;
    setAdapter(createMockAdapter('重试成功的回复', { chunkSize: 100, delayMs: 0 }));
    fireEvent.click(screen.getByRole('button', { name: '重新生成' }));
    await waitFor(() => expect(screen.getByText('重试成功的回复')).toBeTruthy());
    expect((await db.messages.get(partialId))?.raw).toBe('中断前的内容');
    const rows = await db.messages.toArray();
    expect(rows.filter((row) => row.role === 'user')).toHaveLength(1);
  });

  it('渲染开场白并可发送一条消息，回复中出现可点选项', async () => {
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    // 卡片打开时，互动页占满聊天框
    expect(document.querySelector('iframe')).toBeTruthy();
    const box = screen.getByPlaceholderText(/开始你的第一次 AI 聊天吧|可先写草稿，配置模型后发送/);
    fireEvent.change(box, { target: { value: '你好' } });
    fireEvent.click(screen.getByText('发送'));
    await waitFor(() => expect(screen.getByText(/逼近一步/)).toBeTruthy());
  });

  it('点选项会把选项文本作为下一轮输入发出', async () => {
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    const box = screen.getByPlaceholderText(/开始你的第一次 AI 聊天吧|可先写草稿，配置模型后发送/);
    fireEvent.change(box, { target: { value: '你好' } });
    fireEvent.click(screen.getByText('发送'));
    await waitFor(() => expect(screen.getByText(/逼近一步/)).toBeTruthy());
    fireEvent.click(screen.getByText(/逼近一步/));
    await waitFor(() => expect(screen.getByText(/A\. 逼近一步/)).toBeTruthy());
  });

  it('等待吐字时显示提示，并且可以把生成停下來', async () => {
    setAdapter(hangingAdapter(''));
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));

    const box = screen.getByPlaceholderText(/开始你的第一次 AI 聊天吧|可先写草稿，配置模型后发送/);
    fireEvent.change(box, { target: { value: '你好' } });
    fireEvent.click(screen.getByText('发送'));

    // 一個字都還沒吐：要有「正在等模型吐字」的提示，而不是一片空白
    await waitFor(() => expect(screen.getByTestId('waiting-hint')).toBeTruthy());
    // 而且發送鈕要換成停止鈕
    expect(screen.getByTestId('composer-stop')).toBeTruthy();

    fireEvent.click(screen.getByTestId('composer-stop'));
    await waitFor(() => expect(useSession.getState().streaming).toBe(false));
    expect(screen.queryByTestId('waiting-hint')).toBeNull();
  });

  it('生成中按停止：已吐出的部分留在畫面上，也不顯示錯誤', async () => {
    setAdapter(hangingAdapter('已經吐出來的一段'));
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));

    const box = screen.getByPlaceholderText(/开始你的第一次 AI 聊天吧|可先写草稿，配置模型后发送/);
    fireEvent.change(box, { target: { value: '你好' } });
    fireEvent.click(screen.getByText('发送'));
    await waitFor(() => expect(useSession.getState().draft).toBe('已經吐出來的一段'));

    fireEvent.click(screen.getByTestId('composer-stop'));
    await waitFor(() => expect(useSession.getState().streaming).toBe(false));

    await waitFor(() => expect(screen.getByText('已經吐出來的一段')).toBeTruthy());
    expect(useSession.getState().error).toBeNull();
  });

  it('顶栏只显示模型；上下文占用是输入框旁边的图标按钮，点开才看明细', async () => {
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));

    // 顶栏不再塞上下文文字（以前会被挤到「文字被吞」）
    expect(screen.queryByTestId('context-hud')).toBeNull();
    expect(screen.getByText('尚未选择模型')).toBeTruthy();

    // 图标按钮在输入框和发送键中间
    await waitFor(() => expect(screen.getByTestId('context-button')).toBeTruthy());
    const box = screen.getByPlaceholderText(/开始你的第一次 AI 聊天吧|可先写草稿，配置模型后发送/);
    const btn = screen.getByTestId('context-button');
    expect(box.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('context-button').textContent).toMatch(/^\d+$/);

    fireEvent.click(screen.getByTestId('context-button'));
    await waitFor(() => expect(screen.getByText('上下文占用')).toBeTruthy());
    expect(screen.getByText('系统提示词')).toBeTruthy();
    expect(screen.getByText('合计')).toBeTruthy();
  });

  it('四个入口收成一个菜单，按下才显示', async () => {
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    expect(screen.queryByTestId('play-menu-panel')).toBeNull();
    fireEvent.click(screen.getByTestId('play-menu'));
    await waitFor(() => expect(screen.getByTestId('play-menu-panel')).toBeTruthy());
    expect(screen.getByTestId('play-menu-panel').textContent).toContain('记忆');
  });

  it('滚动浮钮只跟随用户实际滚动；静止、程序滚动和上下边缘都隐藏', async () => {
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    const box = screen.getByPlaceholderText(/开始你的第一次 AI 聊天吧|可先写草稿，配置模型后发送/);
    fireEvent.change(box, { target: { value: '你好' } });
    fireEvent.click(screen.getByText('发送'));
    // 等真的有一则讯息落地（否则互动页还占着聊天区，找不到滚动容器）
    await waitFor(() => expect(useSession.getState().streaming).toBe(false));
    await waitFor(() => expect(useSession.getState().messages.length).toBeGreaterThan(0));

    const el = screen.getByTestId('message-scroll');
    Object.defineProperty(el, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(el, 'clientHeight', { value: 400, configurable: true });

    const move = (top: number, wheelDelta?: number) => {
      if (wheelDelta !== undefined) fireEvent.wheel(el, { deltaY: wheelDelta });
      el.scrollTop = top;
      fireEvent.scroll(el);
    };
    const expectHidden = () => {
      expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
      expect(screen.queryByTestId('scroll-to-top')).toBeNull();
      expect(screen.getByTestId('scroll-button').tabIndex).toBe(-1);
    };

    // 路径切换、布局变化和自动跟随也可能触发 scroll，但不能让按钮出现。
    move(0);
    move(250);
    expectHidden();

    move(500, 250);
    await waitFor(() => expect(screen.getByTestId('scroll-to-bottom')).toBeTruthy());
    expect(screen.getByTestId('scroll-to-bottom').textContent).toBe('');

    move(100, -400);
    await waitFor(() => expect(screen.getByTestId('scroll-to-top')).toBeTruthy());
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
    await waitFor(expectHidden, { timeout: 1700 });

    move(1600, 1500);
    expectHidden();
    move(1632, 80); // iOS 橡皮筋：位置可能越过真实边缘。
    expectHidden();
    move(1300, -300);
    expect(screen.getByTestId('scroll-to-top')).toBeTruthy();
    move(0, -1300);
    expectHidden();
    move(-20, -80);
    expectHidden();
  });

  it('右上角 + 按钮新开一个对话', async () => {
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    const box = screen.getByPlaceholderText(/开始你的第一次 AI 聊天吧|可先写草稿，配置模型后发送/);
    fireEvent.change(box, { target: { value: '你好' } });
    fireEvent.click(screen.getByText('发送'));
    await waitFor(() => expect(useSession.getState().messages.length).toBe(2));
    await waitFor(() => expect(useSession.getState().streaming).toBe(false));
    const before = useSession.getState().chatId;

    fireEvent.click(screen.getByTestId('play-new-chat'));
    await waitFor(() => expect(useSession.getState().chatId).not.toBe(before));
    await waitFor(() => expect(useSession.getState().messages.length).toBe(0));
  });

  it('输入框草稿：切到别的页面（组件卸载）再回来还在', async () => {
    const first = render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    fireEvent.change(screen.getByPlaceholderText(/开始你的第一次 AI 聊天吧|可先写草稿，配置模型后发送/), { target: { value: '打到一半的话' } });
    first.unmount();

    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    const box = screen.getByPlaceholderText(/开始你的第一次 AI 聊天吧|可先写草稿，配置模型后发送/) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe('打到一半的话'));
  });

  async function openChatList() {
    fireEvent.click(screen.getByTestId('play-menu'));
    fireEvent.click(await screen.findByRole('button', { name: '对话' }));
    await screen.findByText('对话列表');
  }

  it('对话的三点只打开操作选单，取消不会删除，确认才删除', async () => {
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    const id = useSession.getState().chatId!;
    const title = (await db.chats.get(id))!.title;
    await openChatList();
    const open = screen.getByRole('button', { name: '更多操作：' + title });
    expect(screen.queryByRole('button', { name: '删除对话' })).toBeNull();
    fireEvent.click(open);
    expect(open.getAttribute('aria-expanded')).toBe('true');
    expect(await db.chats.get(id)).toBeTruthy();
    expect(screen.getByRole('button', { name: '复制对话' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '导出对话' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '导入对话' })).toBeTruthy();
    const panel = screen.getByRole('group', { name: '对话操作' });
    fireEvent.click(open);
    expect(open.getAttribute('aria-expanded')).toBe('false');
    expect(panel.isConnected).toBe(true); // 收起也保留节点，让退出过渡能播完。
    expect(panel.getAttribute('aria-hidden')).toBe('true');
    expect(screen.queryByRole('button', { name: '删除对话' })).toBeNull();
    fireEvent.click(open);
    fireEvent.click(screen.getByRole('button', { name: '删除对话' }));
    const dialog = await screen.findByRole('alertdialog', { name: '删除对话？' });
    expect(dialog.textContent).toContain(title);
    expect(await db.chats.get(id)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await db.chats.get(id)).toBeTruthy();
    if (open.getAttribute('aria-expanded') === 'false') fireEvent.click(open);
    fireEvent.click(screen.getByRole('button', { name: '删除对话' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '确认删除' }));
    await waitFor(async () => expect(await db.chats.get(id)).toBeUndefined());
  });

  it('复制打开一份新对话，键盘排序可在重开列表后保留', async () => {
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    const id = useSession.getState().chatId!;
    const title = (await db.chats.get(id))!.title;
    await openChatList();
    fireEvent.click(screen.getByRole('button', { name: '更多操作：' + title }));
    fireEvent.click(screen.getByRole('button', { name: '复制对话' }));
    await waitFor(() => expect(useSession.getState().chatId).not.toBe(id));
    await waitFor(() => expect(screen.queryByText('对话列表')).toBeNull());
    expect((await db.chats.get(useSession.getState().chatId!))?.title).toBe(title + ' · 副本');
    await openChatList();
    const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[data-chat-drag-row]'));
    await waitFor(() => expect(rows()).toHaveLength(2));
    const move = rows()[0].querySelector('button')!;
    const prior = rows().map((node) => node.dataset.chatDragRow);
    fireEvent.keyDown(move, { key: 'ArrowDown', altKey: true });
    expect(rows().map((node) => node.dataset.chatDragRow)).toEqual([...prior].reverse());
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    await openChatList();
    await waitFor(() => expect(rows().map((node) => node.dataset.chatDragRow)).toEqual([...prior].reverse()));
  });

  it('点击消息才展开该条的图标；独立分支不发模型、不碰原对话', async () => {
    const model = createMockAdapter('不应自动发出');
    const requests = vi.spyOn(model, 'streamChat');
    setAdapter(model);
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    const original = useSession.getState().chatId!;
    await db.messages.bulkAdd([
      { id: 'm_branch_u', chatId: original, parentId: null, role: 'user', raw: '起点', status: 'complete', tokensIn: 0, tokensOut: 0, model: '', createdAt: 1 },
      { id: 'm_branch_a', chatId: original, parentId: 'm_branch_u', role: 'assistant', raw: '原有续写', status: 'complete', tokensIn: 0, tokensOut: 0, model: '', createdAt: 2 },
    ]);
    await db.chats.update(original, { currentLeafId: 'm_branch_a' });
    await act(() => useSession.getState().openChat(original));
    expect(screen.queryByRole('group', { name: '消息操作' })).toBeNull();
    const checkIcons = () => {
      const group = screen.getByRole('group', { name: '消息操作' });
      expect(within(group).getByRole('button', { name: '分支' })).toBeTruthy();
      expect(within(group).getByRole('button', { name: '在此重新生成' })).toBeTruthy();
      for (const button of within(group).getAllByRole('button')) {
        expect(button.querySelector('svg')).toBeTruthy();
        expect(button.textContent).toBe('');
      }
      return group;
    };
    fireEvent.click(screen.getByText('原有续写'));
    const assistantGroup = checkIcons();
    fireEvent.click(screen.getByText('原有续写'));
    expect(assistantGroup.isConnected).toBe(true);
    expect(assistantGroup.getAttribute('aria-hidden')).toBe('true');
    expect(screen.queryByRole('button', { name: '分支' })).toBeNull();
    fireEvent.click(screen.getByText('原有续写'));
    fireEvent.click(screen.getByText('起点'));
    expect(assistantGroup.getAttribute('aria-hidden')).toBe('true');
    fireEvent.click(within(checkIcons()).getByRole('button', { name: '分支' }));
    await waitFor(() => expect(useSession.getState().chatId).not.toBe(original));
    expect(useSession.getState().messages.map((m) => m.raw)).toEqual(['起点']);
    expect((await db.chats.get(original))!.currentLeafId).toBe('m_branch_a');
    expect(requests).not.toHaveBeenCalled();
    expect(screen.queryByRole('group', { name: '消息操作' })).toBeNull();
    fireEvent.click(screen.getByText('起点'));
    const actions = checkIcons();
    const remove = within(actions).getByRole('button', { name: '删除消息' }) as HTMLButtonElement;
    await waitFor(() => expect(remove.disabled).toBe(false));
    fireEvent.click(remove);
    const dialog = await screen.findByRole('alertdialog', { name: '删除消息？' });
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(useSession.getState().messages).toHaveLength(1);
  });

  it('在较早的用户消息重新生成：请求用该轮，不重复写用户消息，也不删除原后续', async () => {
    const model = createMockAdapter('这个旧位置的新回复', { chunkSize: 100, delayMs: 0 });
    const requests = vi.spyOn(model, 'streamChat');
    setAdapter(model);
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));
    const chatId = useSession.getState().chatId!;
    const records = [
      ['m_retry_first', null, 'user', '先看站牌'],
      ['m_retry_old', 'm_retry_first', 'assistant', '原来的第一轮回复'],
      ['m_retry_later', 'm_retry_old', 'user', '后来才走到月台'],
      ['m_retry_end', 'm_retry_later', 'assistant', '原来的后续回复'],
    ] as const;
    await db.messages.bulkAdd(records.map(([id, parentId, role, raw], i) => ({
      id, chatId, parentId, role, raw, status: 'complete', tokensIn: 0, tokensOut: 0, model: '', createdAt: i + 1,
    })));
    await db.chats.update(chatId, { currentLeafId: 'm_retry_end' });
    await act(() => useSession.getState().openChat(chatId));
    fireEvent.click(screen.getByText('先看站牌'));
    fireEvent.click(screen.getByRole('button', { name: '在此重新生成' }));
    await waitFor(() => expect(useSession.getState().messages.at(-1)?.raw).toBe('这个旧位置的新回复'));
    expect(useSession.getState().chatId).toBe(chatId);
    expect(useSession.getState().messages.at(-1)?.parentId).toBe('m_retry_first');
    expect(requests).toHaveBeenCalledTimes(1);
    expect(requests.mock.calls[0][1].messages.filter((message) => message.role === 'user')
      .map((message) => message.content)).toEqual(['先看站牌']);
    for (const [id, , , raw] of records) expect((await db.messages.get(id))?.raw).toBe(raw);
    expect((await db.messages.where('chatId').equals(chatId).toArray()).filter((m) => m.role === 'user')).toHaveLength(2);
    expect(await db.chats.count()).toBe(1);
  });

  it('生成期间输入框与发送键一起锁住，只留「停止」', async () => {
    setAdapter(hangingAdapter(''));
    render(<PlayScreen />);
    await waitFor(() => expect(useSession.getState().ready).toBe(true));

    const box = screen.getByPlaceholderText(/开始你的第一次 AI 聊天吧|可先写草稿，配置模型后发送/);
    fireEvent.change(box, { target: { value: '你好' } });
    fireEvent.click(screen.getByText('发送'));
    await waitFor(() => expect(useSession.getState().streaming).toBe(true));

    // 严格一对：生成中不能打字、也不能再发一条
    await waitFor(() => expect(screen.getByPlaceholderText('AI 正在回复…').hasAttribute('disabled')).toBe(true));
    expect(screen.queryByText('发送')).toBeNull();
    fireEvent.click(screen.getByTestId('composer-stop'));
    await waitFor(() => expect(useSession.getState().streaming).toBe(false));
  });
});
