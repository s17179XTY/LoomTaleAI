/// <reference types="node" />
import { describe, it, expect } from 'vitest';
import { makeTestEnv } from './helpers/env';
import { MIGRATION_SQL } from './helpers/migration';
import { route } from '../src/router';
import { sha256Hex } from '../src/http';
import type { D1Database, D1PreparedStatement } from '../src/types';

const ORIGIN = 'https://air-roleplay.pages.dev';

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`https://api.example.com${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

describe('router', () => {
  it('OPTIONS 預檢回 204 並帶正確 CORS 標頭', async () => {
    const env = makeTestEnv(MIGRATION_SQL);
    const res = await route(
      new Request('https://api.example.com/api/auth/login', {
        method: 'OPTIONS',
        headers: { origin: ORIGIN, 'access-control-request-method': 'POST' },
      }),
      env,
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(res.headers.get('access-control-allow-headers')).toContain('authorization');
  });

  it('不在白名單的來源拿不到 CORS 標頭', async () => {
    const env = makeTestEnv(MIGRATION_SQL);
    const res = await route(
      new Request('https://api.example.com/api/me', { headers: { origin: 'https://evil.example' } }),
      env,
    );
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('预览部署网域（<hash>.air-roleplay.pages.dev）也放行——否则 Safari 只会显示 Load failed', async () => {
    const env = makeTestEnv(MIGRATION_SQL);
    const origin = 'https://7f63554d.air-roleplay.pages.dev';
    const res = await route(new Request('https://api.example.com/api/me', { headers: { origin } }), env);
    expect(res.headers.get('access-control-allow-origin')).toBe(origin);
  });

  it('本机与区网开发来源也放行（手机连 dev server 要用）', async () => {
    const env = makeTestEnv(MIGRATION_SQL);
    for (const origin of ['http://localhost:5173', 'http://127.0.0.1:5173', 'http://192.168.1.126:5173', 'http://10.0.0.5:5173']) {
      const res = await route(new Request('https://api.example.com/api/me', { headers: { origin } }), env);
      expect(res.headers.get('access-control-allow-origin'), origin).toBe(origin);
    }
  });

  it('不会误放行「长得像」的恶意来源', async () => {
    const env = makeTestEnv(MIGRATION_SQL);
    const bad = [
      'https://air-roleplay.pages.dev.evil.com',
      'https://evil-air-roleplay.pages.dev',
      'http://192.168.1.126.evil.com:5173',
      'ftp://192.168.1.126:5173',
    ];
    for (const origin of bad) {
      const res = await route(new Request('https://api.example.com/api/me', { headers: { origin } }), env);
      expect(res.headers.get('access-control-allow-origin'), origin).toBeNull();
    }
  });

  it('處理器炸掉時回 500，而且帶 CORS 標頭（否則瀏覽器只會顯示 Load failed）', async () => {
    const env = makeTestEnv(MIGRATION_SQL);
    const broken = {
      ...env,
      DB: {
        prepare() {
          throw new Error('boom');
        },
      },
    } as unknown as typeof env;
    const worker = (await import('../src/index')).default;
    const res = await worker.fetch(
      new Request('https://api.example.com/api/me', {
        // 要帶 token 才會真的去查資料庫（沒帶的話路由會在碰 DB 前就回 401）
        headers: { origin: 'https://air-roleplay.pages.dev', authorization: 'Bearer whatever' },
      }),
      broken,
    );
    expect(res.status).toBe(500);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://air-roleplay.pages.dev');
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('internal');
  });

  it.each([
    ['D1_ERROR: UNIQUE constraint failed', 500, 'internal'],
    ['KV PUT failed: 503 Service Unavailable', 503, 'backend_unavailable'],
    ['D1_ERROR: Too many API requests by single Worker invocation', 503, 'backend_quota'],
  ])('服务故障和已知资源上限不会混报：%s', async (text, status, code) => {
    const env = makeTestEnv(MIGRATION_SQL);
    env.DB.prepare = () => { throw new Error(text); };
    const worker = (await import('../src/index')).default;
    const res = await worker.fetch(new Request('https://api.example.com/api/me', {
      headers: { origin: ORIGIN, authorization: 'Bearer local-fixture' },
    }), env);
    expect(res.status).toBe(status);
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(await res.json()).toMatchObject({ code });
  });

  it('未帶 token 的 /api/sync/pull 回 401', async () => {
    const env = makeTestEnv(MIGRATION_SQL);
    const res = await route(new Request('https://api.example.com/api/sync/pull?cursor=0'), env);
    expect(res.status).toBe(401);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('unauthorized');
  });

  it('未知路徑回 404，方法不符回 405', async () => {
    const env = makeTestEnv(MIGRATION_SQL);
    expect((await route(new Request('https://api.example.com/api/nope'), env)).status).toBe(404);
    expect((await route(new Request('https://api.example.com/api/auth/login'), env)).status).toBe(405);
  });

  it('管理端邀請碼：錯的 secret 回 401，對的 secret 產生可用的碼（只存雜湊）', async () => {
    const env = makeTestEnv(MIGRATION_SQL);
    const denied = await route(post('/api/admin/invites', { note: 'alice' }, { 'x-admin-secret': 'wrong' }), env);
    expect(denied.status).toBe(401);

    const created = await route(post('/api/admin/invites', { note: 'alice' }, { 'x-admin-secret': 'test-secret' }), env);
    expect(created.status).toBe(200);
    const body = (await created.json()) as { code: string };
    expect(body.code).toMatch(/^INV-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    const invite = await env.DB.prepare('SELECT code_hash, note FROM invites').first<{ code_hash: string; note: string }>();
    expect(invite?.code_hash).toBe(await sha256Hex(body.code));
    expect(invite?.note).toBe('alice');
  });

  it('完整註冊流程走 HTTP 也通（含 me）', async () => {
    const env = makeTestEnv(MIGRATION_SQL);
    const created = await route(post('/api/admin/invites', {}, { 'x-admin-secret': 'test-secret' }), env);
    const { code } = (await created.json()) as { code: string };
    const res = await route(
      post('/api/auth/register', {
        username: 'alice',
        inviteCode: code,
        authKey: 'k',
        kdf: '{}',
        wrappedDek: 'w',
        recoveryAuthKey: 'ra',
        recoveryWrappedDek: 'rw',
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { accessToken: string };
    expect(typeof body.accessToken).toBe('string');

    const me = await route(
      new Request('https://api.example.com/api/me', { headers: { authorization: `Bearer ${body.accessToken}` } }),
      env,
    );
    expect(me.status).toBe(200);
    const meBody = (await me.json()) as { username: string };
    expect(meBody.username).toBe('alice');
  });

  async function registered() {
    const env = makeTestEnv(MIGRATION_SQL);
    const created = await route(post('/api/admin/invites', {}, { 'x-admin-secret': 'test-secret' }), env);
    const { code } = (await created.json()) as { code: string };
    const response = await route(post('/api/auth/register', {
      username: 'alice', inviteCode: code, authKey: 'k', kdf: '{}', wrappedDek: 'w',
      recoveryAuthKey: 'ra', recoveryWrappedDek: 'rw',
    }), env);
    const { accessToken } = (await response.json()) as { accessToken: string };
    return { env, headers: { origin: ORIGIN, authorization: 'Bearer ' + accessToken } };
  }

  it('16 MiB 明文及加密开销可上传；分块上传超上限立即拒绝，无需等到 EOF', async () => {
    const { env, headers } = await registered();
    const target = (id: string) => 'https://api.example.com/api/blob/' + id;
    const maxPlain = 16 * 1024 * 1024;
    const valid = await route(new Request(target('max'), {
      method: 'PUT', headers, body: new Uint8Array(maxPlain + 33),
    }), env);
    expect(valid.status).toBe(200);

    let reads = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads++;
        if (reads <= 9) controller.enqueue(new Uint8Array(2 * 1024 * 1024));
        else controller.close();
      },
    }, { highWaterMark: 0 });
    const limited = await route(new Request(target('excess'), {
      method: 'PUT', headers, body, duplex: 'half',
    } as RequestInit & { duplex: 'half' }), env);
    expect(limited.status).toBe(413);
    expect(limited.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(await limited.json()).toMatchObject({ code: 'blob_too_large' });
    expect(reads).toBe(9); // cap is hit at the ninth chunk; no tenth pull to discover EOF
    expect(await env.DB.prepare('SELECT size FROM blobs WHERE blob_id = ?').bind('excess').first()).toBeNull();
  });

  function withFreeD1Budget(db: D1Database): D1Database {
    // Cloudflare: each binding operation counts once, including a batch of multiple SQL statements.
    let calls = 0;
    function count() {
      if (++calls > 50) throw new Error('D1_ERROR: Too many API requests by single Worker invocation');
    }
    const original = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
    function wrap(stmt: D1PreparedStatement): D1PreparedStatement {
      const wrapped: D1PreparedStatement = {
        bind: (...args) => wrap(stmt.bind(...args)),
        first: <T>(col?: string) => { count(); return stmt.first<T>(col); },
        all: <T>() => { count(); return stmt.all<T>(); },
        run: () => { count(); return stmt.run(); },
      };
      original.set(wrapped, stmt);
      return wrapped;
    }
    return {
      prepare: (query) => wrap(db.prepare(query)),
      batch: (statements) => {
        count();
        return db.batch(statements.map((stmt) => original.get(stmt) ?? stmt));
      },
      exec: (query) => { count(); return db.exec(query); },
    };
  }

  it('保留旧客户端一批 20 笔的协议；新建、替换素材引用和删除都不超免费 D1 调用上限', async () => {
    const { env, headers } = await registered();
    const tokened = (records: unknown[]) => post('/api/sync/push', { records }, headers);
    const records = Array.from({ length: 20 }, (_, i) => ({
      kind: 'assetMeta', id: 'a' + i, rev: 1, baseRev: 0, updatedAt: 1, size: 11,
      ciphertext: 'CIPHER', blobRef: 'old-' + i,
    }));
    const writes = [
      [records, 1],
      [records.map((row, i) => ({ ...row, size: 12, baseRev: 1, blobRef: 'new-' + i })), 2],
      [records.map((row) => ({ ...row, deleted: true })), 0],
    ] as const;
    for (const [rows, rev] of writes) {
      const response = await route(tokened(rows), { ...env, DB: withFreeD1Budget(env.DB) });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        accepted: rows.map(({ kind, id }) => ({ kind, id, rev })),
      });
    }
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM records').first('n')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM changes').first('n')).toBe(60);
  });

  it('push 走 HTTP：帶 token 可以推、token 錯了不行', async () => {
    const env = makeTestEnv(MIGRATION_SQL);
    const created = await route(post('/api/admin/invites', {}, { 'x-admin-secret': 'test-secret' }), env);
    const { code } = (await created.json()) as { code: string };
    const reg = await route(
      post('/api/auth/register', {
        username: 'bob',
        inviteCode: code,
        authKey: 'k',
        kdf: '{}',
        wrappedDek: 'w',
        recoveryAuthKey: 'ra',
        recoveryWrappedDek: 'rw',
      }),
      env,
    );
    const { accessToken } = (await reg.json()) as { accessToken: string };

    const bad = await route(post('/api/sync/push', { records: [] }, { authorization: 'Bearer nope' }), env);
    expect(bad.status).toBe(401);

    const good = await route(
      post(
        '/api/sync/push',
        { records: [{ kind: 'setting', id: 's1', rev: 1, baseRev: 0, updatedAt: 1, size: 6, ciphertext: 'CIPHER' }] },
        { authorization: `Bearer ${accessToken}` },
      ),
      env,
    );
    expect(good.status).toBe(200);
    const body = (await good.json()) as { accepted: unknown[] };
    expect(body.accepted).toHaveLength(1);
  });
});
