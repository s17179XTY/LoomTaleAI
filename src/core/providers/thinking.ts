import type { ThinkingConfig, ThinkingLevel } from '../storage/types';

/** 存在 chat.vars 裡的鍵；值是「發送值」（例如 xhigh），不存顯示名 */
export const CHAT_THINKING_VAR = '__thinkingLevel';

/**
 * 格式整理：去掉空白/重複/空值；defaultLevel 必須是有效檔位之一，否則當「不傳」。
 * 不啟用時仍然保留檔位表（使用者之後打開開關不用重填）。
 */
export function normalizeThinkingConfig(input?: ThinkingConfig | null): ThinkingConfig {
  const levels: ThinkingLevel[] = [];
  const seen = new Set<string>();
  for (const raw of input?.levels ?? []) {
    const value = typeof raw?.value === 'string' ? raw.value.trim() : '';
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const label = typeof raw?.label === 'string' && raw.label.trim() ? raw.label.trim() : value;
    levels.push({ label, value });
    if (levels.length >= 24) break;
  }
  const wanted = typeof input?.defaultLevel === 'string' ? input.defaultLevel : null;
  return {
    enabled: Boolean(input?.enabled) && levels.length > 0,
    levels,
    defaultLevel: wanted && levels.some((l) => l.value === wanted) ? wanted : null,
  };
}

/** 聊天選單只能顯示這個模型真的支援的檔位；沒啟用就是空 */
export function availableThinkingLevels(cfg?: ThinkingConfig | null): ThinkingLevel[] {
  if (!cfg?.enabled) return [];
  return normalizeThinkingConfig(cfg).levels;
}

export function readChatThinkingValue(vars: Record<string, string> | undefined): string | null {
  const value = vars?.[CHAT_THINKING_VAR];
  return typeof value === 'string' && value.trim() ? value : null;
}

export function withChatThinkingValue(
  vars: Record<string, string> | undefined,
  value: string | null,
): Record<string, string> {
  const next = { ...(vars ?? {}) };
  if (value && value.trim()) next[CHAT_THINKING_VAR] = value.trim();
  else delete next[CHAT_THINKING_VAR];
  return next;
}

/**
 * 這次請求真正要帶的思考強度：
 * 1. 對話存的值必須在該模型的檔位表裡（換模型後舊值失效）；
 * 2. 否則用模型配置的預設檔位；
 * 3. 都沒有 → null（不傳 reasoning_effort，讓服務商用自己的預設）。
 */
export function resolveThinkingLevel(cfg: ThinkingConfig | undefined | null, chatValue: string | null): string | null {
  if (!cfg?.enabled) return null;
  const normalized = normalizeThinkingConfig(cfg);
  const values = new Set(normalized.levels.map((l) => l.value));
  if (chatValue && values.has(chatValue)) return chatValue;
  if (normalized.defaultLevel && values.has(normalized.defaultLevel)) return normalized.defaultLevel;
  return null;
}

export function thinkingLabel(cfg: ThinkingConfig | undefined | null, value: string | null): string | null {
  if (!value) return null;
  return normalizeThinkingConfig(cfg).levels.find((l) => l.value === value)?.label ?? value;
}
