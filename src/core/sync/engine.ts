import type { ConflictRecord, DshDB, SyncRevRecord } from '../storage/db';
import { CHAT_IMAGE_ASSET_PREFIX } from '../storage/chatImages';
import { decryptEnvelope, encryptEnvelope, envelopeNonce, type Envelope } from './envelope';
import { mergeRemoteRow, SYNC_TABLES, sanitizeForSync, type SyncKind } from './kinds';
import { applyWithoutOutbox, clearOutbox, takeOutbox, type OutboxEntry } from './outbox';
import {
  ensureBlobLocal, ensureBlobUploaded, MAX_BLOB_BATCH, migrateBlobKeys, needsBlob, plaintextOf,
} from './blobs';
import { SyncApiError, type PulledRecord, type PushPayload, type PushReceipts, type SyncClient } from './client';
import { MAX_SYNC_ROW_BYTES } from './limits';

export interface EngineContext {
  db: DshDB;
  client: SyncClient;
  dek: CryptoKey;
  deviceId: string;
  signal?: AbortSignal;
}

/** 小批次也能在旧 worker 或回滚时落在免费 D1 调用预算内。旧客户端仍可提交每批 20 笔。 */
export const PUSH_BATCH = 8;
const MAX_PUSH_BATCHES = 30;
const PULL_PAGE_SIZE = 40;
const OUTBOX_RESUME_KEY = 'outboxResume';

type PushBlock = 'blob_too_large' | 'row_too_large' | 'quota_exceeded';

export async function getSyncState(ctx: EngineContext): Promise<{ cursor: number; deviceId: string }> {
  const stored = await ctx.db.syncState.get('deviceId');
  if (!stored) await ctx.db.syncState.put({ key: 'deviceId', value: ctx.deviceId });
  const cursor = await ctx.db.syncState.get('cursor');
  return { cursor: Number(cursor?.value ?? 0), deviceId: ctx.deviceId };
}

export async function readRowForSync(
  db: DshDB,
  kind: SyncKind,
  id: string,
): Promise<Record<string, unknown> | null> {
  const table = db.table(SYNC_TABLES[kind]);
  if (kind === 'cardFile' || kind === 'cardUiState') {
    // id 是「主鍵:次鍵」拼出來的（見 kinds.keyOf）
    const at = id.indexOf(':');
    const row = await table.get([id.slice(0, at), id.slice(at + 1)]);
    return (row as Record<string, unknown>) ?? null;
  }
  const row = await table.get(id);
  return (row as Record<string, unknown>) ?? null;
}

/** 讀取這筆記錄已經同步到的版本（沒推過就是 0） */
export async function getRev(db: DshDB, kind: SyncKind, id: string): Promise<number> {
  const row = await db.syncRev.get([kind, id]);
  return row?.rev ?? 0;
}

function syncKey(kind: string, id: string): string {
  return `${kind}|${id}`;
}

function sameEnvelope(known: SyncRevRecord | undefined, rev: number | undefined, nonce: string): boolean {
  return Boolean(known && known.rev === rev && known.nonce === nonce);
}

/** ID 与版本号可在删除后重用，只去掉完全相同的那份密文。 */
async function saveConflict(db: DshDB, copy: ConflictRecord): Promise<boolean> {
  const exists = await db.syncConflicts.where('id').equals(copy.id)
    .filter((row) => row.kind === copy.kind && row.rev === copy.rev && row.ciphertext === copy.ciphertext)
    .first();
  if (exists) return false;
  await db.syncConflicts.add(copy);
  return true;
}

/**
 * 把 outbox 裡的一批變更加密後推上雲。
 * - 未推送過的記錄 baseRev = 0；已推送過的用本地 __rev 當 baseRev
 * - 伺服器回報衝突時，把被覆蓋的版本解密後存進 syncConflicts（本地留副本，不靜默丟資料）
 */
export async function pushPending(
  ctx: EngineContext,
  opts: {
    batch?: number;
    entries?: OutboxEntry[];
    onBlocked?: (reason: PushBlock, error: SyncApiError) => void;
    onUploadBlob?: () => void;
    onUploadRows?: () => void;
    onAccepted?: (count: number) => void;
  } = {},
): Promise<{ pushed: number; conflicts: number }> {
  const entries = opts.entries ?? await takeOutbox(opts.batch ?? PUSH_BATCH, ctx.db);
  if (entries.length === 0) return { pushed: 0, conflicts: 0 };

  const payloadRecords: PushPayload['records'] = [];
  const sent: OutboxEntry[] = [];
  const sentData = new Map<string, Record<string, unknown>>();

  for (const entry of entries) {
    ctx.signal?.throwIfAborted();
    if (entry.deleted === 1) {
      payloadRecords.push({
        kind: entry.kind,
        id: entry.id,
        rev: 0,
        baseRev: 0,
        updatedAt: Date.now(),
        deleted: true,
        size: 0,
      });
      sent.push(entry);
      continue;
    }

    const row = await readRowForSync(ctx.db, entry.kind, entry.id);
    if (!row) {
      // 本地已經沒有這筆（先建後刪）：直接送墓碑
      payloadRecords.push({
        kind: entry.kind,
        id: entry.id,
        rev: 0,
        baseRev: 0,
        updatedAt: Date.now(),
        deleted: true,
        size: 0,
      });
      sent.push(entry);
      continue;
    }

    const baseRev = await getRev(ctx.db, entry.kind, entry.id);
    const rev = baseRev + 1;

    // 大檔／二進位先確保 blob 已經在雲端，信封只帶 blobRef 與（用 DEK 包好的）fileKey
    const plaintext = await plaintextOf(ctx.db, entry.kind, entry.id);
    let blob: Awaited<ReturnType<typeof ensureBlobUploaded>> = null;
    if (plaintext && needsBlob(entry.kind, plaintext)) {
      opts.onUploadBlob?.();
      try {
        blob = await ensureBlobUploaded(ctx, entry.kind, entry.id);
      } catch (err) {
        if (!(err instanceof SyncApiError) || !opts.onBlocked) throw err;
        if (err.code !== 'blob_too_large' && err.code !== 'quota_exceeded') throw err;
        opts.onBlocked(err.code, err);
        continue;
      }
    }

    const data = sanitizeForSync(entry.kind, row);
    if (blob) {
      // v2 的檔案金鑰由 DEK+blobId 決定性推導，信封不需要再帶 __fileKey
      delete data.__fileKey;
      // 內容已經在 blob 裡，信封不能再帶一份——否則又會撞上 D1 單行 2 MB / 我們自己 256 KiB 的上限
      delete data.text;
      delete data.bytes;
    }

    const envelope: Envelope = {
      v: 1,
      rev,
      updatedAt: Date.now(),
      deviceId: ctx.deviceId,
      data,
    };
    const ciphertext = await encryptEnvelope(ctx.dek, entry.kind, entry.id, envelope);
    if (ciphertext.length > MAX_SYNC_ROW_BYTES) {
      const err = new SyncApiError(413, 'row_too_large', '单笔记录的密文超过同步上限（256 KiB）。');
      if (!opts.onBlocked) throw err;
      opts.onBlocked('row_too_large', err);
      continue;
    }
    sentData.set(syncKey(entry.kind, entry.id), data);
    payloadRecords.push({
      kind: entry.kind,
      id: entry.id,
      rev,
      baseRev,
      updatedAt: envelope.updatedAt,
      size: ciphertext.length,
      ciphertext,
      blobRef: blob?.blobId,
    });
    sent.push(entry);
  }

  if (!sent.length) return { pushed: 0, conflicts: 0 };
  ctx.signal?.throwIfAborted();
  opts.onUploadRows?.();
  let result: PushReceipts;
  let partialFailure: SyncApiError | undefined;
  try {
    result = await ctx.client.push({ records: payloadRecords });
  } catch (err) {
    if (!(err instanceof SyncApiError) || !err.partialPush) throw err;
    result = err.partialPush;
    partialFailure = err;
  }

  const revs = new Map(result.accepted.map((ack) => [syncKey(ack.kind, ack.id), ack.rev]));
  const confirmed = sent.filter((entry, i) => {
    // 旧 worker 的完整成功回执不逐个确认删除；部分失败绝不能沿用这个推定。
    const rev = revs.get(syncKey(entry.kind, entry.id));
    return payloadRecords[i].deleted ? rev === 0 || !partialFailure : Number.isSafeInteger(rev) && rev! > 0;
  });
  const payloadByKey = new Map(payloadRecords.map((record) => [syncKey(record.kind, record.id), record]));
  const copies: ConflictRecord[] = [];
  for (const conflict of result.conflicts) {
    if (!conflict.serverCiphertext) continue;
    const key = syncKey(conflict.kind, conflict.id);
    const record = payloadByKey.get(key);
    if (!record || !revs.has(key)) continue;
    try {
      const decoded = await decryptEnvelope(ctx.dek, conflict.kind, conflict.id, conflict.serverCiphertext);
      const identicalBlob = (record.blobRef ?? null) === (conflict.serverBlobRef ?? null)
        && (conflict.serverBlobRef !== undefined || conflict.kind !== 'assetMeta' && conflict.kind !== 'cardFile');
      // 响应丢失后重推相同资料时，版本号不同不等于内容冲突。
      if (identicalBlob && JSON.stringify(decoded.data) === JSON.stringify(sentData.get(key))) continue;
      copies.push({
        kind: conflict.kind, id: conflict.id, rev: conflict.serverRev,
        updatedAt: decoded.updatedAt, ciphertext: conflict.serverCiphertext, detectedAt: Date.now(),
        blobRef: conflict.serverBlobRef ?? undefined,
      });
    } catch {
      // 单个无法解密的信封不能挡住其他项目。
    }
  }

  let conflicts = 0;
  const { db } = ctx;
  await db.transaction('rw', [db.syncRev, db.syncOutbox, db.syncConflicts, db.syncState], async () => {
    const queued = await db.syncOutbox.bulkGet(confirmed.map(({ kind, id }) => [kind, id]));
    for (const [index, entry] of confirmed.entries()) {
      const key = syncKey(entry.kind, entry.id);
      const record = payloadByKey.get(key)!;
      if (record.deleted) await db.syncRev.delete([entry.kind, entry.id]);
      else await db.syncRev.put({
        kind: entry.kind, id: entry.id, rev: revs.get(key)!,
        // 另一分页已确认并清掉该队列时，本机内容可能不是本次上传的版本；这次回拉不能跳过。
        nonce: queued[index] ? envelopeNonce(record.ciphertext!) : undefined,
      });
    }
    for (const copy of copies) if (await saveConflict(db, copy)) conflicts += 1;
    await clearOutbox(confirmed, db);
    if (confirmed.length) await db.syncState.put({ key: 'lastPushAt', value: String(Date.now()) });
  });
  opts.onAccepted?.(confirmed.length);
  if (partialFailure) throw partialFailure;
  if (confirmed.length !== sent.length) throw new SyncApiError(502, 'missing_receipt', '云端没有确认全部上传记录，未确认的改动已保留。');
  return { pushed: confirmed.length, conflicts };
}

/** 套用远端记录时保护等待上传的本机版本，并跳过已确认的同一份信封。 */
export async function applyRemoteRecord(
  ctx: EngineContext,
  record: PulledRecord,
): Promise<'applied' | 'deleted' | 'conflict' | 'skipped'> {
  const { db } = ctx;
  if (!Object.hasOwn(SYNC_TABLES, record.kind)) return 'skipped';
  const kind = record.kind as SyncKind;
  const table = db.table(SYNC_TABLES[kind]);
  const key: [SyncKind, string] = [kind, record.id];
  const isChatImage = kind === 'assetMeta' && record.id.startsWith(CHAT_IMAGE_ASSET_PREFIX);

  if (record.deleted) {
    return applyWithoutOutbox(db, [table.name, 'syncOutbox', 'syncRev', 'blobState', ...(kind === 'chat' ? ['localDrafts'] : [])], async () => {
      if (await db.syncOutbox.get(key)) return 'skipped';
      if (kind === 'cardFile' || kind === 'cardUiState') {
        const at = record.id.indexOf(':');
        await table.delete([record.id.slice(0, at), record.id.slice(at + 1)]);
      } else {
        await table.delete(record.id);
      }
      if (isChatImage) await db.blobState.delete('chat-image:' + record.id);
      if (kind === 'chat') await db.localDrafts.where('chatId').equals(record.id).delete();
      await db.syncRev.delete(key);
      return 'deleted';
    });
  }
  if (!record.ciphertext) return 'skipped';

  const ciphertext = record.ciphertext;
  const nonce = envelopeNonce(ciphertext);
  if (sameEnvelope(await db.syncRev.get(key), record.rev, nonce)) return 'skipped';

  let envelope: Envelope<Record<string, unknown>>;
  try {
    envelope = await decryptEnvelope<Record<string, unknown>>(ctx.dek, record.kind, record.id, ciphertext);
  } catch {
    return 'skipped';
  }
  const rev = record.rev ?? envelope.rev;
  const remote = { ...envelope.data };
  delete remote.__fileKey;

  return applyWithoutOutbox(db, [table.name, 'syncRev', 'syncOutbox', 'syncConflicts', 'blobState'], async () => {
    if (sameEnvelope(await db.syncRev.get(key), rev, nonce)) return 'skipped';
    if (await db.syncOutbox.get(key)) {
      // 等待上传期间拉到了真正不同的远端版本：保留两边，不覆盖本机，也不让云端副本消失。
      const added = await saveConflict(db, {
        kind, id: record.id, rev, updatedAt: envelope.updatedAt, ciphertext,
        detectedAt: Date.now(), blobRef: record.blobRef,
      });
      return added ? 'conflict' : 'skipped';
    }

    const local = await readRowForSync(db, kind, record.id);
    const row = mergeRemoteRow(kind, remote, local);
    await table.put(row);
    if (record.blobRef) {
      if (isChatImage) {
        // 每条消息自己的附件引用仍要分别落库。
        if (!(row.bytes instanceof ArrayBuffer && row.bytes.byteLength)) {
          await db.blobState.put({
            blobId: 'chat-image:' + record.id, remoteBlobId: record.blobRef,
            kind: 'assetMeta', state: 'remote', refId: record.id, size: record.size ?? 0,
          });
        }
      } else {
        const existing = await db.blobState.get(record.blobRef);
        await db.blobState.put({
          blobId: record.blobRef, kind: kind === 'assetMeta' || kind === 'cardFile' ? kind : undefined,
          state: existing?.state === 'uploaded' ? 'uploaded' : 'remote',
          refId: record.id, size: record.size ?? 0,
          fileKey: (envelope.data as { __fileKey?: string }).__fileKey ?? existing?.fileKey,
        });
      }
    }
    await db.syncRev.put({ kind, id: record.id, rev, nonce });
    return 'applied';
  });
}

export async function pullChanges(
  ctx: EngineContext,
  opts: {
    maxPages?: number;
    repairBlobs?: boolean;
    onApplied?: (count: number) => void;
    onAssets?: () => void;
    onFetched?: () => void;
    onRepaired?: () => void;
    onAssetError?: (err: unknown) => void;
  } = {},
): Promise<{
  applied: number;
  conflicts: number;
  cursor: number;
  hasMore: boolean;
  blobs: { fetched: number; pending: number; broken: number; repaired: number };
}> {
  const maxPages = opts.maxPages ?? 20;
  let cursor = (await getSyncState(ctx)).cursor;
  let applied = 0;
  let conflicts = 0;
  let hasMore = false;

  for (let page = 0; page < maxPages; page++) {
    ctx.signal?.throwIfAborted();
    const result = await ctx.client.pull(cursor, PULL_PAGE_SIZE);
    // 兼容旧 worker：一页内同 ID 的多条日志只需最后一条。
    const latest = new Map(result.records.map((record) => [syncKey(record.kind, record.id), record]));
    const before = applied;
    try {
      for (const record of latest.values()) {
        ctx.signal?.throwIfAborted();
        const outcome = await applyRemoteRecord(ctx, record);
        if (outcome === 'applied' || outcome === 'deleted') applied += 1;
        if (outcome === 'conflict') conflicts += 1;
      }
    } finally {
      opts.onApplied?.(applied - before);
    }
    hasMore = result.hasMore;
    cursor = result.cursor;
    await ctx.db.syncState.put({ key: 'cursor', value: String(cursor) });
    await ctx.db.syncState.put({ key: 'quotaUsed', value: String(result.quota.used) });
    await ctx.db.syncState.put({ key: 'quotaLimit', value: String(result.quota.limit) });
    if (!result.hasMore) break;
  }

  opts.onAssets?.();
  const blobs = await fetchRemoteBlobs(ctx, {
    repair: opts.repairBlobs, onFetched: opts.onFetched,
    onRepaired: opts.onRepaired, onError: opts.onAssetError,
  });
  return { applied, conflicts, cursor, hasMore, blobs };
}

/**
 * 把「雲端有、本地還沒有明文」的 blob 抓回來。
 *
 * 為什麼一定要補這一步：卡片互動頁與素材圖走 blob 通道，拉到的信封只有中繼資料，
 * 不抓回來的話新裝置上「卡片打開是空的、圖片全不見」——看起來就像資料沒同步過來。
 * KV 是最終一致的，抓不到就維持 state='remote'，下次同步再試（不標失敗、不清本地參照）。
 */
export async function fetchRemoteBlobs(
  ctx: EngineContext,
  opts: { repair?: boolean; onFetched?: () => void; onRepaired?: () => void; onError?: (err: unknown) => void } = {},
): Promise<{
  fetched: number;
  pending: number;
  broken: number;
  repaired: number;
}> {
  // 先把「舊格式/壞掉但本地有明文」的 blob 換成 v2 並覆寫雲端（修復舊版同步留下的雷）
  ctx.signal?.throwIfAborted();
  const migrated = opts.repair === false ? { repaired: 0, pending: 0 } : await migrateBlobKeys(ctx, opts);

  const pendingRows = () => ctx.db.blobState.where('state').equals('remote').and((row) => row.kind !== undefined);
  const waiting = await pendingRows().limit(MAX_BLOB_BATCH).toArray();
  const byCloudId = new Map<string, typeof waiting>();
  for (const item of waiting) {
    const cloudId = item.remoteBlobId ?? item.blobId;
    const group = byCloudId.get(cloudId);
    if (group) group.push(item);
    else byCloudId.set(cloudId, [item]);
  }
  const groups = [...byCloudId.values()];
  let nextGroup = 0;
  let fetched = 0;
  // 控制同一时刻的网路请求与内存；同内容的聊天附件共用下载，各自落库。
  const downloads = await Promise.allSettled(Array.from({ length: Math.min(3, groups.length) }, async () => {
    for (let group = groups[nextGroup++]; group; group = groups[nextGroup++]) {
      let body: Promise<Uint8Array | null> | undefined;
      for (const item of group) {
        ctx.signal?.throwIfAborted();
        const outcome = await ensureBlobLocal(ctx, item.kind!, item.refId, item, (id) => {
          body ??= ctx.client.getBlob(id);
          return body;
        }, opts.onError);
        if (outcome === 'fetched') {
          fetched += 1;
          opts.onFetched?.();
        }
      }
    }
  }));
  for (const download of downloads) if (download.status === 'rejected') throw download.reason;
  const [pending, broken] = await Promise.all([
    pendingRows().count(),
    ctx.db.blobState.where('state').equals('broken').count(),
  ]);
  return { fetched, pending: pending + migrated.pending, broken, repaired: migrated.repaired };
}

/** 初次注册或选择优先推本机时，将已有资料排队；只读取主键，不加载全部明文素材。 */
export async function queueInitialPush(ctx: EngineContext): Promise<number> {
  let queued = 0;
  for (const [kind, table] of Object.entries(SYNC_TABLES) as [SyncKind, string][]) {
    ctx.signal?.throwIfAborted();
    const source = ctx.db.table(table);
    const outbox = ctx.db.syncOutbox;
    queued += await ctx.db.transaction('rw', [source, outbox], async () => {
      const keys = (await source.toCollection().primaryKeys()).map(
        (key): [SyncKind, string] => [kind, Array.isArray(key) ? key.join(':') : String(key)],
      );
      if (keys.length === 0) return 0;
      const exists = await outbox.bulkGet(keys);
      const queuedAt = Date.now();
      await outbox.bulkPut(keys.flatMap(([, id], i) => exists[i] ? [] : [{ kind, id, deleted: 0, queuedAt }]));
      return keys.length;
    });
  }
  return queued;
}

export async function initialPush(
  ctx: EngineContext,
  onProgress?: (done: number, total: number) => void,
): Promise<{ pushed: number }> {
  const queued = await queueInitialPush(ctx);
  let pushed = 0;
  await pushOutbox(ctx, { onAccepted: (count) => { pushed += count; onProgress?.(pushed, queued); } });
  return { pushed };
}

type PushHooks = Pick<NonNullable<Parameters<typeof pushPending>[1]>, 'onBlocked' | 'onUploadBlob' | 'onUploadRows' | 'onAccepted'>;

async function pushOutbox(ctx: EngineContext, hooks: PushHooks, maxBatches = MAX_PUSH_BATCHES): Promise<void> {
  // 不因超限（留在 outbox）卡在首批。轮次达到上限时存下扫描位置，下轮从这里继续。
  const saved = await ctx.db.syncState.get(OUTBOX_RESUME_KEY);
  let after: [string, string] | undefined;
  if (saved) {
    try {
      const value: unknown = JSON.parse(saved.value);
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string') {
        after = [value[0], value[1]];
      }
    } catch { /* 无法读取的扫描位置从头重试，不影响业务资料。 */ }
  }
  for (let i = 0; i < maxBatches; i += 1) {
    ctx.signal?.throwIfAborted();
    const entries = await takeOutbox(PUSH_BATCH, ctx.db, after);
    if (entries.length) await pushPending(ctx, { ...hooks, entries });
    if (entries.length < PUSH_BATCH) {
      if (saved) await ctx.db.syncState.delete(OUTBOX_RESUME_KEY);
      return;
    }
    const last = entries[entries.length - 1];
    after = [last.kind, last.id];
  }
  if (after) await ctx.db.syncState.put({ key: OUTBOX_RESUME_KEY, value: JSON.stringify(after) });
}

export interface SyncProgress {
  phase: 'upload' | 'uploadBlob' | 'pull' | 'assets';
  pushed: number;
  applied: number;
  fetched: number;
  repaired: number;
}

export async function syncNow(
  ctx: EngineContext,
  opts: { pullOnly?: boolean; maxPushBatches?: number; onProgress?: (progress: SyncProgress) => void } = {},
): Promise<{
  pushed: number;
  applied: number;
  conflicts: number;
  cursor: number;
  hasMore: boolean;
  blobsFetched: number;
  blobsPending: number;
  blobsBroken: number;
  blobsRepaired: number;
  blocked: Record<PushBlock, number>;
  issue?: unknown;
}> {
  const progress: SyncProgress = { phase: 'upload', pushed: 0, applied: 0, fetched: 0, repaired: 0 };
  const emit = (phase = progress.phase) => {
    progress.phase = phase;
    opts.onProgress?.({ ...progress });
  };
  const blocked = { blob_too_large: 0, row_too_large: 0, quota_exceeded: 0 };
  let issue: unknown;

  if (!opts.pullOnly) {
    emit('upload');
    try {
      await pushOutbox(ctx, {
        onBlocked: (reason, err) => {
          blocked[reason] += 1;
          if (reason === 'quota_exceeded') issue ??= err;
        },
        onUploadBlob: () => emit('uploadBlob'),
        onUploadRows: () => emit('upload'),
        onAccepted: (count) => { progress.pushed += count; emit('upload'); },
      }, opts.maxPushBatches);
    } catch (err) {
      // 额度拒绝可以明确保留未确认的记录，仍允许拉取云端；连接错误则中止本轮。
      if (!(err instanceof SyncApiError) || err.code !== 'quota_exceeded') throw err;
      issue ??= err;
    }
  }

  emit('pull');
  const pulled = await pullChanges(ctx, {
    repairBlobs: !opts.pullOnly,
    onApplied: (count) => { progress.applied += count; emit('pull'); },
    onAssets: () => emit('assets'),
    onFetched: () => { progress.fetched += 1; emit('assets'); },
    onRepaired: () => { progress.repaired += 1; emit('assets'); },
    onAssetError: (err) => { issue ??= err; },
  });
  return {
    pushed: progress.pushed,
    applied: pulled.applied,
    conflicts: pulled.conflicts,
    cursor: pulled.cursor,
    hasMore: pulled.hasMore,
    blobsFetched: pulled.blobs.fetched,
    blobsPending: pulled.blobs.pending,
    blobsBroken: pulled.blobs.broken,
    blobsRepaired: pulled.blobs.repaired,
    blocked,
    issue,
  };
}

/** 本地一共有幾筆內容（用來判斷「兩邊是不是都有資料」） */
export async function contentRowCount(db: DshDB): Promise<number> {
  let total = 0;
  for (const table of Object.values(SYNC_TABLES)) {
    total += await db.table(table).count();
  }
  return total;
}
