import { describe, it, expect, vi } from 'vitest';
import { parseSSE } from './sse';

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const chunk of chunks) c.enqueue(enc.encode(chunk));
      c.close();
    },
  });
}

describe('SSE 解析', () => {
  it('跨分片拼接 data 行', async () => {
    const stream = streamOf(['data: {"a"', ':1}\n\n', 'data: [DONE]\n\n']);
    const out: string[] = [];
    for await (const ev of parseSSE(stream)) out.push(ev.data);
    expect(out).toEqual(['{"a":1}', '[DONE]']);
  });

  it('忽略注释行与空行', async () => {
    const stream = streamOf([': ping\n\n', 'data: x\n\n']);
    const out: string[] = [];
    for await (const ev of parseSSE(stream)) out.push(ev.data);
    expect(out).toEqual(['x']);
  });

  it('事件名与多行 data 属于同一个事件，保留 data 中额外的空格', async () => {
    const out = [];
    for await (const ev of parseSSE(streamOf(['event: message\r', '\ndata: first\r\ndata:  second\r\n\r\n']))) out.push(ev);
    expect(out).toEqual([{ event: 'message', data: 'first\n second' }]);
  });

  it('不把连接末尾尚未完整分隔的事件交给模型解析', async () => {
    const out = [];
    for await (const ev of parseSSE(streamOf(['data: {"unfinished":true}']))) out.push(ev);
    expect(out).toEqual([]);
  });

  it('UTF-8 中文被网络拆成逐字节时仍然完整', async () => {
    const bytes = new TextEncoder().encode('data: 你好\n\n');
    const stream = new ReadableStream<Uint8Array>({ start(c) {
      for (const byte of bytes) c.enqueue(new Uint8Array([byte]));
      c.close();
    } });
    const out = [];
    for await (const ev of parseSSE(stream)) out.push(ev.data);
    expect(out).toEqual(['你好']);
  });

  it('停止时即使下一片永远不来，也会取消读取并释放连接', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const controller = new AbortController();
    const iterator = parseSSE(stream, { signal: controller.signal });
    const next = iterator.next();
    const failed = expect(next).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await failed;
    expect(cancelled).toBe(true);
    expect(stream.locked).toBe(false);
  });

  it('连接长时间没有任何字节时明确报超时并取消读取', async () => {
    vi.useFakeTimers();
    try {
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
      const next = parseSSE(stream, { idleTimeoutMs: 100 }).next();
      const failed = expect(next).rejects.toMatchObject({ name: 'TimeoutError' });
      await vi.advanceTimersByTimeAsync(101);
      await failed;
      expect(cancelled).toBe(true);
      expect(stream.locked).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});
