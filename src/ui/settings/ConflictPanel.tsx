import { useEffect, useState } from 'react';
import { db, type ConflictRecord, type DshDB } from '../../core/storage/db';
import { CHAT_IMAGE_ASSET_PREFIX } from '../../core/storage/chatImages';
import type { CardRecord, ChatRecord } from '../../core/storage/types';
import { decryptEnvelope } from '../../core/sync/envelope';
import { keyOf, mergeRemoteRow, SYNC_TABLES, type SyncKind } from '../../core/sync/kinds';
import { readRowForSync } from '../../core/sync/engine';
import { bumpData } from '../../state/useData';
import { useSync } from '../../state/useSync';

const TYPES: Record<SyncKind, string> = {
  chat: '对话资料', message: '讯息', memory: '记忆摘要', card: '卡片', cardFile: '卡片文件',
  cardUiState: '互动页资料', assetMeta: '图片／素材', worldbook: '世界书', worldbookEntry: '世界书条目',
  regexScript: '正则规则', config: '提示词配置', setting: '设定', provider: '模型服务商',
  modelPreset: '模型预设', mod: 'MOD',
};
const dates = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  hourCycle: 'h23', timeZoneName: 'short',
});
const PAGE = 25;

interface DecodedConflict extends ConflictRecord {
  table: string;
  title: string;
  label: string;
  context?: string;
  preview: string;
  contentAt?: number;
  contentTimeLabel?: string;
  row?: Record<string, unknown>;
  unavailable?: string;
}

function text(data: Record<string, unknown>, key: string): string {
  return typeof data[key] === 'string' ? data[key] as string : '';
}

function validTime(value: unknown): number | undefined {
  return typeof value === 'number' && value > 0 && Number.isFinite(new Date(value).getTime()) ? value : undefined;
}

function Time({ label, value }: { label: string; value?: number }) {
  const when = validTime(value);
  return <div>{label}：{when ? <time dateTime={new Date(when).toISOString()}>{dates.format(when)}</time> : '未记录'}</div>;
}

/** 旧副本已经有加密的原字段；解锁后本机解析，不迁移也不向云端送讯息内容。 */
async function decodeCopies(target: DshDB, rows: ConflictRecord[], dek: CryptoKey | null): Promise<DecodedConflict[]> {
  const chats = new Map<string, PromiseLike<ChatRecord | undefined>>();
  const cards = new Map<string, PromiseLike<CardRecord | undefined>>();
  const chatImageIds = new Set(rows.filter((r) => r.kind === 'assetMeta' && r.id.startsWith(CHAT_IMAGE_ASSET_PREFIX)).map((r) => r.id));
  const images = chatImageIds.size && dek
    ? await target.messages.filter((m) => m.imageAssetIds?.some((id) => chatImageIds.has(id)) ?? false).toArray()
    : [];
  const photoOwners = new Map(images.flatMap((m) => (m.imageAssetIds ?? []).map((id) => [id, m] as const)));
  const lookup = <T,>(cache: Map<string, PromiseLike<T>>, id: string, load: (id: string) => PromiseLike<T>) => {
    if (!cache.has(id)) cache.set(id, load(id));
    return cache.get(id);
  };
  return Promise.all(rows.map(async (record) => {
    const kind = Object.hasOwn(SYNC_TABLES, record.kind) ? record.kind as SyncKind : undefined;
    const label = kind ? TYPES[kind] : '其他资料';
    const base = { ...record, table: kind ? SYNC_TABLES[kind] : record.kind, label, title: label };
    if (!dek) return { ...base, preview: '解锁后可查看副本内容。' };
    try {
      const envelope = await decryptEnvelope<Record<string, unknown>>(dek, record.kind, record.id, record.ciphertext);
      const data = { ...envelope.data };
      delete data.__fileKey;
      const owner = photoOwners.get(record.id);
      const chatId = kind === 'chat' ? record.id : text(data, 'chatId') || owner?.chatId;
      const chat = chatId ? await lookup(chats, chatId, (id) => target.chats.get(id)) : undefined;
      const cardId = kind === 'card' ? record.id : text(data, 'cardId') || chat?.cardId;
      const card = cardId ? await lookup(cards, cardId, (id) => target.cards.get(id)) : undefined;
      const title = chatId
        ? (kind === 'chat' ? text(data, 'title') : '') || chat?.title || '原对话已删除或未同步'
        : text(data, 'name') || text(data, 'title') || text(data, 'label') || card?.name || text(data, 'key') || label;
      const subtitle = [
        chatId && card?.name ? `卡片：${card.name}` : '',
        chatId ? `对话编号末尾：${chatId.slice(-8)}` : '',
        text(data, 'path'), text(data, 'rangeLabel'),
      ].filter(Boolean).join(' · ');
      const contentAt = validTime(data.updatedAt) ?? validTime(data.createdAt) ?? validTime(owner?.createdAt);
      const role = text(data, 'role') || owner?.role;
      const itemLabel = kind === 'message' ? (role === 'user' ? '玩家讯息' : role === 'assistant' ? 'AI 回复' : label)
        : owner ? '聊天图片' : label;
      const unavailable = kind === 'assetMeta' || (kind === 'cardFile' && (record.blobRef
        || (typeof data.text !== 'string' && typeof data.assetId !== 'string')))
        ? '这份副本只有素材索引，不能用它覆盖本机的文件。' : undefined;
      return {
        ...base, title, label: itemLabel, context: subtitle || undefined, contentAt,
        contentTimeLabel: kind === 'message' || owner ? '讯息时间'
          : kind === 'memory' ? '摘要建立时间' : validTime(data.updatedAt) ? '资料更新时间' : '资料建立时间',
        preview: previewOf(data),
        row: kind && !unavailable && keyOf(kind, data) === record.id ? data : undefined, unavailable,
      };
    } catch {
      return { ...base, preview: '无法解密这一版，原副本仍保留。' };
    }
  }));
}

export default function ConflictPanel() {
  const conflicts = useSync((s) => s.conflicts);
  const unlocked = useSync((s) => s.unlocked);
  const syncing = useSync((s) => s.status === 'syncing');
  const [items, setItems] = useState<DecodedConflict[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open || !conflicts) return;
    const target = db;
    let active = true;
    setLoading(true);
    setError('');
    void target.syncConflicts.toArray().then((rows) =>
      decodeCopies(target, rows.sort((a, b) => b.detectedAt - a.detectedAt || (b.seq ?? 0) - (a.seq ?? 0)).slice(0, limit),
        unlocked ? useSync.getState().currentDek() : null),
    ).then((decoded) => {
      if (active && target === db) setItems(decoded);
    }).catch(() => {
      if (active) setError('暂时无法读取副本，请重试。');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [open, conflicts, unlocked, limit]);

  const restore = async (item: DecodedConflict) => {
    if (!item.row || item.seq === undefined || syncing || !unlocked) return;
    const target = db;
    const data = item.row;
    const seq = item.seq;
    const kind = item.kind as SyncKind;
    const table = target.table(SYNC_TABLES[kind]);
    setBusy(true);
    setError('');
    try {
      await target.transaction('rw', [table, target.syncOutbox, target.syncConflicts], async () => {
        const local = await readRowForSync(target, kind, item.id);
        if (kind === 'message' && local && local.raw !== data.raw) {
          throw new Error('不会覆盖已保存的讯息原文；这份副本仍可查看。');
        }
        await table.put(mergeRemoteRow(kind, data, local));
        // 保留最新 syncRev；旧副本是一次新的本机编辑，不是回滚云端的版本号。
        await target.syncConflicts.delete(seq);
      });
      const [remaining, pending] = await Promise.all([target.syncConflicts.count(), target.syncOutbox.count()]);
      if (target === db) {
        setItems((current) => current.filter((row) => row.seq !== seq));
        useSync.setState({ conflicts: remaining, pending });
        bumpData('conflict-restore');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '不能取回这一版，原副本仍保留。');
    } finally {
      setBusy(false);
    }
  };

  if (!conflicts) return null;
  return (
    <div className="rounded-xl bg-amber-50 px-3 py-2 text-[12px] text-amber-800">
      <div className="flex items-start justify-between gap-2">
        <span>{conflicts} 笔冲突：不同版本不会自动丢弃，可在这里核对云端副本。</span>
        <button type="button" className="shrink-0 underline" onClick={() => { if (!open) setItems([]); setOpen(!open); }}>
          {open ? '收起' : '查看'}
        </button>
      </div>
      {open && (
        <div className="mt-2 space-y-2">
          {loading && <p role="status">正在读取副本…</p>}
          {error && <p role="alert" className="text-red-700">{error}</p>}
          {items.map((item) => (
            <div key={item.seq} className="rounded-lg bg-white/80 px-3 py-2">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                <strong className="min-w-0 break-words text-[13px] text-slate-800">{item.title}</strong>
                <span className="text-[11px] text-slate-600">{item.label}</span>
              </div>
              {item.context && <p className="break-words text-[11px] text-slate-600">{item.context}</p>}
              <div className="mt-1 space-y-0.5 text-[11px] text-slate-600">
                {item.contentTimeLabel && <Time label={item.contentTimeLabel} value={item.contentAt} />}
                <Time label="云端副本时间" value={item.updatedAt} />
                <Time label="发现冲突时间" value={item.detectedAt} />
              </div>
              <p className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-slate-700">{item.preview}</p>
              <details className="mt-1 text-[11px] text-slate-600">
                <summary className="cursor-pointer">记录详情</summary>
                <div className="break-all">{item.table} · {item.id} · rev {item.rev}</div>
                {item.row && item.preview.length < previewText(item.row).length &&
                  <p className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words">{previewText(item.row)}</p>}
              </details>
              {item.unavailable && <p className="mt-1 text-[11px] text-slate-500">{item.unavailable}</p>}
              {item.row && (
                <button type="button" disabled={busy || syncing || !unlocked}
                  className="mt-1.5 min-h-8 text-[11px] text-[#0072E3] underline disabled:opacity-50"
                  onClick={() => void restore(item)}>用这一版覆盖回去</button>
              )}
            </div>
          ))}
          {items.length < conflicts && !loading &&
            <button type="button" className="mr-3 text-[11px] underline"
              onClick={() => setLimit((current) => current + PAGE)}>查看更多副本</button>}
          <button type="button" disabled={busy || syncing} className="text-[11px] text-slate-600 underline disabled:opacity-50"
            onClick={() => void useSync.getState().dismissConflicts().catch(() => setError('无法丢弃副本，请重试。'))}>
            全部丢弃
          </button>
        </div>
      )}
    </div>
  );
}

function previewText(data: Record<string, unknown>): string {
  return text(data, 'raw') || text(data, 'text') || text(data, 'content') ||
    text(data, 'value') || text(data, 'title') || text(data, 'name') ||
    (Array.isArray(data.imageAssetIds) && data.imageAssetIds.length ? `附有 ${data.imageAssetIds.length} 张图片` : '没有文字预览');
}

function previewOf(data: Record<string, unknown>): string {
  const preview = previewText(data);
  return preview.length > 240 ? preview.slice(0, 239) + '…' : preview;
}
