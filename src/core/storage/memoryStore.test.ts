import { describe, it, expect, beforeEach } from 'vitest';
import { db } from './db';
import {
  addSummary, deleteSummary, listSummaries, summariesForPath, toSummaryItems, trimSummaries, updateSummaryText,
} from './memoryStore';
import { SUMMARY_KEEP } from './types';

beforeEach(async () => {
  await db.memories.clear();
});

const add = (i: number) => addSummary({
  chatId: 'c1',
  userText: `用户${i}`,
  assistantText: `叙事${i}`,
  text: `[用户] 用户${i}\n[叙事] 叙事${i}`,
  dateLabel: `10-${String(i).padStart(2, '0')}`,
  origin: 'model',
  fromMessageId: `m${i}`,
  toMessageId: `m${i}`,
  messageCount: 1,
});

const pathOf = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `m${i + 1}` }));

describe('摘要库', () => {
  it('写入后按 order 升序读回，且能转成注入用的 SummaryItem', async () => {
    await add(1);
    await add(2);
    const list = await listSummaries('c1');
    expect(list).toHaveLength(2);
    expect(list[0].dateLabel).toBe('10-01');
    expect(list[0].tier).toBe('summary');

    const items = toSummaryItems(list);
    expect(items[0].userText).toBe('用户1');
    expect(items[0].assistantText).toBe('叙事1');
    expect(items[0].text).toContain('[叙事] 叙事1');
  });

  it('上限内不合并', async () => {
    for (let i = 1; i <= SUMMARY_KEEP; i += 1) await add(i);
    const r = await trimSummaries('c1', pathOf(SUMMARY_KEEP));
    expect(r.merged).toBe(0);
    expect(await listSummaries('c1')).toHaveLength(SUMMARY_KEEP);
  });

  it('超过原上限时保留原摘要，避免删除其他分支共享的人工修改', async () => {
    for (let i = 1; i <= SUMMARY_KEEP + 1; i += 1) await add(i);

    const r = await trimSummaries('c1', pathOf(SUMMARY_KEEP + 1));

    expect(r.merged).toBe(0);
    const list = await listSummaries('c1');
    expect(list).toHaveLength(SUMMARY_KEEP + 1);
    expect(list[0].userText).toBe('用户1');
    expect(list.at(-1)?.userText).toBe(`用户${SUMMARY_KEEP + 1}`);
  });

  it('addSummary 的 maxChars：攒够 N 对合成一条时按 N 放大上限', async () => {
    const long = '甲'.repeat(700);
    const row = await addSummary({
      chatId: 'c1', text: long, userText: long, assistantText: long,
      dateLabel: '10-01', origin: 'model', maxChars: 600,
    });
    expect(row.text.length).toBe(601); // 600 + 省略号
    expect(row.userText!.length).toBe(601);
  });

  it('大量摘要不会被合成超限单条或截断', async () => {
    for (let i = 1; i <= SUMMARY_KEEP + 1; i += 1) {
      await addSummary({
        chatId: 'c1',
        userText: '用户' + i + '：' + '甲'.repeat(30),
        assistantText: '叙事' + i + '：' + '乙'.repeat(30),
        text: '[用户] ' + '甲'.repeat(30) + '\n[叙事] ' + '乙'.repeat(30),
        dateLabel: '10-' + String(i).padStart(2, '0'),
        origin: 'model',
        fromMessageId: `m${i}`, toMessageId: `m${i}`, messageCount: 1,
      });
    }
    await trimSummaries('c1', pathOf(SUMMARY_KEEP + 1));
    const rows = await listSummaries('c1');
    expect(rows).toHaveLength(SUMMARY_KEEP + 1);
    expect(rows[0].userText).toContain('用户1');
    expect(rows.at(-1)?.userText).toContain(`用户${SUMMARY_KEEP + 1}`);
  });

  it('超过原上限时不会合并并删除其他世界线的摘要', async () => {
    const path = Array.from({ length: SUMMARY_KEEP + 1 }, (_, i) => ({ id: `m${i + 1}` }));
    for (let i = 1; i <= SUMMARY_KEEP + 1; i += 1) {
      await addSummary({ chatId: 'c1', text: `当前${i}`, dateLabel: '10-01', origin: 'model',
        fromMessageId: `m${i}`, toMessageId: `m${i}`, messageCount: 1 });
      if (i === 1) await addSummary({ chatId: 'c1', text: '另一世界线', dateLabel: '10-01', origin: 'model',
        fromMessageId: 'other', toMessageId: 'other', messageCount: 1 });
    }
    await trimSummaries('c1', path);
    const rows = await listSummaries('c1');
    expect(rows.some((r) => r.origin === 'merged')).toBe(false);
    expect(summariesForPath(rows, path).some((r) => r.text === '另一世界线')).toBe(false);
    expect(rows.some((r) => r.text === '另一世界线')).toBe(true);
  });

  it('另一条分支共享的人工编辑摘要在整理后仍可用', async () => {
    for (let i = 1; i <= SUMMARY_KEEP + 1; i += 1) await add(i);
    const first = (await listSummaries('c1'))[0];
    await updateSummaryText(first.id, '用户手动修正的共同记忆', '用户手动修正的共同记忆', '');
    await trimSummaries('c1', pathOf(SUMMARY_KEEP + 1));
    const otherBranch = [...pathOf(5), { id: 'other-branch' }];
    const selected = summariesForPath(await listSummaries('c1'), otherBranch);
    expect(selected.some((s) => s.text === '用户手动修正的共同记忆')).toBe(true);
  });

  it('可以手动改与删（AI 压歪了还能救）', async () => {
    const row = await add(1);
    await updateSummaryText(row.id, '[用户] 改过的用户段\n[叙事] 改过的叙事段', '改过的用户段', '改过的叙事段');
    const after = (await listSummaries('c1'))[0];
    expect(after.userText).toBe('改过的用户段');

    await deleteSummary(row.id);
    expect(await listSummaries('c1')).toHaveLength(0);
  });

  it('整段修改不静默截断，也不能覆盖删除标记', async () => {
    const row = await add(1);
    await expect(updateSummaryText(row.id, ' ')).rejects.toThrow('不能为空');
    await expect(updateSummaryText(row.id, '甲'.repeat(3000))).rejects.toThrow('过长');
    expect((await db.memories.get(row.id))?.text).toBe(row.text);
    await deleteSummary(row.id);
    await expect(updateSummaryText(row.id, '过期的修改')).rejects.toThrow('已不存在');
    expect(await db.memories.get(row.id)).toMatchObject({ origin: 'deleted', text: '' });
  });

  it('不同会话的摘要互不影响', async () => {
    await add(1);
    await addSummary({ chatId: 'c2', text: 'x', dateLabel: '10-01', origin: 'model' });
    expect(await listSummaries('c1')).toHaveLength(1);
    expect(await listSummaries('c2')).toHaveLength(1);
  });
});
