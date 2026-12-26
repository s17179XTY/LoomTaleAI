import type { DshDB } from './db';
import type { MessageRecord } from './types';
import { readMessagePath } from './chatCopies';

const compare = (a: MessageRecord, b: MessageRecord) =>
  a.createdAt - b.createdAt || a.id.localeCompare(b.id);

export async function replyVersions(target: DshDB, chatId: string, userId: string) {
  const rows = await target.messages.where('parentId').equals(userId).toArray();
  return rows.filter((m) => m.chatId === chatId && m.role === 'assistant').sort(compare).map((m) => m.id);
}

function routeKey(chatId: string, replyId: string) {
  return 'ui:reply-route:' + JSON.stringify([chatId, replyId]);
}

// 记住离开这一版时读到的末端，避免切回来时跳到另一条嵌套路线。只保存本机 ID。
export async function rememberRoute(target: DshDB, reply: MessageRecord, leaf: string) {
  await target.syncState.put({ key: routeKey(reply.chatId, reply.id), value: leaf });
}

/** 在调用方的事务内核对路径。没有本机记录的旧对话，默认接到该版本最近的后续。 */
export async function selectReplyPath(
  target: DshDB, chatId: string, currentLeaf: string, from: string, to: string,
): Promise<MessageRecord[]> {
  const chat = await target.chats.get(chatId);
  if (!chat || chat.currentLeafId !== currentLeaf) throw new Error('对话已改变，请重新打开后再试。');
  const rows = await target.messages.where('chatId').equals(chatId).toArray();
  const byId = new Map(rows.map((m) => [m.id, m]));
  const source = byId.get(from);
  const reply = byId.get(to);
  if (!source || !reply || from === to || source.role !== 'assistant' || reply.role !== 'assistant'
      || !source.parentId || source.parentId !== reply.parentId || byId.get(source.parentId)?.role !== 'user'
      || !readMessagePath(byId, currentLeaf).some((m) => m.id === from)) {
    throw new Error('这两个回复不属于同一轮。');
  }
  const children = new Map<string, MessageRecord[]>();
  for (const row of rows) {
    if (!row.parentId) continue;
    const list = children.get(row.parentId) ?? [];
    list.push(row);
    children.set(row.parentId, list);
  }
  const remembered = (await target.syncState.get(routeKey(chatId, to)))?.value;
  const pending = [reply];
  const visited = new Set<string>();
  let leaf: MessageRecord | undefined;
  while (pending.length) {
    const row = pending.pop()!;
    if (visited.has(row.id)) throw new Error('消息路径异常，无法切换版本。');
    visited.add(row.id);
    const next = children.get(row.id);
    if (next) pending.push(...next);
    else if (row.id === remembered) { leaf = row; break; }
    else if (!leaf || compare(row, leaf) > 0) leaf = row;
  }
  if (!leaf) throw new Error('找不到这个版本的后续。');
  const messages = readMessagePath(byId, leaf.id);
  await rememberRoute(target, source, currentLeaf);
  await target.chats.update(chatId, { currentLeafId: leaf.id, updatedAt: Date.now() });
  return messages;
}
