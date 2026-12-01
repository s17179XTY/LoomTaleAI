/// <reference types="node" />
import { describe, it, expect, beforeEach } from 'vitest';
import { makeTestEnv } from './helpers/env';
import { testKV } from './helpers/kv';
import { MIGRATION_SQL } from './helpers/migration';
import { handlePutBlob, handleGetBlob, blobKey, MAX_BLOB_BYTES, releaseBlobsForRecord } from '../src/blob';
import type { Env } from '../src/types';

const USER = 'u_1';

const bytes = (n: number, seed = 3) => Uint8Array.from({ length: n }, (_, i) => (i * seed) % 256);

async function seedUser(env: Env, quota = 1073741824) {
  await env.DB.prepare(
    'INSERT INTO users (id, username, kdf, auth_hash, auth_salt, wrapped_dek, recovery_wrapped_dek, recovery_hash, recovery_salt, quota_bytes, used_bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,0,?)',
  )
    .bind(USER, 'alice', '{}', 'h', 's', 'w', 'rw', 'rh', 'rs', quota, 1)
    .run();
}

describe('blob 端點（KV）', () => {
  let env: Env;
  beforeEach(async () => {
    env = makeTestEnv(MIGRATION_SQL);
    await seedUser(env);
  });

  it('KV key 一定帶 userId 前綴（不做跨帳號去重）', () => {
    expect(blobKey('u_1', 'abc')).toBe('u_1/abc');
    expect(blobKey('u_2', 'abc')).toBe('u_2/abc');
  });

  it('上傳後可以原樣取回，並記進 blobs 表與配額', async () => {
    const body = bytes(1024);
    const put = await handlePutBlob(env, USER, 'blob_a', body.buffer, 1000);
    expect(put.status).toBe(200);

    const got = await handleGetBlob(env, USER, 'blob_a');
    expect(got.status).toBe(200);
    expect(new Uint8Array(got.bytes!).length).toBe(1024);
    expect(Array.from(new Uint8Array(got.bytes!).slice(0, 4))).toEqual([0, 3, 6, 9]);

    const row = await env.DB.prepare('SELECT blob_id, user_id, size, ref_count FROM blobs WHERE blob_id = ?')
      .bind('blob_a')
      .first<{ blob_id: string; user_id: string; size: number; ref_count: number }>();
    expect(row?.user_id).toBe(USER);
    expect(row?.size).toBe(1024);
    expect(row?.ref_count).toBe(1);

    const user = await env.DB.prepare('SELECT used_bytes FROM users WHERE id = ?').bind(USER).first<{ used_bytes: number }>();
    expect(user?.used_bytes).toBe(1024);
  });

  it('別的帳號取不到（key 前綴隔離）', async () => {
    await handlePutBlob(env, USER, 'blob_a', bytes(64).buffer, 1000);
    await env.DB.prepare(
      'INSERT INTO users (id, username, kdf, auth_hash, auth_salt, wrapped_dek, recovery_wrapped_dek, recovery_hash, recovery_salt, quota_bytes, used_bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,0,?)',
    )
      .bind('u_2', 'bob', '{}', 'h', 's', 'w', 'rw', 'rh', 'rs', 1073741824, 1)
      .run();
    expect((await handleGetBlob(env, 'u_2', 'blob_a')).status).toBe(404);
  });

  it('重複上傳同一個 blob 不會重複扣配額、ref_count 不變', async () => {
    await handlePutBlob(env, USER, 'blob_a', bytes(100).buffer, 1000);
    await handlePutBlob(env, USER, 'blob_a', bytes(100).buffer, 1001);
    const user = await env.DB.prepare('SELECT used_bytes FROM users WHERE id = ?').bind(USER).first<{ used_bytes: number }>();
    expect(user?.used_bytes).toBe(100);
    const row = await env.DB.prepare('SELECT ref_count FROM blobs WHERE blob_id = ?').bind('blob_a').first<{ ref_count: number }>();
    expect(row?.ref_count).toBe(1);
  });

  it('replace=1：同一個 blob 允許覆寫密文（修復舊版「金鑰對不上密文」；配額只按差額調整）', async () => {
    const first = await handlePutBlob(env, USER, 'blob_r', bytes(100, 1).buffer, 1000);
    expect(first.status).toBe(200);
    expect((await handleGetBlob(env, USER, 'blob_r')).bytes).toBeTruthy();
    const before = new Uint8Array((await handleGetBlob(env, USER, 'blob_r')).bytes!);

    const replaced = await handlePutBlob(env, USER, 'blob_r', bytes(100, 9).buffer, 1001, true);
    expect(replaced.status).toBe(200);
    expect(replaced.body.replaced).toBe(true);
    const after = new Uint8Array((await handleGetBlob(env, USER, 'blob_r')).bytes!);
    expect(Array.from(after)).not.toEqual(Array.from(before));
    // 大小不變 → 配額不變
    const user = await env.DB.prepare('SELECT used_bytes FROM users WHERE id = ?').bind(USER).first<{ used_bytes: number }>();
    expect(user?.used_bytes).toBe(100);
    const row = await env.DB.prepare('SELECT ref_count, size FROM blobs WHERE blob_id = ?').bind('blob_r').first<{ ref_count: number; size: number }>();
    expect(row?.ref_count).toBe(1);
    expect(row?.size).toBe(100);
  });

  it('较小的 blob 覆写失败时不提前退还额度', async () => {
    await handlePutBlob(env, USER, 'blob_failed', bytes(100).buffer, 1000);
    env.BLOBS.put = async () => { throw new Error('KV 写入失败'); };
    await expect(handlePutBlob(env, USER, 'blob_failed', bytes(50).buffer, 1001, true)).rejects.toThrow('KV 写入失败');
    const user = await env.DB.prepare('SELECT used_bytes FROM users WHERE id = ?').bind(USER).first<{ used_bytes: number }>();
    expect(user?.used_bytes).toBe(100);
  });

  it('覆写缩小时配额更新失败会回滚数据库大小，重试可正确退还额度', async () => {
    await handlePutBlob(env, USER, 'blob_retry', bytes(100).buffer, 1000);
    const original = env.DB;
    env.DB = { ...original, prepare(query) {
      const stmt = original.prepare(query);
      if (!query.startsWith('UPDATE users SET used_bytes = MAX(0, used_bytes -')) return stmt;
      return { ...stmt, bind(...values: unknown[]) {
        const bound = stmt.bind(...values);
        return { ...bound, run: async () => { throw new Error('模拟额度写入失败'); } };
      } };
    } };
    await expect(handlePutBlob(env, USER, 'blob_retry', bytes(50).buffer, 1001, true)).rejects.toThrow('模拟额度写入失败');
    expect((await original.prepare('SELECT size FROM blobs WHERE blob_id = ?').bind('blob_retry').first<{ size: number }>())?.size).toBe(100);
    env.DB = original;
    await handlePutBlob(env, USER, 'blob_retry', bytes(50).buffer, 1002, true);
    expect((await env.DB.prepare('SELECT used_bytes FROM users WHERE id = ?').bind(USER).first<{ used_bytes: number }>())?.used_bytes).toBe(50);
  });

  it('两次并发缩小同一 blob 时不能重复退款', async () => {
    await handlePutBlob(env, USER, 'blob_race_shrink', bytes(100).buffer, 1000);
    const originalPut = env.BLOBS.put.bind(env.BLOBS);
    let count = 0;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    env.BLOBS.put = async (...args) => { count += 1; if (count === 2) release(); await ready; return originalPut(...args); };
    const originalBatch = env.DB.batch.bind(env.DB);
    let previous: Promise<unknown> = Promise.resolve();
    env.DB.batch = async (statements) => {
      const next = previous.then(() => originalBatch(statements));
      previous = next.catch(() => undefined);
      return next;
    };
    await Promise.all([
      handlePutBlob(env, USER, 'blob_race_shrink', bytes(50).buffer, 1001, true),
      handlePutBlob(env, USER, 'blob_race_shrink', bytes(50).buffer, 1002, true),
    ]);
    expect((await env.DB.prepare('SELECT used_bytes FROM users WHERE id = ?').bind(USER).first<{ used_bytes: number }>())?.used_bytes).toBe(50);
  });

  it('不帶 replace 時維持舊的 dedupe 行為（不覆寫、不重複扣配額）', async () => {
    await handlePutBlob(env, USER, 'blob_d', bytes(100, 1).buffer, 1000);
    const before = new Uint8Array((await handleGetBlob(env, USER, 'blob_d')).bytes!);
    const second = await handlePutBlob(env, USER, 'blob_d', bytes(100, 9).buffer, 1001);
    expect(second.body.deduped).toBe(true);
    const after = new Uint8Array((await handleGetBlob(env, USER, 'blob_d')).bytes!);
    expect(Array.from(after)).toEqual(Array.from(before));
  });

  it('超过 16 MiB 加密素材上限被拒（413）', async () => {
    const res = await handlePutBlob(env, USER, 'blob_big', new ArrayBuffer(MAX_BLOB_BYTES + 1), 1000);
    expect(res.status).toBe(413);
    expect(res.body.code).toBe('blob_too_large');
  });

  it('空 blob 被拒（400）', async () => {
    const res = await handlePutBlob(env, USER, 'blob_empty', new ArrayBuffer(0), 1000);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('blob_empty');
  });

  it('配額不足被拒（413），且不會留下半套資料', async () => {
    const small = makeTestEnv(MIGRATION_SQL);
    await seedUser(small, 100);
    const res = await handlePutBlob(small, USER, 'blob_big', bytes(200).buffer, 1000);
    expect(res.status).toBe(413);
    expect(res.body.code).toBe('quota_exceeded');
    expect(await small.DB.prepare('SELECT blob_id FROM blobs').first()).toBeNull();
    expect((await handleGetBlob(small, USER, 'blob_big')).status).toBe(404);
  });

  it('取不到時回 404（不是 500）——最終一致性要靠客戶端重試', async () => {
    const res = await handleGetBlob(env, USER, 'nope');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('blob_missing');
  });

  it('KV 還沒傳播（暫時讀不到）時也是 404，等一下就取得到', async () => {
    await handlePutBlob(env, USER, 'blob_c', bytes(50).buffer, 1000);
    testKV(env).setVisible(blobKey(USER, 'blob_c'), false);
    expect((await handleGetBlob(env, USER, 'blob_c')).status).toBe(404);
    testKV(env).setVisible(blobKey(USER, 'blob_c'), true);
    expect((await handleGetBlob(env, USER, 'blob_c')).status).toBe(200);
  });

  it('併發上傳同一個 blob：只插一列、只扣一次配額、兩邊都成功', async () => {
    const body = bytes(512);
    const [a, b] = await Promise.all([
      handlePutBlob(env, USER, 'blob_race', body.buffer.slice(0), 1000),
      handlePutBlob(env, USER, 'blob_race', body.buffer.slice(0), 1001),
    ]);

    expect([a.status, b.status]).toEqual([200, 200]);
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM blobs').first<{ n: number }>();
    expect(count?.n).toBe(1);
    const user = await env.DB.prepare('SELECT used_bytes FROM users WHERE id = ?').bind(USER).first<{ used_bytes: number }>();
    expect(user?.used_bytes).toBe(512);
    expect((await handleGetBlob(env, USER, 'blob_race')).status).toBe(200);
  });

  it('三個併發上傳同一 blob 也安全（配額只算一次）', async () => {
    const body = bytes(300);
    const results = await Promise.all([
      handlePutBlob(env, USER, 'blob_race3', body.buffer.slice(0), 2000),
      handlePutBlob(env, USER, 'blob_race3', body.buffer.slice(0), 2001),
      handlePutBlob(env, USER, 'blob_race3', body.buffer.slice(0), 2002),
    ]);
    expect(results.every((r) => r.status === 200)).toBe(true);
    const user = await env.DB.prepare('SELECT used_bytes FROM users WHERE id = ?').bind(USER).first<{ used_bytes: number }>();
    expect(user?.used_bytes).toBe(300);
  });

  it('不同使用者上傳同一個內容（同一個 blobId）互不影響——這正是先前註冊 500 的原因', async () => {
    await env.DB.prepare(
      'INSERT INTO users (id, username, kdf, auth_hash, auth_salt, wrapped_dek, recovery_wrapped_dek, recovery_hash, recovery_salt, quota_bytes, used_bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,0,?)',
    )
      .bind('u_2', 'bob', '{}', 'h', 's', 'w', 'rw', 'rh', 'rs', 1073741824, 1)
      .run();

    const body = bytes(500);
    // A 先上傳（內容定址的 blobId 對所有人相同，例如每個人開局都會上傳的內建卡片頁）
    expect((await handlePutBlob(env, USER, 'shared_blob', body.buffer.slice(0), 1000)).status).toBe(200);
    // B 上傳同一份內容：以前會撞主鍵 → 500；現在每個使用者各有自己一列
    const second = await handlePutBlob(env, 'u_2', 'shared_blob', body.buffer.slice(0), 1001);
    expect(second.status).toBe(200);
    expect(second.body.deduped).toBeUndefined();

    const rows = await env.DB.prepare('SELECT user_id FROM blobs WHERE blob_id = ? ORDER BY user_id')
      .bind('shared_blob')
      .all<{ user_id: string }>();
    expect(rows.results.map((r) => r.user_id)).toEqual([USER, 'u_2']);

    // 兩人各自被計費一次，且各自的 KV key 都取得到內容
    for (const uid of [USER, 'u_2']) {
      const user = await env.DB.prepare('SELECT used_bytes FROM users WHERE id = ?').bind(uid).first<{ used_bytes: number }>();
      expect(user?.used_bytes).toBe(500);
      expect((await handleGetBlob(env, uid, 'shared_blob')).status).toBe(200);
    }
  });

  it('零引用素材暂时保留并计入配额，避免并发引用时丢失', async () => {
    await handlePutBlob(env, USER, 'blob_a', bytes(100).buffer, 1000);
    expect(testKV(env).keys()).toContain(blobKey(USER, 'blob_a'));

    await releaseBlobsForRecord(env, USER, 'blob_a', 100);

    expect((await handleGetBlob(env, USER, 'blob_a')).status).toBe(200);
    expect(testKV(env).keys()).toContain(blobKey(USER, 'blob_a'));
    const user = await env.DB.prepare('SELECT used_bytes FROM users WHERE id = ?').bind(USER).first<{ used_bytes: number }>();
    expect(user?.used_bytes).toBe(100);
    expect((await env.DB.prepare('SELECT ref_count FROM blobs').first<{ ref_count: number }>())?.ref_count).toBe(0);
  });

  it('回收不存在的 blob 不會炸', async () => {
    await releaseBlobsForRecord(env, USER, 'never_existed', 10);
    await releaseBlobsForRecord(env, USER, null, 10);
    const user = await env.DB.prepare('SELECT used_bytes FROM users WHERE id = ?').bind(USER).first<{ used_bytes: number }>();
    expect(user?.used_bytes).toBe(0);
  });
});
