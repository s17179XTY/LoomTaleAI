import type { StreamEvent } from './types';

/** 只在还没收到正文或思考内容时重试：通用模型接口没有安全续传位置。 */
export async function* streamWithRetry(
  attemptStream: () => AsyncGenerator<StreamEvent>,
  signal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal?.aborted) return;
    let receivedContent = false;
    let failure: Extract<StreamEvent, { type: 'error' }> = {
      type: 'error', message: '连接提前断开，流式输出已中断。', retryable: true,
    };
    try {
      for await (const event of attemptStream()) {
        if (signal?.aborted) return;
        if (event.type === 'error') { failure = event; break; }
        if ((event.type === 'text' || event.type === 'reasoning') && event.delta) receivedContent = true;
        yield event;
        if (event.type === 'done') return;
      }
    } catch (error) {
      failure = { type: 'error', message: '连接中断：' + (error instanceof Error ? error.message : String(error)), retryable: true };
    }
    if (signal?.aborted) return;
    const retryable = failure.retryable ?? (failure.status === 408 || failure.status === 429 || (failure.status !== undefined && failure.status >= 500));
    if (receivedContent || !retryable || attempt === 2) {
      yield { ...failure, message: failure.message + (receivedContent ? '\n可按「重新生成」重试。' : attempt > 0 ? '\n自动重试后仍未恢复，请检查网络后重新生成。' : '') };
      return;
    }
    await waitForRetry(1000 * (attempt + 1), signal);
  }
}

function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
    if (signal?.aborted) finish();
  });
}
