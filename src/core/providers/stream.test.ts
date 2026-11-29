import { afterEach, describe, expect, it, vi } from 'vitest';
import { openAIAdapter } from './openai';
import { anthropicAdapter } from './anthropic';
import { DEFAULT_PARAMS, DEFAULT_CAPABILITY } from '../storage/types';
import type { ChatRequest, StreamEvent } from './types';

const cfg = { id: 'test', baseUrl: 'https://provider.example.test', apiKey: '', extraHeaders: {} };
const request: ChatRequest = {
  model: 'test', messages: [{ role: 'user', content: '你好' }],
  params: DEFAULT_PARAMS, capabilities: DEFAULT_CAPABILITY,
};
const encoder = new TextEncoder();
const response = (text: string) => new Response(new ReadableStream<Uint8Array>({ start(c) {
  c.enqueue(encoder.encode(text)); c.close();
} }), { headers: { 'content-type': 'text/event-stream' } });
const collect = async (events: AsyncGenerator<StreamEvent>) => {
  const result: StreamEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
};
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('Anthropic 保留历史与仅图片的本轮输入，且将后置词放进本轮文字块', async () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => response('data: {"type":"message_stop"}\n\n'));
  vi.stubGlobal('fetch', fetcher);
  const image = { mime: 'image/png' as const, base64: 'iVBORw0KGgo=' };
  const part = { type: 'image', source: { type: 'base64', media_type: image.mime, data: image.base64 } };
  await collect(anthropicAdapter.streamChat(cfg, {
    ...request, capabilities: { ...request.capabilities, imageInput: true },
    messages: [
      { role: 'user', content: '历史', images: [image] },
      { role: 'assistant', content: '回复' },
      { role: 'system', content: '后置词', position: 'post' },
      { role: 'user', content: '', images: [image], position: 'post' },
    ],
  }));
  const body = JSON.parse(fetcher.mock.calls[0][1].body as string);
  expect(body.messages).toEqual([
    { role: 'user', content: [{ type: 'text', text: '历史' }, part] },
    { role: 'assistant', content: '回复' },
    { role: 'user', content: [{ type: 'text', text: '后置词' }, part] },
  ]);
});

describe.each([
  { name: 'OpenAI', adapter: openAIAdapter, delta: 'data: {"choices":[{"delta":{"content":"回复"}}]}\n\n', reasoning: 'data: {"choices":[{"delta":{"reasoning_content":"思考"}}]}\n\n', end: 'data: [DONE]\n\n' },
  { name: 'Anthropic', adapter: anthropicAdapter, delta: 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"回复"}}\n\n', reasoning: 'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"思考"}}\n\n', end: 'event: message_stop\ndata: {"type":"message_stop"}\n\n' },
])('$name 流式连接', ({ adapter, delta, reasoning, end }) => {
  it('首字前网络失败会自动重试并交付完整回复', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    vi.stubGlobal('fetch', async () => {
      if (++attempts === 1) throw new TypeError('Failed to fetch');
      return response(delta + end);
    });
    const pending = collect(adapter.streamChat(cfg, request));
    await vi.advanceTimersByTimeAsync(3500);
    const result = await pending;
    expect(result.filter((ev) => ev.type === 'text')).toEqual([{ type: 'text', delta: '回复' }]);
    expect(result.some((ev) => ev.type === 'done')).toBe(true);
    expect(result.some((ev) => ev.type === 'error')).toBe(false);
    expect(attempts).toBe(2);
  });

  it('已有半条回复而连接提前结束时明确报中断，不自动重发或谎报完成', async () => {
    let attempts = 0;
    vi.stubGlobal('fetch', async () => { attempts++; return response(delta); });
    const result = await collect(adapter.streamChat(cfg, request));
    expect(result.filter((ev) => ev.type === 'text')).toEqual([{ type: 'text', delta: '回复' }]);
    expect(result.some((ev) => ev.type === 'done')).toBe(false);
    expect(result.find((ev) => ev.type === 'error')).toMatchObject({ message: expect.stringMatching(/中断|断开/) });
    expect(attempts).toBe(1);
  });

  it('认证失败不重试', async () => {
    let attempts = 0;
    vi.stubGlobal('fetch', async () => { attempts++; return new Response('unauthorized', { status: 401 }); });
    const result = await collect(adapter.streamChat(cfg, request));
    expect(result.find((ev) => ev.type === 'error')).toMatchObject({ status: 401 });
    expect(attempts).toBe(1);
  });

  it.each(['eof', 'read-error', '503', 'timeout'])('收到内容前遇到 %s 仍可恢复', async (kind) => {
    vi.useFakeTimers();
    let attempts = 0;
    vi.stubGlobal('fetch', async () => {
      if (++attempts > 1) return response(delta + end);
      if (kind === '503') return new Response('busy', { status: 503 });
      if (kind === 'timeout') throw new DOMException('network timeout', 'TimeoutError');
      if (kind === 'read-error') return new Response(new ReadableStream({ start(c) { c.error(new TypeError('network reset')); } }));
      return response(': heartbeat\n\n');
    });
    const pending = collect(adapter.streamChat(cfg, request));
    await vi.advanceTimersByTimeAsync(3500);
    expect((await pending).filter((ev) => ev.type === 'text')).toEqual([{ type: 'text', delta: '回复' }]);
    expect(attempts).toBe(2);
  });

  it('断线前已收到思考内容时也不偷偷重发生成请求', async () => {
    let attempts = 0;
    vi.stubGlobal('fetch', async () => { attempts++; return response(reasoning); });
    const result = await collect(adapter.streamChat(cfg, request));
    expect(result.find((ev) => ev.type === 'reasoning')).toMatchObject({ delta: '思考' });
    expect(result.find((ev) => ev.type === 'error')).toBeTruthy();
    expect(attempts).toBe(1);
  });

  it('持续断网最多重试两次，然后明确失败并结束等待', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    vi.stubGlobal('fetch', async () => { attempts++; throw new TypeError('offline'); });
    const pending = collect(adapter.streamChat(cfg, request));
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;
    expect(result.filter((ev) => ev.type === 'error')).toHaveLength(1);
    expect(result.some((ev) => ev.type === 'done')).toBe(false);
    expect(attempts).toBe(3);
  });

  it('已经收到结束标记时立即释放仍开着的连接', async () => {
    let cancelled = false;
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(encoder.encode(delta + end)); },
      cancel() { cancelled = true; },
    })));
    const result = await collect(adapter.streamChat(cfg, request));
    expect(result.some((ev) => ev.type === 'done')).toBe(true);
    expect(cancelled).toBe(true);
  });

  it('在重试等待中按停止不会再发请求或显示网络错误', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    vi.stubGlobal('fetch', async () => { attempts++; throw new TypeError('network'); });
    const controller = new AbortController();
    const pending = collect(adapter.streamChat(cfg, { ...request, signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await vi.advanceTimersByTimeAsync(3500);
    const result = await pending;
    expect(attempts).toBe(1);
    expect(result.some((ev) => ev.type === 'error')).toBe(false);
  });
});
