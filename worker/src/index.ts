import { corsHeaders, route } from './router';
import type { Env } from './types';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      // 区分平台故障与明确的资源限制；普通 D1 错误和 KV 503 并不等于用完配额。
      const quota = /too many api requests|subrequest.*limit|quota|resource limit|rate limit|\b(?:1102|1202|429)\b/i.test(message);
      const unavailable = /service unavailable|temporarily unavailable|database is overloaded|\b503\b/i.test(message);
      const code = quota ? 'backend_quota' : unavailable ? 'backend_unavailable' : 'internal';
      // 不把存储错误里可能附带的原始参数写入日志或响应。
      console.error('unhandled', code);
      const cors = corsHeaders(env, request.headers.get('origin'));
      return new Response(JSON.stringify({
        ok: false,
        code,
        message: quota ? '雲端額度/資源暫時用盡，請稍後再試（本機資料不受影響）'
          : unavailable ? '同步服务暂时不可用，请稍后再试'
            : '伺服器內部錯誤（不是你的帳號或資料問題）',
      }), {
        status: quota || unavailable ? 503 : 500,
        headers: { 'content-type': 'application/json; charset=utf-8', ...cors },
      });
    }
  },
};