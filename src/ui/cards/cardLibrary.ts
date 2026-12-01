import { zipSync } from 'fflate';
import { packCard } from '../../core/cards/package';
import { loadCardPackage } from '../../core/storage/cardRepo';
import { currentDbName, db } from '../../core/storage/db';
import type { CardRecord } from '../../core/storage/types';

export type CardSort = 'recent' | 'play' | 'custom';
export interface CardLibraryPreference { sort: CardSort; order: string[] }

const KEY = 'ui:cardLibrary';
const BATCH_LIMIT = 64 * 1024 * 1024;
const BATCH_MAX_CARDS = 256;

export async function readCardLibraryPreference(): Promise<CardLibraryPreference> {
  try {
    const entry: unknown = JSON.parse((await db.syncState.get(KEY))?.value ?? '{}');
    if (entry && typeof entry === 'object') {
      const { sort, order } = entry as Partial<CardLibraryPreference>;
      return {
        sort: sort === 'custom' || sort === 'play' ? sort : 'recent',
        order: Array.isArray(order) ? order.filter((id) => typeof id === 'string') : [],
      };
    }
  } catch { /* 私密浏览或封锁储存时仍可使用。 */ }
  return { sort: 'recent', order: [] };
}

export async function saveCardLibraryPreference(library: string, preference: CardLibraryPreference): Promise<boolean> {
  try {
    if (currentDbName() !== library) return false;
    await db.syncState.put({ key: KEY, value: JSON.stringify(preference) });
    return true;
  } catch {
    return false;
  }
}

export function orderedCardIds(cards: readonly CardRecord[], saved: readonly string[]): string[] {
  const remaining = new Set(cards.map((card) => card.id));
  const order = saved.filter((id) => remaining.delete(id));
  return [...order, ...remaining];
}

export function normalizeCardQuery(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

export function matchesCardQuery(card: CardRecord, query: string): boolean {
  if (!query) return true;
  const tags = Array.isArray(card.tags) ? card.tags : [];
  return [card.name, card.author, card.description, ...tags].some((value) =>
    typeof value === 'string' && normalizeCardQuery(value).includes(query),
  );
}

/** 文件名仅用于导出，不允许分隔符、设备保留名或不可见控制字符。 */
export function cardExportName(name: string): string {
  let safe = name.normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu, '_')
    .trim().replace(/^\.+|\.+$/g, '').trim();
  safe = Array.from(safe).slice(0, 52).join('').replace(/[. ]+$/g, '');
  if (!safe) safe = '卡片';
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(safe)) safe = '_' + safe;
  return safe;
}

export async function exportCardBatch(
  cards: ReadonlyArray<Pick<CardRecord, 'id' | 'name'>>,
  library: string,
): Promise<Uint8Array> {
  if (cards.length === 0) throw new Error('请先选择卡片');
  if (cards.length > BATCH_MAX_CARDS) throw new Error('一次最多导出 256 张卡片，请分批导出');
  const entries: Record<string, Uint8Array> = Object.create(null);
  const target = db;
  const used = new Set<string>();
  let bytes = 0;
  for (const { id, name } of cards) {
    if (db !== target || currentDbName() !== library) throw new Error('卡片库已切换，请重新选择');
    const pkg = await loadCardPackage(id);
    if (db !== target || currentDbName() !== library) throw new Error('卡片库已切换，请重新选择');
    if (!pkg) throw new Error('找不到「' + name + '」，请重新选择后导出');
    const packed = packCard(pkg, { includeAssets: true });
    bytes += packed.byteLength;
    if (bytes > BATCH_LIMIT) throw new Error('所选卡片合计超过 64 MB，请减少选取数量再导出');
    const base = cardExportName(name);
    let filename = base + '.card.zip';
    for (let i = 2; used.has(filename.toLowerCase()); i += 1) {
      filename = base + ' (' + i + ').card.zip';
    }
    used.add(filename.toLowerCase());
    entries[filename] = packed;
  }
  // 单卡包已经压缩，外层只负责归档。
  return zipSync(entries, { level: 0 });
}
