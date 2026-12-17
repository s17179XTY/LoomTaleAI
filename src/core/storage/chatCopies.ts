import { db, newId, type DshDB } from './db';
import { CHAT_IMAGE_ASSET_PREFIX } from './chatImages';
import { summariesForPath } from './memoryStore';
import type { AssetRecord, ChatRecord, ConfigRecord, MemoryRecord, MessageRecord, RegexScriptRecord } from './types';

export const PARTIAL_REPLY_KEY = '__partialReply';

export interface ConversationSnapshot {
  chat: ChatRecord;
  messages: MessageRecord[];
  memories: MemoryRecord[];
  rules: RegexScriptRecord[];
  configs: ConfigRecord[];
}

export function readMessagePath(byId: ReadonlyMap<string, MessageRecord>, leaf: string | null): MessageRecord[] {
  const path: MessageRecord[] = [];
  const seen = new Set<string>();
  for (let id = leaf; id !== null;) {
    const row = byId.get(id);
    if (!row || seen.has(id)) throw new Error('找不到完整的消息路径，请先核对对话是否已同步。');
    path.push(row);
    seen.add(id);
    id = row.parentId;
  }
  return path.reverse();
}

/** Verify the current leaf and every alternative; no copied row can point outside its tree. */
export function checkConversation({ chat, messages }: ConversationSnapshot): void {
  const byId = new Map(messages.map((row) => [row.id, row]));
  if (byId.size !== messages.length || (chat.currentLeafId !== null && !byId.has(chat.currentLeafId))) {
    throw new Error('找不到完整的消息路径，请先核对对话是否已同步。');
  }
  const done = new Set<string>();
  for (const row of messages) {
    const path = new Set<string>();
    for (let id: string | null = row.id; id !== null && !done.has(id);) {
      const message = byId.get(id);
      if (!message || path.has(id)) throw new Error('对话内有缺失或循环的消息引用。');
      path.add(id);
      id = message.parentId;
    }
    for (const id of path) done.add(id);
  }
}

export async function readConversation(target: DshDB, chatId: string): Promise<ConversationSnapshot> {
  const chat = await target.chats.get(chatId);
  if (!chat) throw new Error('找不到这段对话。');
  const [messages, memories, rules, configs] = await Promise.all([
    target.messages.where('chatId').equals(chatId).toArray(),
    target.memories.where('chatId').equals(chatId).toArray(),
    target.regexScripts.where('chatId').equals(chatId).filter((r) => r.scope === 'chat').toArray(),
    target.configs.where('refId').equals(chatId).filter((c) => c.scope === 'chat').toArray(),
  ]);
  return { chat, messages, memories, rules, configs };
}

/** Called inside one read/write transaction; callers can never leave half a copy. */
export async function insertConversation(
  target: DshDB,
  snapshot: ConversationSnapshot,
  cardId: string,
  title: string,
  readAsset: (id: string) => AssetRecord | undefined | Promise<AssetRecord | undefined>,
): Promise<ChatRecord> {
  checkConversation(snapshot);
  const { chat: source, messages, memories, rules, configs } = snapshot;
  const chatId = newId('chat_');
  const now = Date.now();
  const lookup = new Map(messages.map((row) => [row.id, newId('m_')]));
  const vars = { ...source.vars };
  delete vars[PARTIAL_REPLY_KEY]; // Do not resume a private, transient draft from the original.
  const chat: ChatRecord = {
    ...source, vars, id: chatId, cardId, title, archived: 0,
    currentLeafId: source.currentLeafId === null ? null : lookup.get(source.currentLeafId)!,
    createdAt: now, updatedAt: now,
  };

  const copiedMessages: MessageRecord[] = [];
  for (const row of messages) {
    const copied: MessageRecord = {
      ...row, id: lookup.get(row.id)!, chatId,
      parentId: row.parentId === null ? null : lookup.get(row.parentId)!,
      status: row.status === 'streaming' ? 'incomplete' : row.status,
    };
    if (row.imageAssetIds?.length) {
      copied.imageAssetIds = [];
      for (const sourceId of row.imageAssetIds) {
        const asset = await readAsset(sourceId);
        if (!asset?.bytes?.byteLength) throw new Error('有聊天图片尚未下载，请先同步图片再试。');
        const id = newId(CHAT_IMAGE_ASSET_PREFIX);
        await target.assets.add({ id, mime: asset.mime, size: asset.bytes.byteLength, bytes: asset.bytes });
        copied.imageAssetIds.push(id);
      }
    }
    copiedMessages.push(copied);
  }

  const copiedMemories = memories.flatMap((row) => {
    const refs = [row.fromMessageId, row.toMessageId, ...(row.messageIds ?? [])];
    if (refs.some((id) => id !== undefined && !lookup.has(id))) return [];
    return [{
      ...row, id: newId('sum_'), chatId,
      sourceMessageId: row.sourceMessageId ? lookup.get(row.sourceMessageId) ?? null : null,
      fromMessageId: row.fromMessageId ? lookup.get(row.fromMessageId) : undefined,
      toMessageId: row.toMessageId ? lookup.get(row.toMessageId) : undefined,
      messageIds: row.messageIds?.map((id) => lookup.get(id)!),
    }];
  });

  await target.chats.add(chat);
  await target.messages.bulkAdd(copiedMessages);
  await target.memories.bulkAdd(copiedMemories);
  await target.regexScripts.bulkAdd(rules.map((r) => ({ ...r, id: newId('rx_'), chatId })));
  await target.configs.bulkAdd(configs.map((c) => ({ ...c, id: newId('cfg_'), refId: chatId })));
  return chat;
}

export function copyConversation(chatId: string, through?: string, target = db): Promise<ChatRecord> {
  return target.transaction('rw', [
    target.chats, target.messages, target.memories, target.assets, target.regexScripts, target.configs,
  ], async () => {
    const snapshot = await readConversation(target, chatId);
    if (through !== undefined) {
      const path = readMessagePath(new Map(snapshot.messages.map((m) => [m.id, m])), through);
      snapshot.chat = { ...snapshot.chat, currentLeafId: through };
      snapshot.messages = path;
      snapshot.memories = summariesForPath(snapshot.memories.filter((r) => r.tier === 'summary'), path);
    }
    const title = snapshot.chat.title + (through === undefined ? ' · 副本' : ' · 分支');
    return insertConversation(target, snapshot, snapshot.chat.cardId, title, (id) => target.assets.get(id));
  });
}
