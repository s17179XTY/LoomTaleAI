import { useEffect, useState } from 'react';
import { liveQuery } from 'dexie';
import { db, type DshDB } from '../core/storage/db';
import { useData } from './useData';

export interface RecentVisit { chatId: string; playedAt: number }
export type RecentVisits = Readonly<Record<string, RecentVisit>>;
const PREFIX = 'ui:recent-play:';
const LAST_CLOCK = 'ui:recent-play-clock';
const EMPTY: RecentVisits = Object.freeze(Object.create(null));

export async function readRecentPlays(target: DshDB = db): Promise<RecentVisits> {
  const visits: Record<string, RecentVisit> = Object.create(null);
  for (const row of await target.syncState.where('key').startsWith(PREFIX).toArray()) {
    try {
      const value: unknown = JSON.parse(row.value);
      if (typeof value !== 'object' || value === null) continue;
      const { chatId, playedAt } = value as Partial<RecentVisit>;
      if (typeof chatId === 'string' && chatId && typeof playedAt === 'number' && Number.isFinite(playedAt)) {
        visits[row.key.slice(PREFIX.length)] = { chatId, playedAt };
      }
    } catch { /* 单条异常记录不阻止恢复其他会话。 */ }
  }
  return visits;
}

/** Account-local UI state: never touches the chat's sync revision or updatedAt. */
export async function recordRecentPlay(
  cardId: string, chatId: string, playedAt?: number, target: DshDB = db,
): Promise<void> {
  if (target !== db) return;
  try {
    await target.transaction('rw', target.syncState, async () => {
      const previous = Number((await target.syncState.get(LAST_CLOCK))?.value ?? 0);
      const time = playedAt ?? Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0);
      if (!Number.isFinite(time)) return;
      await target.syncState.bulkPut([
        { key: PREFIX + cardId, value: JSON.stringify({ chatId, playedAt: time }) },
        { key: LAST_CLOCK, value: String(Math.max(Number.isFinite(previous) ? previous : 0, time)) },
      ]);
    });
  } catch { /* 资料仍可游玩，偏好写入失败不阻止打开。 */ }
}

export function useRecentPlay(): { visits: RecentVisits } {
  // Account switches replace the live database and publish a data version.
  const version = useData((state) => state.version);
  const target = db;
  const [loaded, setLoaded] = useState<{ target: DshDB; visits: RecentVisits }>();
  useEffect(() => {
    const observation = liveQuery(() => readRecentPlays(target)).subscribe({
      next: (visits) => setLoaded({ target, visits }),
      error: () => setLoaded({ target, visits: EMPTY }),
    });
    return () => observation.unsubscribe();
  }, [target, version]);
  return { visits: loaded?.target === target ? loaded.visits : EMPTY };
}
