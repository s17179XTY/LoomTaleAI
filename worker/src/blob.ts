import { fail, ok, type ApiReply } from './http';
import { consumeQuota } from './auth';
import type { Env } from './types';
import { MAX_SYNC_BLOB_BYTES } from '../../src/core/sync/limits';

/** KV 单值上限 25 MiB；留出服务端内存余量，不把上限直接放到 KV 极限。 */
export const MAX_BLOB_BYTES = MAX_SYNC_BLOB_BYTES;

export function blobTooLarge(): ApiReply {
  return fail(413, 'blob_too_large', '单个素材超过同步上限（16 MiB 加密前上限）。');
}

/** key 一律帶 userId 前綴：不做跨帳號去重，否則「兩人有同一個檔案」會從 key 洩漏 */
export function blobKey(userId: string, blobId: string): string {
  return `${userId}/${blobId}`;
}

/** 退還配額（寫 KV 失敗、或併發時發現別人已經插入了同一筆） */
async function refundQuota(env: Env, userId: string, size: number): Promise<void> {
  await env.DB.prepare('UPDATE users SET used_bytes = MAX(0, used_bytes - ?) WHERE id = ?').bind(size, userId).run();
}

export async function handlePutBlob(
  env: Env,
  userId: string,
  blobId: string,
  bytes: ArrayBuffer,
  now = Date.now(),
  /**
   * replace=1：客戶端要求覆寫這顆 blob 的密文。
   * 為什麼需要：blobId 是內容定址，舊版客戶端每次重傳都換一把隨機金鑰，撞上 dedupe
   * 就變成「KV 是舊密文、信封是新鑰匙」，之後誰都解不開。v2 客戶端用決定性金鑰重推時，
   * 把 KV 覆寫成最新密文就能自癒（金鑰是推導出來的，別台也解得開）。
   */
  replace = false,
): Promise<ApiReply> {
  const size = bytes.byteLength;
  if (size > MAX_BLOB_BYTES) return blobTooLarge();
  if (size === 0) return fail(400, 'blob_empty', '空檔案不需要上傳');
  if (!blobId) return fail(400, 'bad_blob_id', '缺少 blob id');

  const existing = await env.DB.prepare('SELECT size FROM blobs WHERE blob_id = ? AND user_id = ?')
    .bind(blobId, userId)
    .first<{ size: number }>();
  // 內容定址：同一個 id 就是同一份內容，重傳不重複扣配額（也讓重試變成冪等）
  if (existing && !replace) return ok({ blobId, size: existing.size, deduped: true });
  if (existing && replace) {
    // 覆寫密文（修復舊版遺留的「金鑰對不上密文」）。配額只按大小差額調整。
    const delta = size - existing.size;
    if (delta > 0) {
      const quota = await consumeQuota(env, userId, delta);
      if (!quota.allowed) {
        return fail(413, 'quota_exceeded', '雲端空間已滿', { quota: { used: quota.used, limit: quota.limit } });
      }
    }
    try {
      await env.BLOBS.put(blobKey(userId, blobId), bytes, { metadata: { size } });
    } catch (err) {
      // 先扣了差額、KV 卻寫失敗：把差額退回去，否則重試會把 used_bytes 越扣越高
      if (delta > 0) await refundQuota(env, userId, delta);
      throw err;
    }
    const statements = [env.DB.prepare('UPDATE blobs SET size = ? WHERE blob_id = ? AND user_id = ? AND size = ?')
      .bind(size, blobId, userId, existing.size)];
    if (delta < 0) {
      statements.push(env.DB.prepare('UPDATE users SET used_bytes = MAX(0, used_bytes - ?) WHERE id = ? AND changes() > 0')
        .bind(-delta, userId));
    }
    let changed = false;
    try {
      const results = await env.DB.batch(statements);
      changed = Number(results[0]?.meta?.changes ?? 0) > 0;
    } catch (err) {
      if (delta > 0) await refundQuota(env, userId, delta);
      throw err;
    }
    if (!changed) {
      if (delta > 0) await refundQuota(env, userId, delta);
      const current = await env.DB.prepare('SELECT size FROM blobs WHERE blob_id = ? AND user_id = ?')
        .bind(blobId, userId).first<{ size: number }>();
      if (current?.size !== size) return fail(409, 'blob_changed', '素材正在同步，请稍后重试');
    }
    return ok({ blobId, size, replaced: true });
  }

  const quota = await consumeQuota(env, userId, size);
  if (!quota.allowed) {
    return fail(413, 'quota_exceeded', '雲端空間已滿', { quota: { used: quota.used, limit: quota.limit } });
  }

  // 先把 KV 寫好再登記資料列：反過來的話，中途失敗會留下一筆有記錄但沒內容的 blob
  try {
    await env.BLOBS.put(blobKey(userId, blobId), bytes, { metadata: { size } });
  } catch (err) {
    await refundQuota(env, userId, size);
    throw err;
  }

  /*
   * 併發安全：兩個請求同時上傳同一個 blob（內容定址，很常見——例如兩次同步重疊）
   * 會一起通過上面的「不存在」檢查。用 INSERT OR IGNORE 讓只有一個真的插入，
   * 另一個把剛扣掉的配額退回去並回報 deduped。
   * 先前這裡用普通 INSERT，第二個請求會撞 UNIQUE 約束 → 500 →（回應沒有 CORS 標頭）
   * 瀏覽器只看到 “Load failed”，完全查不出原因。
   */
  const inserted = await env.DB.prepare(
    'INSERT OR IGNORE INTO blobs (blob_id, user_id, size, created_at, ref_count) VALUES (?,?,?,?,1)',
  )
    .bind(blobId, userId, size, now)
    .run();

  if (Number(inserted.meta?.changes ?? 0) === 0) {
    await refundQuota(env, userId, size);
    const row = await env.DB.prepare('SELECT size FROM blobs WHERE blob_id = ? AND user_id = ?')
      .bind(blobId, userId)
      .first<{ size: number }>();
    return ok({ blobId, size: row?.size ?? size, deduped: true });
  }

  return ok({ blobId, size });
}

export async function handleGetBlob(
  env: Env,
  userId: string,
  blobId: string,
): Promise<ApiReply & { bytes?: ArrayBuffer }> {
  const row = await env.DB.prepare('SELECT size FROM blobs WHERE blob_id = ? AND user_id = ?')
    .bind(blobId, userId)
    .first<{ size: number }>();
  const bytes = await env.BLOBS.get(blobKey(userId, blobId), 'arrayBuffer');
  // 兩種情況都回 404：記錄不存在，或 KV 還沒傳播到這個節點（最終一致性）→ 客戶端稍後重試
  if (!bytes) return fail(404, 'blob_missing', '檔案還沒同步過來，請稍後重試');
  return { ...ok({ blobId, size: row?.size ?? bytes.byteLength }), bytes };
}

/** 更新实际引用数；暂不删除零引用素材，避免并发新引用时误删云端唯一副本。 */
export async function releaseBlobsForRecord(
  env: Env,
  userId: string,
  blobRef: string | null,
  _sizeBytes: number,
): Promise<void> {
  if (!blobRef) return;
  // 旧版计数可能已经不准确；以记录表里的实际引用为准，不能误删共用素材。
  await env.DB.prepare('UPDATE blobs SET ref_count = (SELECT COUNT(*) FROM records WHERE user_id = ? AND blob_ref = ?) WHERE blob_id = ? AND user_id = ?')
    .bind(userId, blobRef, blobRef, userId).run();
  // D1 与 KV 没有共同事务；检查之后可能出现新引用，因此暂保留并计入实际占用。
}
