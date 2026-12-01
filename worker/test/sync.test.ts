/// <reference types="node" />
import { describe, it, expect, beforeEach } from 'vitest';
import { makeTestEnv } from './helpers/env';
import { MIGRATION_SQL } from './helpers/migration';
import { handlePull, handlePush, MAX_PUSH_BATCH, MAX_ROW_BYTES } from '../src/sync';
import { handleGetBlob, handlePutBlob } from '../src/blob';
import type { D1Database, D1PreparedStatement, Env } from '../src/types';

const USER = 'u_1';

const rec = (over: Record<string, unknown> = {}) => ({
  kind: 'chat', id: 'chat_1', rev: 1, baseRev: 0, updatedAt: 1000,
  size: 10, ciphertext: 'CT-1', ...over,
});

async function seedUser(env: Env, id = USER, username = 'alice', quota = 1000) {
  await env.DB.prepare(
    'INSERT INTO users (id, username, kdf, auth_hash, auth_salt, wrapped_dek, recovery_wrapped_dek, recovery_hash, recovery_salt, quota_bytes, used_bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,0,?)',
  )
    .bind(id, username, '{}', 'h', 's', 'w', 'rw', 'rh', 'rs', quota, 1)
    .run();
}

/**
 * 包一層 D1，模擬 Cloudflare 的硬限制：單一 prepared statement 最多 100 個綁定參數。
 * node:sqlite 的變數上限是 32766，真 SQL 替身自己不會抱怨，所以只有這層守門員抓得到
 * 「chunk 尺寸算錯 → 參數爆表」的 bug。順便記錄實際送出的最大參數數。
 */
function withD1ParamLimit(db: D1Database, max = 100) {
  let maxBound = 0;
  let prepared = 0;
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => ({
    bind(...values: unknown[]) {
      maxBound = Math.max(maxBound, values.length);
      if (values.length > max) {
        throw new Error(`D1_ERROR: too many SQL variables: ${values.length} > ${max}`);
      }
      return wrap(stmt.bind(...values));
    },
    first: <T = unknown>(colName?: string) => stmt.first<T>(colName),
    all: <T = unknown>() => stmt.all<T>(),
    run: () => stmt.run(),
  });
  const guarded: D1Database = {
    prepare(query: string) {
      prepared++;
      return wrap(db.prepare(query));
    },
    batch: (statements: D1PreparedStatement[]) => db.batch(statements),
    exec: (query: string) => db.exec(query),
  };
  return { db: guarded, stats: () => ({ maxBound, prepared }) };
}

describe('sync push/pull', () => {
  let env: Env;
  beforeEach(async () => {
    env = makeTestEnv(MIGRATION_SQL);
    await seedUser(env);
  });

  it('新記錄直接入庫，並在 changes 追加一筆', async () => {
    const res = await handlePush(env, USER, { records: [rec()] });
    expect(res.status).toBe(200);
    expect(res.body.accepted).toEqual([{ kind: 'chat', id: 'chat_1', rev: 1 }]);
    const change = await env.DB.prepare('SELECT seq, deleted FROM changes WHERE user_id = ?')
      .bind(USER)
      .first<{ seq: number; deleted: number }>();
    expect(change?.seq).toBe(1);
    expect(change?.deleted).toBe(0);
  });

  it('baseRev 相符 → 快進到 baseRev+1', async () => {
    await handlePush(env, USER, { records: [rec()] });
    const res = await handlePush(env, USER, { records: [rec({ rev: 1, baseRev: 1, ciphertext: 'CT-2' })] });
    expect(res.body.accepted).toEqual([{ kind: 'chat', id: 'chat_1', rev: 2 }]);
    expect(res.body.conflicts).toEqual([]);
  });

  it('baseRev 落後 → LWW 接受但回報衝突，並帶回被覆蓋的密文（≤64 KiB）', async () => {
    await handlePush(env, USER, { records: [rec()] });
    await handlePush(env, USER, { records: [rec({ rev: 1, baseRev: 1, ciphertext: 'CT-2' })] });
    const res = await handlePush(env, USER, { records: [rec({ rev: 1, baseRev: 1, ciphertext: 'CT-3' })] });
    expect(res.body.accepted).toEqual([{ kind: 'chat', id: 'chat_1', rev: 3 }]);
    expect(res.body.conflicts).toEqual([{ kind: 'chat', id: 'chat_1', serverRev: 2, serverCiphertext: 'CT-2', serverBlobRef: null }]);
  });

  it('大于 64 KiB 的冲突也返回被覆盖的完整密文，供设备保留副本', async () => {
    const large = makeTestEnv(MIGRATION_SQL);
    await seedUser(large, USER, 'large-user', 300000);
    const ciphertext = 'x'.repeat(70000);
    await handlePush(large, USER, { records: [rec({ size: ciphertext.length, ciphertext })] });
    const result = await handlePush(large, USER, { records: [rec({ baseRev: 0, size: 10, ciphertext: 'NEW' })] });
    const retained = (result.body.conflicts as Array<{ serverCiphertext?: string }>)[0].serverCiphertext;
    expect(retained?.length).toBe(ciphertext.length);
    expect(retained?.slice(0, 8)).toBe('xxxxxxxx');
  });

  it('墓碑：刪除會移除記錄並追加 deleted=1 的變更', async () => {
    await handlePush(env, USER, { records: [rec()] });
    await handlePush(env, USER, { records: [{ kind: 'chat', id: 'chat_1', rev: 0, baseRev: 0, updatedAt: 2000, deleted: true }] });
    const row = await env.DB.prepare('SELECT rev FROM records WHERE user_id = ? AND kind = ? AND id = ?')
      .bind(USER, 'chat', 'chat_1')
      .first();
    expect(row).toBeNull();
    const last = await env.DB.prepare('SELECT deleted FROM changes WHERE user_id = ? ORDER BY seq DESC LIMIT 1')
      .bind(USER)
      .first<{ deleted: number }>();
    expect(last?.deleted).toBe(1);
  });

  it('pull 依 seq 游標增量回傳，刪除項不帶密文', async () => {
    await handlePush(env, USER, { records: [rec()] });
    await handlePush(env, USER, { records: [rec({ id: 'chat_2', ciphertext: 'CT-2' })] });
    const first = await handlePull(env, USER, 0);
    expect(first.body.records as unknown[]).toHaveLength(2);
    expect(first.body.cursor).toBe(2);

    await handlePush(env, USER, { records: [{ kind: 'chat', id: 'chat_1', rev: 0, baseRev: 0, updatedAt: 3000, deleted: true }] });
    const inc = await handlePull(env, USER, 2);
    const rows = inc.body.records as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0].deleted).toBe(true);
    expect(rows[0].ciphertext).toBeUndefined();
  });

  it('pull 支援 hasMore 與 limit', async () => {
    for (let i = 0; i < 5; i++) await handlePush(env, USER, { records: [rec({ id: `chat_${i}` })] });
    const page = await handlePull(env, USER, 0, 2);
    expect(page.body.records as unknown[]).toHaveLength(2);
    expect(page.body.hasMore).toBe(true);
    expect(page.body.cursor).toBe(2);
  });

  it('一次 pull 超過 50 筆 live changes 時，每條語句的綁定參數都 ≤ 100（真 D1 硬上限）', async () => {
    // 60 筆：>50，舊寫法 PAIR_CHUNK=50 的第一批就是 1 個 userId + 50*2 = 101 個參數，
    // 真實 D1 會直接報錯，worker 外層 catch 回 500，客戶端第一次同步永遠失敗。
    const total = 60;
    for (let i = 0; i < total; i += MAX_PUSH_BATCH) {
      const batch = Array.from(
        { length: Math.min(MAX_PUSH_BATCH, total - i) },
        (_, j) => rec({ id: `chat_${i + j}` }),
      );
      expect((await handlePush(env, USER, { records: batch })).status).toBe(200);
    }

    const guard = withD1ParamLimit(env.DB);
    const res = await handlePull({ ...env, DB: guard.db }, USER, 0);

    expect(res.status).toBe(200);
    const rows = res.body.records as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(total);
    expect(rows.every((r) => r.deleted === false)).toBe(true);
    expect(new Set(rows.map((r) => r.id)).size).toBe(total);
    expect(guard.stats().maxBound).toBeLessThanOrEqual(100);
  });

  it('守門員本身有效：101 個綁定參數會立刻丟錯（否則上一條會假綠）', () => {
    const guard = withD1ParamLimit(env.DB);
    expect(() =>
      guard.db.prepare('SELECT 1').bind(...Array.from({ length: 101 }, () => 1)),
    ).toThrow(/too many SQL variables/);
  });

  it('別的帳號的資料不會出現在我的 pull 裡', async () => {
    await seedUser(env, 'u_2', 'bob');
    await handlePush(env, 'u_2', { records: [rec({ id: 'bob_chat' })] });
    const mine = await handlePull(env, USER, 0);
    expect(mine.body.records).toEqual([]);
  });

  it('超過單筆 256 KiB 被拒（413）', async () => {
    const res = await handlePush(env, USER, { records: [rec({ size: MAX_ROW_BYTES + 1 })] });
    expect(res.status).toBe(413);
    expect(res.body.code).toBe('row_too_large');
  });

  it('实际密文超限但声明较小时也拒绝', async () => {
    const res = await handlePush(env, USER, { records: [rec({ size: 1, ciphertext: 'x'.repeat(MAX_ROW_BYTES + 1) })] });
    expect(res.status).toBe(413);
    expect(res.body.code).toBe('row_too_large');
  });

  it('超過每批 20 筆被拒（400）', async () => {
    const many = Array.from({ length: MAX_PUSH_BATCH + 1 }, (_, i) => rec({ id: `chat_${i}` }));
    const res = await handlePush(env, USER, { records: many });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('batch_too_large');
  });

  it('配額用盡回 413 且帶用量', async () => {
    const res = await handlePush(env, USER, { records: [rec({ size: 5000 })] });
    expect(res.status).toBe(413);
    expect(res.body.code).toBe('quota_exceeded');
    expect((res.body.quota as { limit: number }).limit).toBe(1000);
  });

  it('记录缩小和删除后退还对应云端额度', async () => {
    await handlePush(env, USER, { records: [rec({ size: 100 })] });
    await handlePush(env, USER, { records: [rec({ size: 40, baseRev: 1 })] });
    let user = await env.DB.prepare('SELECT used_bytes FROM users WHERE id = ?').bind(USER).first<{ used_bytes: number }>();
    expect(user?.used_bytes).toBe(40);
    await handlePush(env, USER, { records: [{ kind: 'chat', id: 'chat_1', deleted: true }] });
    user = await env.DB.prepare('SELECT used_bytes FROM users WHERE id = ?').bind(USER).first<{ used_bytes: number }>();
    expect(user?.used_bytes).toBe(0);
  });

  it('两设备同时删除同一记录时，只退还一次额度', async () => {
    await handlePush(env, USER, { records: [rec({ id: 'a', size: 100 }), rec({ id: 'b', size: 100 })] });
    const runBatch = env.DB.batch.bind(env.DB);
    let arrived = 0;
    let unblock!: () => void;
    const bothReady = new Promise<void>((resolve) => { unblock = resolve; });
    let previous: Promise<unknown> = Promise.resolve();
    env.DB.batch = async (statements) => {
      arrived += 1;
      if (arrived === 2) unblock();
      await bothReady;
      const next = previous.then(() => runBatch(statements));
      previous = next.catch(() => undefined);
      return next;
    };
    const deletion = { records: [{ kind: 'chat', id: 'a', deleted: true }] };
    await Promise.all([handlePush(env, USER, deletion), handlePush(env, USER, deletion)]);
    const user = await env.DB.prepare('SELECT used_bytes FROM users WHERE id = ?').bind(USER).first<{ used_bytes: number }>();
    expect(user?.used_bytes).toBe(100);
    expect(await env.DB.prepare("SELECT id FROM records WHERE id = 'b'").first()).toBeTruthy();
  });

  it('两个记录共用同一 blob，删除一个不能让另一个素材消失', async () => {
    await handlePutBlob(env, USER, 'shared', new Uint8Array([1, 2, 3]).buffer);
    await handlePush(env, USER, { records: [rec({ kind: 'assetMeta', id: 'a1', blobRef: 'shared', size: 5 }),
      rec({ kind: 'assetMeta', id: 'a2', blobRef: 'shared', size: 5 })] });
    await handlePush(env, USER, { records: [{ kind: 'assetMeta', id: 'a1', deleted: true }] });
    expect((await handleGetBlob(env, USER, 'shared')).status).toBe(200);
    expect((await env.DB.prepare('SELECT blob_ref FROM records WHERE user_id = ? AND id = ?').bind(USER, 'a2').first<{ blob_ref: string }>())?.blob_ref).toBe('shared');
  });

  it('旧引用删除后另一设备新增引用时，云端素材仍可读取', async () => {
    await handlePutBlob(env, USER, 'racing', new Uint8Array([1, 2, 3]).buffer);
    await handlePush(env, USER, { records: [rec({ kind: 'assetMeta', id: 'a1', blobRef: 'racing', size: 5 })] });
    env.BLOBS.delete = async () => { throw new Error('并发时不能删除 KV 素材'); };
    await handlePush(env, USER, { records: [{ kind: 'assetMeta', id: 'a1', deleted: true }] });
    await handlePush(env, USER, { records: [rec({ kind: 'assetMeta', id: 'a2', blobRef: 'racing', size: 5 })] });
    expect((await handleGetBlob(env, USER, 'racing')).status).toBe(200);
  });

  it('替换记录因配额不足被拒时，旧记录引用的 blob 必须仍可读取', async () => {
    await handlePutBlob(env, USER, 'old', new Uint8Array([1, 2, 3]).buffer);
    await handlePush(env, USER, { records: [rec({ kind: 'assetMeta', id: 'a1', blobRef: 'old', size: 5 })] });
    const rejected = await handlePush(env, USER, { records: [rec({ kind: 'assetMeta', id: 'a1', blobRef: 'new', size: 1001, baseRev: 1 })] });
    expect(rejected.status).toBe(413);
    expect((await handleGetBlob(env, USER, 'old')).status).toBe(200);
  });

  it('blobRef 會記進 records', async () => {
    await handlePush(env, USER, { records: [rec({ kind: 'assetMeta', id: 'a1', blobRef: 'blob_x', size: 5 })] });
    const row = await env.DB.prepare('SELECT blob_ref FROM records WHERE id = ?').bind('a1').first<{ blob_ref: string }>();
    expect(row?.blob_ref).toBe('blob_x');
  });

  it('删除记录时退还记录额度，零引用 blob 暂时保留', async () => {
    await handlePush(env, USER, { records: [rec({ kind: 'assetMeta', id: 'a1', blobRef: 'blob_x', size: 5 })] });
    await env.DB.prepare("INSERT INTO blobs (blob_id, user_id, size, created_at, ref_count) VALUES ('blob_x', ?, 1024, 1, 1)")
      .bind(USER)
      .run();
    await env.DB.prepare('UPDATE users SET used_bytes = 1029 WHERE id = ?').bind(USER).run();
    await env.BLOBS.put(`${USER}/blob_x`, new Uint8Array([1, 2, 3]));

    await handlePush(env, USER, {
      records: [{ kind: 'assetMeta', id: 'a1', rev: 0, baseRev: 0, updatedAt: 2000, deleted: true }],
    });

    expect((await env.DB.prepare("SELECT ref_count FROM blobs WHERE blob_id = 'blob_x'").first<{ ref_count: number }>())?.ref_count).toBe(0);
    const user = await env.DB.prepare('SELECT used_bytes FROM users WHERE id = ?').bind(USER).first<{ used_bytes: number }>();
    expect(user?.used_bytes).toBe(1024);
    expect(await env.BLOBS.get(`${USER}/blob_x`, 'arrayBuffer')).not.toBeNull();
  });

  it('改写记录替换 blobRef 时旧素材先保留，新素材正常引用', async () => {
    await handlePush(env, USER, { records: [rec({ kind: 'assetMeta', id: 'a1', blobRef: 'blob_old', size: 5 })] });
    for (const id of ['blob_old', 'blob_new']) {
      await env.DB.prepare('INSERT INTO blobs (blob_id, user_id, size, created_at, ref_count) VALUES (?,?,?,?,1)')
        .bind(id, USER, 100, 1)
        .run();
      await env.BLOBS.put(`${USER}/${id}`, new Uint8Array([7]));
    }

    await handlePush(env, USER, {
      records: [rec({ kind: 'assetMeta', id: 'a1', baseRev: 1, rev: 2, blobRef: 'blob_new', size: 7 })],
    });

    expect((await env.DB.prepare("SELECT ref_count FROM blobs WHERE blob_id = 'blob_old'").first<{ ref_count: number }>())?.ref_count).toBe(0);
    const kept = await env.DB.prepare("SELECT ref_count FROM blobs WHERE blob_id = 'blob_new'").first<{ ref_count: number }>();
    expect(kept?.ref_count).toBe(1);
  });

  it('blobRef 沒變時不會誤刪 blob', async () => {
    await handlePush(env, USER, { records: [rec({ kind: 'assetMeta', id: 'a1', blobRef: 'blob_x', size: 5 })] });
    await env.DB.prepare("INSERT INTO blobs (blob_id, user_id, size, created_at, ref_count) VALUES ('blob_x', ?, 100, 1, 1)")
      .bind(USER)
      .run();

    await handlePush(env, USER, { records: [rec({ kind: 'assetMeta', id: 'a1', baseRev: 1, rev: 2, blobRef: 'blob_x', size: 5 })] });

    const kept = await env.DB.prepare("SELECT ref_count FROM blobs WHERE blob_id = 'blob_x'").first<{ ref_count: number }>();
    expect(kept?.ref_count).toBe(1);
  });
});
