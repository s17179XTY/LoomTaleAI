import { describe, it, expect } from 'vitest';
import type { ThinkingConfig } from '../storage/types';
import {
  availableThinkingLevels, normalizeThinkingConfig, readChatThinkingValue,
  resolveThinkingLevel, thinkingLabel, withChatThinkingValue,
} from './thinking';

const AGNES: ThinkingConfig = {
  enabled: true,
  levels: [
    { label: '无', value: 'none' },
    { label: '低', value: 'low' },
    { label: '中', value: 'medium' },
    { label: '超高', value: 'xhigh' },
  ],
  defaultLevel: 'medium',
};
const DEEPSEEK: ThinkingConfig = {
  enabled: true,
  levels: [
    { label: '无', value: 'none' },
    { label: '低', value: 'low' },
    { label: '高', value: 'high' },
    { label: '最高', value: 'max' },
  ],
  defaultLevel: null,
};

describe('思考强度档位', () => {
  it('每个模型只暴露自己支持的档位（Agnes 没有 high，DeepSeek 没有 medium/xhigh）', () => {
    expect(availableThinkingLevels(AGNES).map((l) => l.value)).toEqual(['none', 'low', 'medium', 'xhigh']);
    expect(availableThinkingLevels(DEEPSEEK).map((l) => l.value)).toEqual(['none', 'low', 'high', 'max']);
  });

  it('未启用 / 空配置 → 不暴露档位、也不发参数', () => {
    expect(availableThinkingLevels(undefined)).toEqual([]);
    expect(availableThinkingLevels({ ...AGNES, enabled: false })).toEqual([]);
    expect(resolveThinkingLevel(undefined, 'high')).toBeNull();
    expect(resolveThinkingLevel({ ...AGNES, enabled: false }, 'xhigh')).toBeNull();
  });

  it('对话值有效就用对话值；換模型後舊檔位失效 → 回退模型預設', () => {
    expect(resolveThinkingLevel(AGNES, 'xhigh')).toBe('xhigh');
    expect(resolveThinkingLevel(AGNES, 'max')).toBe('medium'); // Agnes 不支持 max
    expect(resolveThinkingLevel(DEEPSEEK, 'high')).toBe('high');
    expect(resolveThinkingLevel(DEEPSEEK, 'xhigh')).toBeNull(); // DeepSeek 無預設 → 不傳
  });

  it('chat.vars 讀寫：null / 無效值會清掉，不影響其他變數', () => {
    const vars = withChatThinkingValue({ other: '1' }, 'xhigh');
    expect(vars).toEqual({ other: '1', __thinkingLevel: 'xhigh' });
    expect(readChatThinkingValue(vars)).toBe('xhigh');
    const cleared = withChatThinkingValue(vars, null);
    expect(cleared).toEqual({ other: '1' });
    expect(readChatThinkingValue(cleared)).toBeNull();
  });

  it('整理配置：去空白/去重、預設檔位必須有效、顯示名可自訂（high→max 映射用）', () => {
    const cfg = normalizeThinkingConfig({
      enabled: true,
      levels: [
        { label: ' 高 ', value: ' high ' },
        { label: '', value: 'high' },     // 重複 value → 丟掉
        { label: '最高', value: 'max' },
        { label: '壞的', value: '' },
      ],
      defaultLevel: 'nope',
    });
    expect(cfg.enabled).toBe(true);
    expect(cfg.levels).toEqual([{ label: '高', value: 'high' }, { label: '最高', value: 'max' }]);
    expect(cfg.defaultLevel).toBeNull();

    // 「顯示最高、實際發 high」的映射
    const mapped = normalizeThinkingConfig({
      enabled: true, levels: [{ label: '最高', value: 'high' }], defaultLevel: 'high',
    });
    expect(thinkingLabel(mapped, resolveThinkingLevel(mapped, null))).toBe('最高');
    expect(resolveThinkingLevel(mapped, null)).toBe('high');
  });
});
