import { beforeEach, describe, expect, it } from 'vitest';
import { db, switchDatabase } from './db';
import { deleteChatMessages } from './chatImages';
import { summariesForPath } from './memoryStore';
import type { ChatRecord, MemoryRecord, MessageRecord } from './types';
import { copyConversation } from './chatCopies';
import { replyVersions, selectReplyPath } from './replyVersions';
import { exportConversation, importConversation } from './conversationFile';

let seq = 0;
const source: ChatRecord = {
  id: 'chat_original', cardId: 'card_fixture', title: '夜站',
  vars: { choice: '站台', __partialReply: '{"parentId":"u2","raw":"未完成草稿","at":10}' },
  promptSnapshot: '', providerId: null, modelPresetId: null, archived: 0,
  currentLeafId: 'a2', createdAt: 1, updatedAt: 9,
};
const rows: MessageRecord[] = ([
  ['u1', null, 'user', '开门'],
  ['a1', 'u1', 'assistant', '看见灯光'],
  ['u2', 'a1', 'user', '等车'],
  ['a2', 'u2', 'assistant', '末班车到了'],
  ['alt', 'u1', 'assistant', '另一条世界线'],
] as const).map(([id, parentId, role, raw], i) => ({
  id, parentId, role, raw, chatId: source.id, status: 'complete', model: '', tokensIn: 0, tokensOut: 0,
  createdAt: i + 1, ...(id === 'u1' ? { imageAssetIds: ['msgimg_original'] } : {}),
}));
const memory = (id: string, ids: string[], origin: MemoryRecord['origin'], order: number): MemoryRecord => ({
  id, chatId: source.id, tier: 'summary', text: origin === 'deleted' ? '' : id, dateLabel: '',
  sourceMessageId: ids.at(-1)!, fromMessageId: ids[0], toMessageId: ids.at(-1), messageIds: ids,
  messageCount: ids.length, archivedAt: 1, order, origin,
});

beforeEach(async () => {
  await switchDatabase('copy-test-' + ++seq);
  await db.chats.add(source);
  await db.messages.bulkAdd(rows);
  const bytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10).buffer;
  await db.assets.add({ id: 'msgimg_original', bytes, size: bytes.byteLength, mime: 'image/png' });
  await db.memories.bulkAdd([
    memory('discarded_memory', ['u1', 'a1'], 'deleted', 1),
    memory('later_events', ['u2', 'a2'], 'model', 2),
    memory('alt_events', ['u1', 'alt'], 'model', 3),
  ]);
  await db.regexScripts.add({
    id: 'regex_local', chatId: source.id, scope: 'chat', name: '规则', pattern: 'a', flags: '',
    replacement: 'b', target: 'display', order: 0, enabled: true,
  });
});

describe('对话复制', () => {
  it('记住嵌套路线所选的旧回复，拒绝切换到其他轮或过期路径', async () => {
    await db.messages.put({ ...rows[3], id: 'a2-new', raw: '另一个结局', createdAt: 10 });
    const choose = (leaf: string, from: string, to: string) => db.transaction('rw', db.chats, db.messages, db.syncState,
      () => selectReplyPath(db, source.id, leaf, from, to));
    expect(await replyVersions(db, source.id, 'u2')).toEqual(['a2', 'a2-new']);
    await expect(choose('a2', 'a1', 'a2-new')).rejects.toThrow('同一轮');
    expect((await choose('a2', 'a1', 'alt')).map((m) => m.id)).toEqual(['u1', 'alt']);
    await expect(choose('a2', 'a1', 'alt')).rejects.toThrow('对话已改变');
    expect((await choose('alt', 'alt', 'a1')).at(-1)?.id).toBe('a2');
    expect((await choose('a2', 'a2', 'a2-new')).at(-1)?.id).toBe('a2-new');
    await choose('a2-new', 'a1', 'alt');
    expect((await choose('alt', 'alt', 'a1')).at(-1)?.id).toBe('a2-new');
    expect(await db.messages.count()).toBe(6);
  });
  it('复制完整消息树和设置，新 ID 隔离父子、摘要和拥有者；删除原消息后副本的图片还在', async () => {
    const copy = await copyConversation(source.id);
    const messages = await db.messages.where('chatId').equals(copy.id).sortBy('createdAt');
    const idByOriginal = Object.fromEntries(rows.map((m, i) => [m.id, messages[i].id]));
    expect(copy.title).toBe('夜站 · 副本');
    expect(copy.vars).toEqual({ choice: '站台' });
    expect(copy.currentLeafId).toBe(idByOriginal.a2);
    expect(messages.map((m) => m.raw)).toEqual(rows.map((m) => m.raw));
    expect(messages.map((m) => m.parentId)).toEqual(rows.map((m) => m.parentId && idByOriginal[m.parentId]));
    expect(messages.every((m) => !rows.some((x) => x.id === m.id))).toBe(true);
    expect(await db.chats.get(source.id)).toEqual(source);
    expect(await db.regexScripts.where('chatId').equals(copy.id).count()).toBe(1);
    const memories = await db.memories.where('chatId').equals(copy.id).sortBy('order');
    expect(memories.map((m) => m.messageIds)).toEqual([['u1','a1'],['u2','a2'],['u1','alt']]
      .map((group) => group.map((id) => idByOriginal[id])));
    const copyAsset = messages[0].imageAssetIds![0];
    expect(copyAsset).not.toBe('msgimg_original');
    await deleteChatMessages(rows);
    expect(await db.assets.get('msgimg_original')).toBeUndefined();
    expect((await db.assets.get(copyAsset))?.bytes).toEqual(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10).buffer);
  });

  it('分支只复制选中消息及其祖先，保留删除标记，不带子孙或另一条分支的摘要', async () => {
    const branch = await copyConversation(source.id, 'a1');
    const messages = await db.messages.where('chatId').equals(branch.id).sortBy('createdAt');
    expect(branch.title).toBe('夜站 · 分支');
    expect(messages.map((m) => m.raw)).toEqual(['开门', '看见灯光']);
    expect(branch.currentLeafId).toBe(messages[1].id);
    expect(messages[1].parentId).toBe(messages[0].id);
    const memories = await db.memories.where('chatId').equals(branch.id).toArray();
    expect(memories).toHaveLength(1);
    expect(summariesForPath(memories, messages)[0]?.origin).toBe('deleted');
    expect(await db.chats.get(source.id)).toEqual(source);
  });

  it('素材尚未下载时不创建半份副本，也不删除原引用', async () => {
    await db.assets.delete('msgimg_original');
    await expect(copyConversation(source.id)).rejects.toThrow(/图片.*同步/);
    expect(await db.chats.count()).toBe(1);
    expect(await db.messages.count()).toBe(rows.length);
    expect((await db.messages.get('u1'))?.imageAssetIds).toEqual(['msgimg_original']);
    await expect(copyConversation(source.id, 'foreign')).rejects.toThrow(/找不到/);
    expect(await db.chats.count()).toBe(1);
  });

  it('单个备份跨卡片导入为新对话，保留消息树、摘要与图片，不导出密钥或未完成草稿', async () => {
    await db.cards.add({ id: 'target_card', name: '另一张卡', description: '', author: '', version: '', tags: [],
      source: 'local', spec: '', createdAt: 1, updatedAt: 1 });
    await db.providers.add({ id: 'private_1', label: '私有服务商', baseUrl: 'https://example.invalid', protocol: 'openai',
      apiKey: 'key_fixture_DoNotExport', extraHeaders: { test: 'header_fixture_DoNotExport' }, createdAt: 1 });
    const file = await exportConversation(source.id);
    const serialized = new TextDecoder().decode(file.bytes);
    expect(serialized).not.toMatch(/DoNotExport|未完成草稿/);
    const imported = await importConversation(file.bytes, 'target_card');
    expect(imported.cardId).toBe('target_card');
    expect(imported.id).not.toBe(source.id);
    const messages = await db.messages.where('chatId').equals(imported.id).sortBy('createdAt');
    expect(messages.map((m) => m.raw)).toEqual(rows.map((m) => m.raw));
    expect((await db.assets.get(messages[0].imageAssetIds![0]))?.bytes)
      .toEqual((await db.assets.get('msgimg_original'))?.bytes);
    expect(await db.memories.where('chatId').equals(imported.id).count()).toBe(3);
    const malformed = JSON.parse(serialized);
    malformed.images = [];
    await expect(importConversation(new TextEncoder().encode(JSON.stringify(malformed)), 'target_card')).rejects.toThrow(/缺少聊天图片/);
    malformed.messages[0].parentId = 'a1';
    await expect(importConversation(new TextEncoder().encode(JSON.stringify(malformed)), 'target_card')).rejects.toThrow(/循环/);
    expect(await db.chats.count()).toBe(2);
  });
});
