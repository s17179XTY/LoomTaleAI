import { fail, ok, type ApiReply } from './http';
import { releaseBlobsForRecord } from './blob';
import type { Env } from './types';
import { MAX_SYNC_ROW_BYTES } from '../../src/core/sync/limits';

export const MAX_PULL_LIMIT = 200;
/** 保留既有客户端的 20 笔上限。每笔最多 2 个 D1 调用（batch 只算一次），低于免费计划 50 次。 */
export const MAX_PUSH_BATCH = 20;
export const MAX_ROW_BYTES = MAX_SYNC_ROW_BYTES;
export const CONFLICT_INLINE_BYTES = MAX_ROW_BYTES;
/**
 * Cloudflare D1 對單一 prepared statement 的綁定參數有 100 的硬上限，超過就整條查詢失敗，
 * 被 worker 最外層 catch 變成 500。這個上限是「綁定參數」不是「? 個數」，所以要把
 * 固定參數（user_id 1 個）先扣掉再換算每批幾組 (kind, id)：
 *   floor((100 - 1) / 2) = 49 組 → 99 個參數。
 * 舊版寫死 50 組 → 1 + 50*2 = 101，第一次同步（initialPush > 50 筆）之後的 pull 必定失敗。
 */
export const MAX_BOUND_PARAMS = 100;
const PARAMS_PER_PAIR = 2;
const PAIR_CHUNK = Math.floor((MAX_BOUND_PARAMS - 1) / PARAMS_PER_PAIR);

export interface PushRecord {
  kind: string;
  id: string;
  rev: number;
  baseRev: number;
  updatedAt: number;
  deleted?: boolean;
  size?: number;
  ciphertext?: string;
  blobRef?: string;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function handlePull(
  env: Env,
  userId: string,
  cursor: number,
  limit = MAX_PULL_LIMIT,
): Promise<ApiReply> {
  const take = Math.max(1, Math.min(limit, MAX_PULL_LIMIT));
  const changes = await env.DB.prepare(
    'SELECT seq, kind, id, deleted FROM changes WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?',
  )
    .bind(userId, cursor, take)
    .all<{ seq: number; kind: string; id: string; deleted: number }>();

  const nextCursor = changes.results.length > 0 ? changes.results[changes.results.length - 1].seq : cursor;
  // records 只存最新的版本；同页中相同 (kind, id) 的旧日志没有必要回传。
  const byKey = new Map(changes.results.map((change) => [`${change.kind}|${change.id}`, change]));
  const latest = [...byKey.values()].sort((a, b) => a.seq - b.seq);
  const live = latest.filter((c) => c.deleted === 0);

  const recordMap = new Map<string, Record<string, unknown>>();
  for (const group of chunk(live, PAIR_CHUNK)) {
    const clause = group.map(() => '(kind = ? AND id = ?)').join(' OR ');
    const params: unknown[] = [userId];
    for (const g of group) params.push(g.kind, g.id);
    const rows = await env.DB.prepare(
      `SELECT kind, id, rev, updated_at, size, ciphertext, blob_ref FROM records WHERE user_id = ? AND (${clause})`,
    )
      .bind(...params)
      .all<Record<string, unknown>>();
    for (const row of rows.results) recordMap.set(`${row.kind}|${row.id}`, row);
  }

  const records: Record<string, unknown>[] = [];
  for (const c of latest) {
    if (c.deleted === 1) {
      records.push({ kind: c.kind, id: c.id, deleted: true });
      continue;
    }
    const row = recordMap.get(`${c.kind}|${c.id}`);
    // 最新记录可能已被后一页的真实墓碑删除。不把一次查不到变成额外的删除。
    if (!row) continue;
    records.push({
      kind: row.kind,
      id: row.id,
      deleted: false,
      rev: row.rev,
      updatedAt: row.updated_at,
      size: row.size,
      ciphertext: row.ciphertext,
      blobRef: row.blob_ref ?? undefined,
    });
  }

  const user = await env.DB.prepare('SELECT used_bytes, quota_bytes FROM users WHERE id = ?')
    .bind(userId)
    .first<{ used_bytes: number; quota_bytes: number }>();

  return ok({
    cursor: nextCursor,
    hasMore: changes.results.length === take,
    records,
    quota: { used: user?.used_bytes ?? 0, limit: user?.quota_bytes ?? 0 },
  });
}

export async function handlePush(
  env: Env,
  userId: string,
  body: unknown,
  now = Date.now(),
): Promise<ApiReply> {
  if (typeof body !== 'object' || body === null) return fail(400, 'bad_body', '請求格式錯誤');
  const input = body as { records?: PushRecord[] };
  if (!Array.isArray(input.records)) return fail(400, 'bad_body', '缺少 records');
  if (input.records.length > MAX_PUSH_BATCH) {
    return fail(400, 'batch_too_large', `每批最多 ${MAX_PUSH_BATCH} 筆`);
  }

  /*
   * 先整批驗證再開始寫。
   * 以前在迴圈裡遇到「單筆太大/缺 ciphertext」才 return，前面幾筆已經落庫但回應沒有 accepted，
   * 前端就不會清 outbox → 下一輪整批重推 → 又一輪寫入 + 衝突副本，形成放大環（額度就是這樣燒掉的）。
   */
  for (const record of input.records) {
    if (!record || typeof record.kind !== 'string' || typeof record.id !== 'string') {
      return fail(400, 'bad_record', '記錄缺少 kind 或 id');
    }
    if (record.deleted) continue;
    if (record.size !== undefined && (!Number.isSafeInteger(record.size) || record.size < 0)) {
      return fail(400, 'bad_record', '记录大小无效');
    }
    if (typeof record.ciphertext !== 'string' || record.ciphertext.length === 0) {
      return fail(400, 'bad_record', '記錄缺少 ciphertext');
    }
    const recordSize = Math.max(record.size ?? 0, record.ciphertext.length);
    if (recordSize > MAX_ROW_BYTES) return fail(413, 'row_too_large', '單筆記錄超過 256 KiB，請走 blob');
  }

  const accepted: Array<{ kind: string; id: string; rev: number }> = [];
  const conflicts: Array<Record<string, unknown>> = [];

  for (const record of input.records) {
    const key = [userId, record.kind, record.id] as const;
    // D1 的 batch 是事务，且只占一次调用。按笔确认保留旧协议，
    // 两个设备同时改同一条记录时所用的旧版本、额度和变更日志也来自同一事务。
    if (record.deleted) {
      const [existing] = await env.DB.batch([
        env.DB.prepare('SELECT blob_ref FROM records WHERE user_id = ? AND kind = ? AND id = ?').bind(...key),
        env.DB.prepare('UPDATE users SET used_bytes = MAX(0, used_bytes - COALESCE((SELECT size FROM records WHERE user_id = ? AND kind = ? AND id = ?), 0)) WHERE id = ?')
          .bind(...key, userId),
        env.DB.prepare('DELETE FROM records WHERE user_id = ? AND kind = ? AND id = ?').bind(...key),
        env.DB.prepare('INSERT INTO changes (user_id, kind, id, deleted, at) VALUES (?,?,?,1,?)')
          .bind(...key, now),
      ]);
      const old = existing.results[0] as { blob_ref: string | null } | undefined;
      await releaseBlobsForRecord(env, userId, old?.blob_ref ?? null, 0);
      accepted.push({ kind: record.kind, id: record.id, rev: 0 });
      continue;
    }

    const size = Math.max(record.size ?? 0, record.ciphertext!.length);
    const nextBlob = record.blobRef ?? null;
    const baseRev = Number.isSafeInteger(record.baseRev) && record.baseRev >= 0 && record.baseRev < Number.MAX_SAFE_INTEGER
      ? record.baseRev : 0;
    const existingSize = '(SELECT size FROM records WHERE user_id = ? AND kind = ? AND id = ?)';
    const statements = [
      env.DB.prepare('SELECT rev, ciphertext, blob_ref FROM records WHERE user_id = ? AND kind = ? AND id = ?').bind(...key),
      env.DB.prepare(
        'UPDATE users SET used_bytes = MAX(0, used_bytes + ? - COALESCE(' + existingSize + ', 0)) ' +
        'WHERE id = ? AND used_bytes + ? - COALESCE(' + existingSize + ', 0) <= MAX(used_bytes, quota_bytes)',
      ).bind(size, ...key, userId, size, ...key),
      // 上一条额度 UPDATE 未命中时，后续 UPSERT 和变更日志都不写入。
      env.DB.prepare(
        'INSERT INTO records (user_id, kind, id, rev, updated_at, size, ciphertext, blob_ref) ' +
        'SELECT ?,?,?,MAX(?, COALESCE((SELECT rev FROM records WHERE user_id = ? AND kind = ? AND id = ?), 0)) + 1,?,?,?,? WHERE changes() > 0 ' +
        'ON CONFLICT(user_id, kind, id) DO UPDATE SET rev = excluded.rev, updated_at = excluded.updated_at, size = excluded.size, ciphertext = excluded.ciphertext, blob_ref = excluded.blob_ref ' +
        'RETURNING rev',
      ).bind(...key, baseRev, ...key, record.updatedAt ?? now, size, record.ciphertext, nextBlob),
      env.DB.prepare('INSERT INTO changes (user_id, kind, id, deleted, at) SELECT ?,?,?,0,? WHERE changes() > 0')
        .bind(...key, now),
    ];
    if (nextBlob) {
      statements.push(env.DB.prepare(
        'UPDATE blobs SET ref_count = (SELECT COUNT(*) FROM records WHERE user_id = ? AND blob_ref = ?) WHERE user_id = ? AND blob_id = ? AND changes() > 0',
      ).bind(userId, nextBlob, userId, nextBlob));
    }
    const [existing, , committed] = await env.DB.batch(statements);
    const row = committed.results[0] as { rev: number } | undefined;
    if (!row) {
      const quota = await env.DB.prepare('SELECT used_bytes, quota_bytes FROM users WHERE id = ?')
        .bind(userId).first<{ used_bytes: number; quota_bytes: number }>();
      return fail(413, 'quota_exceeded', '雲端空間已滿', {
        quota: { used: quota?.used_bytes ?? 0, limit: quota?.quota_bytes ?? 0 },
        // 早于这一笔的事务已提交；新客户端只确认这些，旧客户端仍收到 413。
        partialPush: { accepted, conflicts },
      });
    }

    const old = existing.results[0] as { rev: number; ciphertext: string; blob_ref: string | null } | undefined;
    // 新记录落库后才更新旧引用，额度不足时仍保留原素材。
    if (old?.blob_ref && old.blob_ref !== nextBlob) await releaseBlobsForRecord(env, userId, old.blob_ref, 0);
    accepted.push({ kind: record.kind, id: record.id, rev: row.rev });
    if (old && old.rev !== baseRev) {
      conflicts.push({
        kind: record.kind, id: record.id, serverRev: old.rev,
        serverCiphertext: old.ciphertext, serverBlobRef: old.blob_ref,
      });
    }
  }

  const user = await env.DB.prepare('SELECT used_bytes, quota_bytes FROM users WHERE id = ?')
    .bind(userId)
    .first<{ used_bytes: number; quota_bytes: number }>();

  return ok({
    accepted,
    conflicts,
    quota: { used: user?.used_bytes ?? 0, limit: user?.quota_bytes ?? 0 },
  });
}
