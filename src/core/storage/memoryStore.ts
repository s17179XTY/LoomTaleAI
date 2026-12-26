import { db, newId } from './db';
import type { MemoryOrigin, MemoryRecord } from './types';
import { SUMMARY_MERGE_BATCH, SUMMARY_MAX_CHARS } from './types';
import type { MemoryItem, SummaryItem } from '../assembler/types';
import type { ExtractedMemory } from '../render/extract';

/** 本地合并后的条目的字数上限：合并是「唯一的历史载体」，宁长勿丢，不能按单对的 200 字截断 */
const MERGED_MAX_CHARS = SUMMARY_MAX_CHARS * SUMMARY_MERGE_BATCH;

/** 会话里所有记忆条目（含迁移前的旧数据），按 order 升序 */
export async function listMemories(chatId: string): Promise<MemoryRecord[]> {
  const all = await db.memories.where('chatId').equals(chatId).toArray();
  return all.sort((a, b) => a.order - b.order);
}

/** 摘要库条目（旧版的 recent/permanent 不算），按时间（order）升序：注入时也是这个方向 */
export async function listSummaries(chatId: string): Promise<MemoryRecord[]> {
  return (await listSummaryCoverage(chatId)).filter((r) => r.origin !== 'deleted');
}

/** 删除标记保留覆盖范围，避免用户主动遗忘的内容被自动重新摘要。 */
export async function listSummaryCoverage(chatId: string): Promise<MemoryRecord[]> {
  const all = await db.memories.where('chatId').equals(chatId).toArray();
  return all.filter((r) => r.tier === 'summary').sort((a, b) => a.order - b.order);
}

/** 只接受可证明完整属于当前消息路径的摘要；旧数据仍留在库中。 */
export function summariesForPath(records: MemoryRecord[], path: { id: string }[]): MemoryRecord[] {
  const index = new Map(path.map((m, i) => [m.id, i]));
  const eligible = records.filter((row) => {
    if (!row.fromMessageId || !row.toMessageId) return false;
    const start = index.get(row.fromMessageId);
    const end = index.get(row.toMessageId);
    if (start === undefined || end === undefined || end < start) return false;
    if (row.messageCount !== undefined && row.messageCount !== end - start + 1) return false;
    // 旧版合并可能已混入别的分支，无法仅靠首尾证明安全。
    if (row.origin === 'merged' && !row.messageIds) return false;
    if (row.messageIds && (row.messageIds.length !== end - start + 1
      || row.messageIds.some((id, i) => path[start + i].id !== id))) return false;
    return true;
  }).sort((a, b) => (index.get(a.fromMessageId!) ?? 0) - (index.get(b.fromMessageId!) ?? 0));
  const selected: MemoryRecord[] = [];
  let covered = -1;
  for (const row of eligible) {
    const start = index.get(row.fromMessageId!)!;
    if (start <= covered) continue;
    selected.push(row);
    covered = index.get(row.toMessageId!)!;
  }
  return selected;
}

export function toSummaryItems(records: MemoryRecord[]): SummaryItem[] {
  return records
    .filter((r) => r.tier === 'summary' && r.origin !== 'deleted')
    .map((r) => ({
      id: r.id,
      text: r.text,
      userText: r.userText,
      assistantText: r.assistantText,
      dateLabel: r.dateLabel,
      rangeLabel: r.rangeLabel,
    }));
}

export interface AddSummaryInput {
  chatId: string;
  text: string;
  dateLabel: string;
  userText?: string;
  assistantText?: string;
  fromMessageId?: string;
  toMessageId?: string;
  messageCount?: number;
  messageIds?: string[];
  rangeLabel?: string;
  origin: MemoryOrigin;
  order?: number;
  /** 这一条的文本上限：攒够 N 对合成一条时要按 N 放大（默认按单对 200 字） */
  maxChars?: number;
}

function clip(text: string, maxChars: number = SUMMARY_MAX_CHARS): string {
  return text.length > maxChars ? text.slice(0, maxChars) + '…' : text;
}

export async function addSummary(input: AddSummaryInput): Promise<MemoryRecord> {
  const existing = await listSummaryCoverage(input.chatId);
  const order = input.order ?? existing.reduce((max, r) => Math.max(max, r.order), 0) + 1;
  const row: MemoryRecord = {
    id: newId('sum_'),
    chatId: input.chatId,
    tier: 'summary',
    text: clip(input.text, input.maxChars),
    userText: input.userText ? clip(input.userText, input.maxChars) : undefined,
    assistantText: input.assistantText ? clip(input.assistantText, input.maxChars) : undefined,
    dateLabel: input.dateLabel,
    order,
    sourceMessageId: input.toMessageId ?? null,
    archivedAt: Date.now(),
    fromMessageId: input.fromMessageId,
    toMessageId: input.toMessageId,
    messageCount: input.messageCount,
    messageIds: input.messageIds,
    rangeLabel: input.rangeLabel,
    origin: input.origin,
    tokenCount: Math.ceil(input.text.length / 2),
    createdAt: Date.now(),
  };
  await db.memories.put(row);
  return row;
}

export async function updateSummaryText(
  id: string,
  text: string,
  userText?: string,
  assistantText?: string,
): Promise<MemoryRecord> {
  const target = db;
  return target.transaction('rw', target.memories, async () => {
    const row = await target.memories.get(id);
    if (!row || row.tier !== 'summary' || row.origin === 'deleted') throw new Error('摘要已不存在，请重新打开记忆库。');
    if (!text.trim()) throw new Error('摘要不能为空。如要移除，请使用删除。');
    const limit = Math.max(MERGED_MAX_CHARS, row.text.length);
    if (text.length > limit) throw new Error(`摘要过长，请缩短至 ${limit} 字以内。`);
    // 整段手改后原来的分段已失效。下次压缩要从新正文取衔接内容，而非旧 assistantText。
    const updated = {
      ...row, text, tokenCount: Math.ceil(text.length / 2),
      userText: userText === undefined ? undefined : clip(userText, MERGED_MAX_CHARS),
      assistantText: assistantText === undefined ? undefined : clip(assistantText, MERGED_MAX_CHARS),
    };
    await target.memories.put(updated);
    return updated;
  });
}

export async function deleteSummary(id: string): Promise<void> {
  const row = await db.memories.get(id);
  if (!row) return;
  if (row.tier === 'summary' && row.fromMessageId && row.toMessageId) {
    await db.memories.put({ ...row, origin: 'deleted', text: '', userText: '', assistantText: '', tokenCount: 0 });
  } else {
    await db.memories.delete(id);
  }
}

/** 兼容旧调用；当前不自动合并，以免删除不同分支共享的摘要。 */
export async function trimSummaries(_chatId: string, _path: { id: string }[] = []): Promise<{ merged: number }> {
  // 一段摘要可能被现在或未来的其他分支共享；删除它会丢失人工修改。
  // 在具备分支安全合并机制前，保留原条目，不以压缩上限换取数据损失。
  return { merged: 0 };
}

/* ------------------------------------------------------------------ *
 * 下面两个是迁移前的旧 API，迁移完成（Task 7）后会被删掉。
 * ------------------------------------------------------------------ */

/**
 * @deprecated 旧版：把 AI 回复里的近期/永久记忆直接追加进表。
 * 新版由摘要库（addSummary）接管 —— 追加语义会让模型每轮重写清单时存出重复条目。
 */
export async function ingestMemories(
  chatId: string,
  messageId: string,
  extracted: ExtractedMemory[],
  recentLimit: number,
): Promise<{ added: number; archived: number }> {
  if (extracted.length === 0) return { added: 0, archived: 0 };
  const existing = await listMemories(chatId);
  let order = existing.reduce((max, r) => Math.max(max, r.order), 0);
  const permanentOffset = existing.filter((r) => r.tier === 'permanent').length * 1000;

  let added = 0;
  for (const item of extracted) {
    order += 1;
    await db.memories.add({
      id: newId('mem_'),
      chatId,
      tier: item.tier,
      text: item.text,
      dateLabel: item.dateLabel,
      sourceMessageId: messageId,
      archivedAt: item.tier === 'permanent' ? Date.now() : null,
      order: item.tier === 'permanent' ? permanentOffset + order : order,
    });
    added += 1;
  }

  const recent = (await listMemories(chatId)).filter((r) => r.tier === 'recent');
  if (recent.length <= recentLimit) return { added, archived: 0 };

  const overflow = recent.slice(0, recent.length - recentLimit);
  const merged = overflow
    .map((r) => (r.dateLabel ? '（' + r.dateLabel + '）' : '') + r.text)
    .join('\n');
  const firstDate = overflow[0]?.dateLabel ?? '';
  const lastDate = overflow[overflow.length - 1]?.dateLabel ?? '';
  const range = firstDate && lastDate && firstDate !== lastDate ? firstDate + ' 至 ' + lastDate : firstDate || lastDate;

  const permanentCount = (await listMemories(chatId)).filter((r) => r.tier === 'permanent').length;
  await db.memories.add({
    id: newId('mem_'),
    chatId,
    tier: 'permanent',
    text: merged,
    dateLabel: range,
    sourceMessageId: null,
    archivedAt: Date.now(),
    order: permanentCount,
  });
  for (const r of overflow) await db.memories.delete(r.id);
  return { added, archived: 1 };
}

/** @deprecated 旧版映射，只在迁移期还用到 */
export function toMemoryItems(records: MemoryRecord[]): MemoryItem[] {
  const permanent = records.filter((r) => r.tier === 'permanent');
  const recent = records.filter((r) => r.tier === 'recent').slice(-20);
  return [...permanent, ...recent].map((r) => ({
    id: r.id,
    tier: r.tier as 'recent' | 'permanent',
    text: r.text,
    dateLabel: r.dateLabel,
  }));
}

/** @deprecated 旧名，等同 deleteSummary */
export async function deleteMemory(id: string): Promise<void> {
  await deleteSummary(id);
}
