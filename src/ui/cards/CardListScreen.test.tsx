import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { unzipSync } from 'fflate';
import { unpackCard } from '../../core/cards/package';
import { emptyCardJson } from '../../core/cards/spec';
import { saveCardPackage } from '../../core/storage/cardRepo';
import { db, switchDatabase } from '../../core/storage/db';
import { useData } from '../../state/useData';
import { recordRecentPlay } from '../../state/useRecentPlay';
import CardListScreen from './CardListScreen';
import { downloadBytes } from './fileUtils';

vi.mock('./fileUtils', async (load) => {
  const originals = await load<typeof import('./fileUtils')>();
  return { ...originals, downloadBytes: vi.fn() };
});

let sequence = 0;

async function seedCards() {
  await saveCardPackage({
    json: { ...emptyCardJson('晨潮'), author: 'North Studio', tags: ['旅行'] },
    texts: [], assets: [],
  });
  await saveCardPackage({
    json: { ...emptyCardJson('星桥'), author: '林木', description: '一场仓库探险', tags: ['悬疑'] },
    texts: [], assets: [],
  });
  const [a, b] = await Promise.all([
    db.cards.where('name').equals('晨潮').first(),
    db.cards.where('name').equals('星桥').first(),
  ]);
  await Promise.all([db.cards.update(a!.id, { updatedAt: 1 }), db.cards.update(b!.id, { updatedAt: 2 })]);
  return { a: a!.id, b: b!.id };
}

function names() {
  return within(screen.getByRole('main')).getAllByRole('heading', { level: 2 }).map((node) => node.textContent);
}

beforeEach(async () => {
  await switchDatabase('card-list-ui-test-' + (++sequence));
  vi.clearAllMocks();
  useData.setState({ version: 0, reason: '' });
});
afterEach(() => vi.restoreAllMocks());

describe('Classic 卡片列表', () => {
  it('按卡名、作者、标签和简介实时筛选，并可清除搜寻', async () => {
    await seedCards();
    render(<CardListScreen />);
    await screen.findByRole('heading', { name: '晨潮' });
    const field = screen.getByRole('searchbox', { name: '搜寻卡片' });
    for (const [query, expected] of [[' 星桥 ', '星桥'], ['  NoRtH ', '晨潮'], ['悬疑', '星桥'], ['仓库', '星桥']]) {
      fireEvent.change(field, { target: { value: query } });
      expect(screen.getByText('找到 1 张／共 2 张')).toBeTruthy();
      expect(names()).toEqual([expected]);
    }
    fireEvent.change(field, { target: { value: '不匹配' } });
    expect(screen.getByText('没有符合的卡片')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清除搜寻' }));
    expect(names()).toEqual(['星桥', '晨潮']);
  });

  it('独立自定义顺序支持不拖曳的操作，重开后保留，搜寻时不允许重排', async () => {
    await seedCards();
    const { unmount } = render(<CardListScreen />);
    await screen.findByRole('heading', { name: '星桥' });
    fireEvent.change(screen.getByRole('combobox', { name: '卡片排序' }), { target: { value: 'custom' } });
    fireEvent.click(screen.getByRole('button', { name: '调整顺序' }));
    fireEvent.click(screen.getByRole('button', { name: '上移：晨潮' }));
    expect(names()).toEqual(['晨潮', '星桥']);
    fireEvent.click(screen.getByRole('button', { name: '完成排序' }));
    unmount();
    render(<CardListScreen />);
    await screen.findByRole('heading', { name: '晨潮' });
    await waitFor(() => expect(names()).toEqual(['晨潮', '星桥']));
    fireEvent.change(screen.getByRole('searchbox', { name: '搜寻卡片' }), { target: { value: '晨' } });
    expect((screen.getByRole('button', { name: '调整顺序' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('最近游玩按游玩时间倒序，未玩过的卡保留最近更新顺序，并独立保存自定义排序', async () => {
    const { a, b } = await seedCards();
    for (const [id, updatedAt] of [['远山', 3], ['细雨', 4]] as const) {
      await saveCardPackage({ json: emptyCardJson(id), texts: [], assets: [] });
      const row = await db.cards.where('name').equals(id).first();
      await db.cards.update(row!.id, { updatedAt });
    }
    await db.chats.bulkPut([[a, 'chat_a'], [b, 'chat_b']].map(([cardId, id]) => ({
      id, cardId, title: '对话', vars: {}, promptSnapshot: '', providerId: null, modelPresetId: null,
      currentLeafId: null, createdAt: 1, updatedAt: 1, archived: 0,
    })));
    const { unmount } = render(<CardListScreen />);
    await screen.findByRole('heading', { name: '晨潮' });
    const sort = screen.getByRole('combobox', { name: '卡片排序' }) as HTMLSelectElement;
    await waitFor(() => expect(sort.disabled).toBe(false));
    expect(names()).toEqual(['细雨', '远山', '星桥', '晨潮']);

    fireEvent.change(sort, { target: { value: 'custom' } });
    fireEvent.click(screen.getByRole('button', { name: '调整顺序' }));
    fireEvent.click(screen.getByRole('button', { name: '上移：晨潮' }));
    fireEvent.click(screen.getByRole('button', { name: '完成排序' }));
    expect(names()).toEqual(['细雨', '远山', '晨潮', '星桥']);

    expect(screen.getByRole('option', { name: '最近游玩' })).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: '卡片排序' }), { target: { value: 'play' } });
    expect(screen.queryByRole('button', { name: '调整顺序' })).toBeNull();
    expect(names()).toEqual(['细雨', '远山', '星桥', '晨潮']);
    await act(async () => {
      await recordRecentPlay(b, 'chat_b', 1000);
      await recordRecentPlay(a, 'chat_a', 2000);
    });
    await waitFor(() => expect(names()).toEqual(['晨潮', '星桥', '细雨', '远山']));
    await act(async () => { await recordRecentPlay(b, 'chat_b', 3000); });
    await waitFor(() => expect(names()).toEqual(['星桥', '晨潮', '细雨', '远山']));

    unmount();
    render(<CardListScreen />);
    await screen.findByRole('heading', { name: '晨潮' });
    const reopened = screen.getByRole('combobox', { name: '卡片排序' }) as HTMLSelectElement;
    await waitFor(() => expect(reopened.value).toBe('play'));
    await waitFor(() => expect(names()).toEqual(['星桥', '晨潮', '细雨', '远山']));
    fireEvent.change(reopened, { target: { value: 'custom' } });
    expect(names()).toEqual(['细雨', '远山', '晨潮', '星桥']);
  });

  it('多选只导出选中卡片，每张在总 ZIP 内仍是可单独导入的完整卡片包', async () => {
    await seedCards();
    await saveCardPackage({ json: emptyCardJson('晨潮'), texts: [], assets: [] });
    render(<CardListScreen />);
    await screen.findByRole('heading', { name: '星桥' });
    fireEvent.click(screen.getByRole('button', { name: '选择' }));
    expect(screen.queryByRole('button', { name: '删除卡片' })).toBeNull();
    for (const control of screen.getAllByRole('checkbox', { name: '选择：晨潮' })) fireEvent.click(control);
    expect(screen.getByText('已选 2 张')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '批量导出 ZIP' }));
    await waitFor(() => expect(downloadBytes).toHaveBeenCalledOnce());
    const [bytes, name, mime] = vi.mocked(downloadBytes).mock.calls[0];
    expect(name.endsWith('.zip')).toBe(true);
    expect(mime).toBe('application/zip');
    const entries = unzipSync(bytes);
    expect(Object.keys(entries)).toEqual(['晨潮.card.zip', '晨潮 (2).card.zip']);
    expect(Object.values(entries).map((archive) => unpackCard(archive).json.name)).toEqual(['晨潮', '晨潮']);
    expect(await db.cards.count()).toBe(3);
  });

  it('自定义顺序不会被更新日期挤动，新卡放末尾，另一个资料库仍走最近更新', async () => {
    const { a, b } = await seedCards();
    const current = db.name;
    const view = render(<CardListScreen />);
    await screen.findByRole('heading', { name: '晨潮' });
    const sort = screen.getByRole('combobox', { name: '卡片排序' }) as HTMLSelectElement;
    await waitFor(() => expect(sort.disabled).toBe(false));
    fireEvent.change(sort, { target: { value: 'custom' } });
    fireEvent.click(screen.getByRole('button', { name: '调整顺序' }));
    fireEvent.keyDown(screen.getByRole('button', { name: '拖动排序：晨潮' }), { key: 'ArrowUp' });
    expect(names()).toEqual(['晨潮', '星桥']);
    fireEvent.click(screen.getByRole('button', { name: '完成排序' }));
    await db.cards.update(b, { updatedAt: Date.now() + 1000 });
    await saveCardPackage({ json: emptyCardJson('远山'), texts: [], assets: [] });
    act(() => useData.getState().bump());
    await screen.findByRole('heading', { name: '远山' });
    expect(names()).toEqual(['晨潮', '星桥', '远山']);

    await db.cards.delete(a);
    act(() => useData.getState().bump());
    await waitFor(() => expect(names()).toEqual(['星桥', '远山']));

    await switchDatabase(current + '-other');
    await seedCards();
    act(() => useData.getState().bump());
    await screen.findByRole('heading', { name: '晨潮' });
    expect(names()).toEqual(['星桥', '晨潮']);
    expect((screen.getByRole('combobox', { name: '卡片排序' }) as HTMLSelectElement).value).toBe('recent');
    view.unmount();
  });

  it('全选仅针对当前结果，已隐藏的选择仍计数且可显式清除', async () => {
    await seedCards();
    render(<CardListScreen />);
    await screen.findByRole('heading', { name: '晨潮' });
    fireEvent.click(screen.getByRole('button', { name: '选择' }));
    const field = screen.getByRole('searchbox', { name: '搜寻卡片' });
    fireEvent.change(field, { target: { value: '晨' } });
    fireEvent.click(screen.getByRole('button', { name: '全选可见' }));
    expect(screen.getByText('已选 1 张')).toBeTruthy();
    fireEvent.change(field, { target: { value: '星' } });
    expect(screen.getByText('已选 1 张（1 张不在当前结果）')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清空已选' }));
    expect(screen.getByText('已选 0 张')).toBeTruthy();
  });


  it('单张删除藏在更多操作，拒绝确认时卡和关联对话不变', async () => {
    const { a } = await seedCards();
    await db.chats.put({
      id: 'chat_ui', cardId: a, title: '用例', vars: {}, promptSnapshot: '', providerId: null,
      modelPresetId: null, currentLeafId: null, createdAt: 1, updatedAt: 1, archived: 0,
    });
    render(<CardListScreen />);
    await screen.findByRole('heading', { name: '晨潮' });
    expect(screen.queryByRole('button', { name: '删除卡片' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '更多操作：晨潮' }));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(screen.getByRole('button', { name: '删除卡片' }));
    const dialog = await screen.findByRole('alertdialog', { name: '删除卡片？' });
    expect(dialog.textContent).toMatch(/晨潮[\s\S]*1 个关联对话/);
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(confirm).not.toHaveBeenCalled();
    expect(await db.cards.get(a)).toBeTruthy();
    expect(await db.chats.get('chat_ui')).toBeTruthy();
  });
});
