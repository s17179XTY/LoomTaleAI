import type { ChatRecord } from '../../core/storage/types';
import type { DshDB } from '../../core/storage/db';

function key(cardId: string) {
  return 'ui:chat-order:' + cardId;
}

export async function readChatOrder(target: DshDB, cardId: string): Promise<string[]> {
  try {
    const value: unknown = JSON.parse((await target.syncState.get(key(cardId)))?.value ?? '[]');
    return Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string'))] : [];
  } catch {
    return [];
  }
}

/** Like recent play, use the account-local table outside the sync outbox and backups. */
export async function saveChatOrder(target: DshDB, cardId: string, ids: string[]): Promise<void> {
  await target.syncState.put({ key: key(cardId), value: JSON.stringify(ids) });
}

export function orderChats(chats: readonly ChatRecord[], manual: readonly string[]): ChatRecord[] {
  const byId = new Map(chats.map((c) => [c.id, c]));
  const pinned = manual.flatMap((id) => {
    const chat = byId.get(id);
    byId.delete(id);
    return chat ? [chat] : [];
  });
  return [...Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt), ...pinned];
}

export function moveChat(ids: string[], source: string, target: string): string[] {
  const from = ids.indexOf(source);
  const to = ids.indexOf(target);
  if (from < 0 || to < 0 || from === to) return ids;
  const next = [...ids];
  next.splice(from, 1);
  next.splice(to, 0, source);
  return next;
}
