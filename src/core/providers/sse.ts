export interface SseEvent { event?: string; data: string; }

interface SseOptions { signal?: AbortSignal; idleTimeoutMs?: number; }

/** 按事件边界解析；网络分片、UTF-8 字符边界与 SSE 事件边界互不相同。 */
export async function* parseSSE(stream: ReadableStream<Uint8Array>, options: SseOptions = {}): AsyncGenerator<SseEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let data: string[] = [];
  let event: string | undefined;
  let ended = false;
  try {
    while (true) {
      const { done, value } = await readChunk(reader, options);
      ended = done;
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let index = buffer.search(/[\r\n]/);
      while (index >= 0) {
        // CRLF 可以恰好被拆在两个网络分片中。
        if (!done && buffer[index] === '\r' && index === buffer.length - 1) break;
        const line = buffer.slice(0, index);
        const separator = buffer[index] === '\r' && buffer[index + 1] === '\n' ? 2 : 1;
        buffer = buffer.slice(index + separator);
        if (line === '') {
          if (data.length) yield { ...(event ? { event } : {}), data: data.join('\n') };
          data = [];
          event = undefined;
        } else if (!line.startsWith(':')) {
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          let content = colon < 0 ? '' : line.slice(colon + 1);
          if (content.startsWith(' ')) content = content.slice(1);
          if (field === 'data') data.push(content);
          if (field === 'event') event = content;
        }
        index = buffer.search(/[\r\n]/);
      }
      // 未经过空行分隔的尾部不能被当作完整事件。
      if (done) break;
    }
  } finally {
    if (!ended) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>, options: SseOptions): Promise<ReadableStreamReadResult<Uint8Array>> {
  return new Promise((resolve, reject) => {
    const { signal } = options;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    const fail = (error: Error) => {
      cleanup();
      reject(error);
      void reader.cancel().catch(() => undefined);
    };
    const abort = () => fail(new DOMException('已停止生成', 'AbortError'));
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    // 心跳字节也会重置计时，允许模型长时间思考；断开但没有 EOF 时不会永久锁住输入。
    timer = setTimeout(() => fail(new DOMException('连接长时间没有响应，流式输出已中断', 'TimeoutError')), options.idleTimeoutMs ?? 90_000);
    reader.read().then(
      (chunk) => { cleanup(); resolve(chunk); },
      (error) => { cleanup(); reject(error); },
    );
  });
}
