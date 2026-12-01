import { afterEach, describe, expect, it } from 'vitest';
import { switchDatabase, DEFAULT_DB_NAME, db } from '../core/storage/db';
import { saveCardPackage } from '../core/storage/cardRepo';
import { emptyCardJson } from '../core/cards/spec';
import { useSession } from './useSession';
import { readRecentPlays } from './useRecentPlay';

async function card(name: string) {
  return saveCardPackage({ json: emptyCardJson(name), texts: [], assets: [] });
}
async function setup() {
  await switchDatabase('recent-play-' + crypto.randomUUID());
  useSession.getState().reset();
}
afterEach(async () => {
  useSession.getState().reset();
  await switchDatabase(DEFAULT_DB_NAME);
});
describe('恢复最近游玩', () => {
  it('重开后恢复实际打开的卡和对话，不使用最近编辑的，也不发送消息', async () => {
    await setup();
    const first = await card('旧卡');
    const newer = await card('最近编辑的卡');
    await useSession.getState().openCard(first);
    const exact = useSession.getState().chatId!;
    await useSession.getState().newChat();
    const other = useSession.getState().chatId!;
    await useSession.getState().openCard(newer);
    await useSession.getState().openChat(exact);
    await db.chats.update(other, { updatedAt: Date.now() + 10000 });
    await db.cards.update(newer, { updatedAt: Date.now() + 10000 });

    useSession.getState().reset();
    await useSession.getState().init();

    expect(useSession.getState().cardId).toBe(first);
    expect(useSession.getState().chatId).toBe(exact);
    expect((await readRecentPlays())[first].chatId).toBe(exact);
    expect(await db.messages.count()).toBe(0);
    // Re-entering from "开始游玩" also uses that card's last opened conversation.
    await useSession.getState().openCard(first);
    expect(useSession.getState().chatId).toBe(exact);
  });

  it('旧装置没有游玩记录时按现存最新对话恢复；遗失的一对不会复活', async () => {
    await setup();
    const first = await card('有对话的卡');
    const newer = await card('更新过的卡');
    await useSession.getState().openCard(first);
    const wanted = useSession.getState().chatId!;
    await useSession.getState().openCard(newer);
    const deleted = useSession.getState().chatId!;
    await db.syncState.clear();
    await db.chats.delete(deleted);
    useSession.getState().reset();
    await useSession.getState().init();
    expect(useSession.getState().chatId).toBe(wanted);
    expect(await db.chats.count()).toBe(1);
  });
});
