import { describe, it, expect, beforeEach } from 'vitest';
import { switchDatabase } from '../storage/db';
import { installSyncTap, applyWithoutOutbox, pendingCount, takeOutbox, clearOutbox } from './outbox';

beforeEach(async () => {
  const name = `outbox-test-${Math.random().toString(36).slice(2)}`;
  const target = await switchDatabase(name);
  // 正常情況下 onDatabaseCreated 已經在建立時掛好；這裡再叫一次是為了證明「重複安裝無害」。
  await installSyncTap(target);
});

describe('outbox 收斂點', () => {
  it('未发出的图文草稿不进同步、素材库或全量备份，切换账号保持隔离', async () => {
    const { db } = await import('../storage/db');
    const { exportAll } = await import('../storage/backup');
    const { useComposer } = await import('../../state/useComposer');
    useComposer.getState().setText('local-chat', 'draft-only-f77');
    useComposer.getState().setImages('local-chat', [{ mime: 'image/png', bytes: new ArrayBuffer(12) }]);
    expect(await db.localDrafts.count()).toBe(2);
    expect(await pendingCount()).toBe(0);
    expect(await db.assets.count()).toBe(0);
    const backup = new TextDecoder().decode(await exportAll());
    expect(backup).not.toContain('draft-only-f77');
    expect(backup).not.toContain('localDrafts');
    useComposer.setState({ texts: {}, images: {} });
    await switchDatabase(db.name + '-other');
    await useComposer.getState().load('local-chat');
    expect(useComposer.getState().texts['local-chat']).toBeUndefined();
    expect(useComposer.getState().images['local-chat']).toBeUndefined();
  });
  it('任何寫入都會留下一筆待推送', async () => {
    const { db } = await import('../storage/db');
    await db.chats.put({
      id: 'chat_1', cardId: 'card_1', title: 't', vars: {}, promptSnapshot: '',
      providerId: null, modelPresetId: null, currentLeafId: null, createdAt: 1, updatedAt: 1, archived: 0,
    });
    expect(await pendingCount()).toBe(1);
  });

  it('浏览器没有 randomUUID 时仍可本机写入，并区分同一笔连续编辑', async () => {
    const { db } = await import('../storage/db');
    const previous = Object.getOwnPropertyDescriptor(crypto, 'randomUUID');
    Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true });
    try {
      await db.settings.put({ key: 'offline', value: '1' });
      const first = (await takeOutbox(1))[0];
      await db.settings.put({ key: 'offline', value: '2' });
      const next = (await takeOutbox(1))[0];
      expect(first.changeId).toBeTruthy();
      expect(next.changeId).not.toBe(first.changeId);
      expect((await db.settings.get('offline'))?.value).toBe('2');
    } finally {
      if (previous) Object.defineProperty(crypto, 'randomUUID', previous);
      else Reflect.deleteProperty(crypto, 'randomUUID');
    }
  });

  it('同一筆改兩次只留一筆（[kind+id] 主鍵去重）', async () => {
    const { db } = await import('../storage/db');
    await db.settings.put({ key: 'fontSize', value: '16' });
    await db.settings.put({ key: 'fontSize', value: '18' });
    expect(await pendingCount()).toBe(1);
  });

  it('刪除會留下墓碑標記', async () => {
    const { db } = await import('../storage/db');
    await db.settings.put({ key: 'k', value: 'v' });
    await db.settings.delete('k');
    const items = await takeOutbox(10);
    expect(items).toHaveLength(1);
    expect(items[0].deleted).toBe(1);
  });

  it('bulkPut 會逐筆進 outbox', async () => {
    const { db } = await import('../storage/db');
    await db.messages.bulkPut([
      { id: 'm1', chatId: 'c1', parentId: null, role: 'user', raw: 'a', status: 'complete', tokensIn: 0, tokensOut: 0, model: '', createdAt: 1 },
      { id: 'm2', chatId: 'c1', parentId: 'm1', role: 'assistant', raw: 'b', status: 'complete', tokensIn: 0, tokensOut: 0, model: '', createdAt: 2 },
    ]);
    expect(await pendingCount()).toBe(2);
  });

  it('同步層自己套用遠端資料時不會回灌 outbox（不會無限迴圈）', async () => {
    const { db } = await import('../storage/db');
    await applyWithoutOutbox(db, ['settings'], () => db.settings.put({ key: 'fromServer', value: '1' }));
    expect(await pendingCount()).toBe(0);
  });

  it('本地專用表不會被攔截', async () => {
    const { db } = await import('../storage/db');
    await db.syncState.put({ key: 'cursor', value: '5' });
    expect(await pendingCount()).toBe(0);
  });

  it('clearOutbox 只清掉已推送的那些', async () => {
    const { db } = await import('../storage/db');
    await db.settings.put({ key: 'a', value: '1' });
    await db.settings.put({ key: 'b', value: '2' });
    const items = await takeOutbox(1);
    await clearOutbox(items);
    expect(await pendingCount()).toBe(1);
  });
});
