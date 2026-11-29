import { parseSSE } from './sse';
import { type ChatRequest, type ProviderAdapter, type ProviderConfig, type StreamEvent } from './types';
import { streamWithRetry } from './stream';

export function buildOpenAIBody(cfg: ProviderConfig, req: ChatRequest): Record<string, unknown> {
  void cfg;
  const { params, capabilities } = req;
  const body: Record<string, unknown> = {
    model: req.model,
    messages: req.messages.map(({ images, ...m }) => images?.length ? {
      ...m,
      content: [
        ...(m.content ? [{ type: 'text', text: m.content }] : []),
        ...images.map(({ mime, base64 }) => ({ type: 'image_url', image_url: { url: `data:${mime};base64,${base64}` } })),
      ],
    } : m),
    stream: true,
  };
  if (capabilities.temperature) body.temperature = params.temperature;
  if (capabilities.topP) body.top_p = params.topP;
  if (capabilities.presencePenalty) body.presence_penalty = params.presencePenalty;
  if (capabilities.frequencyPenalty) body.frequency_penalty = params.frequencyPenalty;
  if (capabilities.maxTokens) body.max_tokens = params.maxTokens;
  // 思考強度：OpenAI 兼容協議用頂層 reasoning_effort。
  // 以前這裡發 thinking:{type,budget_tokens}（Claude 風格），多數兼容站不認；Claude 原生在 anthropic.ts 裡另外處理。
  if (req.thinkingLevel) body.reasoning_effort = req.thinkingLevel;
  return body;
}

function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  return base.endsWith('/v1') ? base + path : base + '/v1' + path;
}

export function describeFetchError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return [
    '请求失败：' + raw,
    '常见原因：1) 该服务商不允许浏览器直连（CORS）；2) 网络或代理不通；3) Base URL 写错。',
    '可在设置页点「测试连接」进一步确认。',
  ].join('\n');
}

export const openAIAdapter: ProviderAdapter = {
  id: 'openai',
  async listModels(cfg) {
    const res = await fetch(joinUrl(cfg.baseUrl, '/models'), {
      headers: {
        ...(cfg.apiKey ? { Authorization: 'Bearer ' + cfg.apiKey } : {}),
        ...cfg.extraHeaders,
      },
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = (await res.json()) as { data?: { id: string }[] };
    return (json.data ?? []).map((m) => m.id);
  },
  async *streamChat(cfg, req): AsyncGenerator<StreamEvent> {
    yield* streamWithRetry(() => streamOpenAI(cfg, req), req.signal);
  },
};

async function* streamOpenAI(cfg: ProviderConfig, req: ChatRequest): AsyncGenerator<StreamEvent> {
  let res: Response;
  try {
    res = await fetch(joinUrl(cfg.baseUrl, '/chat/completions'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(cfg.apiKey ? { Authorization: 'Bearer ' + cfg.apiKey } : {}),
        ...cfg.extraHeaders,
      },
      body: JSON.stringify(buildOpenAIBody(cfg, req)),
      signal: req.signal,
    });
  } catch (err) {
    // 使用者按了「停止」：這不是錯誤，是預期行為
    if (req.signal?.aborted) return;
    yield { type: 'error', message: describeFetchError(err), retryable: true };
    return;
  }
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    yield { type: 'error', message: 'HTTP ' + res.status + ' ' + text.slice(0, 300), status: res.status };
    return;
  }
  for await (const ev of parseSSE(res.body, { signal: req.signal })) {
    if (req.signal?.aborted) break;
    if (ev.data === '[DONE]') { yield { type: 'done', finishReason: 'stop' }; return; }
    if (!ev.data) continue;
    try {
      const json = JSON.parse(ev.data) as {
        choices?: { delta?: { content?: string; reasoning_content?: string }; finish_reason?: string }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
        error?: { message?: string };
      };
      if (json.error) {
        yield { type: 'error', message: json.error.message ?? '服务商返回流式错误' };
        return;
      }
      const delta = json.choices?.[0]?.delta;
      if (delta?.reasoning_content) yield { type: 'reasoning', delta: delta.reasoning_content };
      if (delta?.content) yield { type: 'text', delta: delta.content };
      if (json.usage) {
        yield {
          type: 'usage',
          inputTokens: json.usage.prompt_tokens ?? 0,
          outputTokens: json.usage.completion_tokens ?? 0,
        };
      }
      const finish = json.choices?.[0]?.finish_reason;
      if (finish) yield { type: 'done', finishReason: finish };
    } catch {
      yield { type: 'error', message: '流式数据格式损坏，输出已中断。', retryable: true };
      return;
    }
  }
}
