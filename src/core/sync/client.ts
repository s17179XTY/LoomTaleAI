export interface Tokens {
  accessToken: string;
  refreshToken: string;
}

export interface PulledRecord {
  kind: string;
  id: string;
  deleted: boolean;
  rev?: number;
  updatedAt?: number;
  size?: number;
  ciphertext?: string;
  blobRef?: string;
}

export interface PullResult {
  cursor: number;
  hasMore: boolean;
  records: PulledRecord[];
  quota: { used: number; limit: number };
}

export interface PushPayload {
  records: Array<{
    kind: string;
    id: string;
    rev: number;
    baseRev: number;
    updatedAt: number;
    deleted?: boolean;
    size: number;
    ciphertext?: string;
    blobRef?: string;
  }>;
}

export interface PushResult {
  accepted: Array<{ kind: string; id: string; rev: number }>;
  conflicts: Array<{ kind: string; id: string; serverRev: number; serverCiphertext?: string; serverBlobRef?: string | null }>;
  quota: { used: number; limit: number };
}

export interface MeResult {
  username: string;
  createdAt: number;
  quota: { used: number; limit: number };
  /** 被 masterKey 加密過的 DEK（密文，不是秘密） */
  wrappedDek: string;
  /** KDF 描述子（迭代數等），登入後用來確認本機參數是否一致 */
  kdf: string;
}

export type PushReceipts = Pick<PushResult, 'accepted' | 'conflicts'>;

export class SyncApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public partialPush?: PushReceipts,
    public quota?: { used: number; limit: number },
  ) {
    super(message);
    this.name = 'SyncApiError';
  }
}

export interface SyncClientOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  /** 单次请求的期限，包括读取响应体；测试可用更短时间。 */
  timeoutMs?: number;
  /** 上层给整轮同步设的期限或取消信号。 */
  signal?: AbortSignal;
  getTokens?: () => Tokens | null;
  onTokens?: (tokens: Tokens | null) => void;
}

export interface RegisterInput {
  username: string;
  inviteCode: string;
  authKey: string;
  kdf: string;
  wrappedDek: string;
  recoveryAuthKey: string;
  recoveryWrappedDek: string;
  label?: string;
}

export interface AuthResult extends Tokens {
  username: string;
}

export interface DeviceInfo {
  id: string;
  label: string;
  createdAt: number;
  lastSeenAt: number;
  current: boolean;
}

export interface CredentialUpdate {
  newAuthKey: string;
  newKdf: string;
  newWrappedDek: string;
  newRecoveryAuthKey: string;
  newRecoveryWrappedDek: string;
}

export interface SyncClient {
  register(input: RegisterInput): Promise<AuthResult>;
  login(input: { username: string; authKey: string; label?: string }): Promise<AuthResult>;
  logout(): Promise<void>;
  me(): Promise<MeResult>;
  pull(cursor: number, limit?: number): Promise<PullResult>;
  push(payload: PushPayload): Promise<PushResult>;
  putBlob(blobId: string, bytes: Uint8Array, opts?: { replace?: boolean }): Promise<{ size: number }>;
  /** 404 回 null：KV 是最終一致的，剛上傳的檔案可能還讀不到，呼叫端要「稍後重試」而不是當失敗 */
  getBlob(blobId: string): Promise<Uint8Array | null>;
  devices(): Promise<DeviceInfo[]>;
  revokeDevice(id: string): Promise<void>;
  changePassword(input: { oldAuthKey: string } & CredentialUpdate): Promise<void>;
  /** 刪除帳號：雲端的變更日誌、密文、blob 與所有 session 一次清乾淨（不可復原） */
  deleteAccount(): Promise<void>;
  recoverStart(input: { username: string; recoveryAuthKey: string }): Promise<{ resetToken: string; recoveryWrappedDek: string }>;
  recoverFinish(input: { resetToken: string } & CredentialUpdate): Promise<void>;
}

interface CallOptions {
  method?: string;
  body?: unknown;
  auth?: boolean;
}

export function createSyncClient(opts: SyncClientOptions): SyncClient {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const doFetch = opts.fetchImpl ?? fetch;
  let tokens: Tokens | null = opts.getTokens?.() ?? null;
  let refreshInFlight: Promise<boolean> | null = null;

  async function request<T>(
    path: string, init: RequestInit, read: (response: Response) => Promise<T>, timeoutMs: number,
  ): Promise<T> {
    const parent = opts.signal;
    parent?.throwIfAborted();
    const controller = new AbortController();
    const abortFromParent = () => controller.abort(parent?.reason);
    parent?.addEventListener('abort', abortFromParent, { once: true });
    let rejectOnAbort: () => void = () => undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      rejectOnAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', rejectOnAbort, { once: true });
    });
    const timer = setTimeout(() => controller.abort(new SyncApiError(
      408, 'sync_timeout', '云端响应超时，本机资料已保留，请稍后再试。',
    )), opts.timeoutMs ?? timeoutMs);

    try {
      return await Promise.race([cancelled, (async () => {
        const response = await doFetch(base + path, { ...init, signal: controller.signal });
        controller.signal.throwIfAborted();
        const value = await read(response);
        controller.signal.throwIfAborted();
        return value;
      })()]);
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener('abort', abortFromParent);
      controller.signal.removeEventListener('abort', rejectOnAbort);
    }
  }

  async function readJson(response: Response, fallbackCode = 'http_error'): Promise<Record<string, unknown>> {
    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        const decoded: unknown = JSON.parse(text);
        if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error('Invalid JSON object');
        parsed = decoded as Record<string, unknown>;
      } catch {
        // Cloudflare 可能回 HTML，不能把整段错误页面显示给用户。
        if (response.ok) throw new SyncApiError(502, 'bad_response', '云端响应格式不正确，请稍后再试。');
      }
    }
    if (response.ok) return parsed;

    const cf = Array.isArray(parsed.errors) && parsed.errors.length > 0
      ? parsed.errors[0] as { code?: unknown; message?: unknown }
      : null;
    const code = typeof parsed.code === 'string'
      ? parsed.code
      : cf && cf.code !== undefined ? String(cf.code) : fallbackCode;
    const message = typeof parsed.message === 'string'
      ? parsed.message
      : cf && typeof cf.message === 'string' ? cf.message : 'HTTP ' + response.status;
    const partial = parsed.partialPush as Partial<PushReceipts> | undefined;
    const receipts = response.status === 413 && code === 'quota_exceeded'
      && Array.isArray(partial?.accepted) && Array.isArray(partial?.conflicts)
      ? partial as PushReceipts : undefined;
    const quota = parsed.quota as { used?: unknown; limit?: unknown } | undefined;
    throw new SyncApiError(response.status, code, message, receipts,
      typeof quota?.used === 'number' && typeof quota?.limit === 'number'
        ? { used: quota.used, limit: quota.limit }
        : undefined);
  }

  function setTokens(next: Tokens | null): void {
    tokens = next;
    opts.onTokens?.(next);
  }

  async function raw(path: string, init: CallOptions = {}): Promise<unknown> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (init.auth !== false && tokens) headers.authorization = `Bearer ${tokens.accessToken}`;
    return request(path, {
      method: init.method ?? 'GET', headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }, readJson, 30_000);
  }

  async function refresh(sentAccessToken: string | undefined): Promise<boolean> {
    if (!tokens || !sentAccessToken) return false;
    if (tokens.accessToken !== sentAccessToken) return true;
    if (!refreshInFlight) {
      const refreshToken = tokens.refreshToken;
      refreshInFlight = (async () => {
        try {
          const out = await raw('/api/auth/refresh', {
            method: 'POST', body: { refreshToken }, auth: false,
          }) as Tokens;
          setTokens({ accessToken: out.accessToken, refreshToken: out.refreshToken });
          return true;
        } catch (err) {
          // 限流、断网、超时不等于 token 失效。
          if (err instanceof SyncApiError && (err.status === 400 || err.status === 401)) {
            setTokens(null);
            return false;
          }
          throw err;
        }
      })().finally(() => { refreshInFlight = null; });
    }
    return refreshInFlight;
  }

  async function retryAfterRefresh<T>(send: () => Promise<T>, auth = true): Promise<T> {
    const sent = tokens?.accessToken;
    try {
      return await send();
    } catch (err) {
      if (auth && err instanceof SyncApiError && err.status === 401 && await refresh(sent)) return send();
      throw err;
    }
  }

  function call<T>(path: string, init: CallOptions = {}): Promise<T> {
    return retryAfterRefresh(() => raw(path, init) as Promise<T>, init.auth !== false);
  }

  function binary<T>(
    path: string, method: 'PUT' | 'GET', body: Uint8Array | undefined, read: (res: Response) => Promise<T>,
  ): Promise<T> {
    return retryAfterRefresh(() => {
      const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
      if (tokens) headers.authorization = `Bearer ${tokens.accessToken}`;
      return request(path, { method, headers, body: body?.slice().buffer as ArrayBuffer | undefined }, read, 45_000);
    });
  }

  return {
    async register(input) {
      const out = await call<AuthResult>('/api/auth/register', { method: 'POST', body: input, auth: false });
      setTokens({ accessToken: out.accessToken, refreshToken: out.refreshToken });
      return out;
    },
    async login(input) {
      const out = await call<AuthResult>('/api/auth/login', { method: 'POST', body: input, auth: false });
      setTokens({ accessToken: out.accessToken, refreshToken: out.refreshToken });
      return out;
    },
    async logout() {
      try {
        await call('/api/auth/logout', { method: 'POST' });
      } finally {
        // 不論伺服器成不成功，本地一定要清掉 token
        setTokens(null);
      }
    },
    async me() {
      return call<MeResult>('/api/me');
    },
    async pull(cursor, limit = 200) {
      return call<PullResult>(`/api/sync/pull?cursor=${cursor}&limit=${limit}`);
    },
    async push(payload) {
      return call<PushResult>('/api/sync/push', { method: 'POST', body: payload });
    },
    async putBlob(blobId, bytes, opts) {
      // replace=1：內容定址的 blobId 可能早就存在雲端，但密文/金鑰版本對不上。
      // 要求伺服器覆寫 KV，讓「最後一次推送」永遠對應真正的密文（v2 金鑰是決定性的，別台也解得開）。
      const query = opts?.replace ? '?replace=1' : '';
      return binary(`/api/blob/${encodeURIComponent(blobId)}${query}`, 'PUT', bytes, async (res) => {
        const parsed = await readJson(res, res.status === 413 ? 'blob_too_large' : 'http_error');
        if (parsed.ok !== true || parsed.blobId !== blobId || parsed.size !== bytes.byteLength) {
          throw new SyncApiError(502, 'missing_receipt', '云端没有确认素材上传，本机资料已保留。');
        }
        return { size: bytes.byteLength };
      });
    },
    async getBlob(blobId) {
      return binary(`/api/blob/${encodeURIComponent(blobId)}`, 'GET', undefined, async (res) => {
        // KV 可能暂时查不到，保留本地引用下次再试。
        if (res.status === 404) return null;
        if (!res.ok) await readJson(res);
        return new Uint8Array(await res.arrayBuffer());
      });
    },
    async devices() {
      const out = await call<{ devices: DeviceInfo[] }>('/api/devices');
      return out.devices;
    },
    async revokeDevice(id) {
      await call(`/api/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    async changePassword(input) {
      await call('/api/auth/password', { method: 'POST', body: input });
    },
    async deleteAccount() {
      try {
        await call('/api/account', { method: 'DELETE' });
      } finally {
        // 帳號沒了，本地 token 一定失效
        setTokens(null);
      }
    },
    async recoverStart(input) {
      const out = await call<{ resetToken: string; recoveryWrappedDek: string }>('/api/auth/recover/start', {
        method: 'POST',
        body: input,
        auth: false,
      });
      return { resetToken: out.resetToken, recoveryWrappedDek: out.recoveryWrappedDek };
    },
    async recoverFinish(input) {
      await call('/api/auth/recover/finish', { method: 'POST', body: input, auth: false });
    },
  };
}