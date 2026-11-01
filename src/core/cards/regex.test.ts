import { describe, it, expect } from 'vitest';
import { applyRegexRules, applyRegexRulesWithWarnings, stripThink } from './regex';

describe('正则规则', () => {
  it('按 order 依次替换并支持分组', () => {
    const out = applyRegexRules('你好【世界】', [
      { pattern: '【(.+?)】', flags: 'g', replacement: '<b>$1</b>', enabled: true, order: 1, name: 'a', target: 'display' },
      { pattern: '你好', flags: 'g', replacement: '嗨', enabled: true, order: 0, name: 'b', target: 'display' },
    ]);
    expect(out).toBe('嗨<b>世界</b>');
  });

  it('非法正则被跳过而不抛错', () => {
    const out = applyRegexRules('abc', [
      { pattern: '(', flags: 'g', replacement: 'x', enabled: true, order: 0, name: 'bad', target: 'display' },
      { pattern: 'b', flags: 'g', replacement: 'B', enabled: true, order: 1, name: 'ok', target: 'display' },
    ]);
    expect(out).toBe('aBc');
  });

  it('禁用规则不生效', () => {
    expect(applyRegexRules('abc', [{ pattern: 'a', flags: 'g', replacement: 'X', enabled: false, order: 0, name: 'x', target: 'display' }])).toBe('abc');
  });

  it('会跳过不支持的前瞻和可能造成输出膨胀的替换，并提示使用者', () => {
    const result = applyRegexRulesWithWarnings('aaaa', [
      { pattern: 'a(?=a)', flags: 'g', replacement: 'X', enabled: true, order: 0, name: '前瞻', target: 'display' },
      { pattern: 'a', flags: 'g', replacement: "$'", enabled: true, order: 1, name: '危险替换', target: 'display' },
    ]);
    expect(result.text).toBe('aaaa');
    expect(result.skipped).toBe(2);
  });

  it('嵌套重复不会卡住，常规分组和 Unicode 转义仍可替换', () => {
    const rules = [
      { pattern: '^(a+)+$', flags: 'g', replacement: 'bad', enabled: true, order: 0, name: '嵌套', target: 'display' as const },
      { pattern: '\\u3010(.+?)\\u3011', flags: 'g', replacement: '<b>$1</b>', enabled: true, order: 1, name: '分组', target: 'display' as const },
    ];
    const input = 'a'.repeat(5000) + '!【文字】';
    expect(applyRegexRules(input, rules)).toBe('a'.repeat(5000) + '!<b>文字</b>');
  });

  it('卡片带有过多规则时限制处理数量并提示', () => {
    const rules = Array.from({ length: 40 }, (_, order) => ({ pattern: 'z', flags: 'g', replacement: 'x', enabled: true, order, name: String(order), target: 'display' as const }));
    const result = applyRegexRulesWithWarnings('abc', rules);
    expect(result.text).toBe('abc');
    expect(result.skipped).toBe(8);
  });

  it('只剥思维链注释，不剥记忆区块（窗口内原文要完整保留）', () => {
    const raw = '<!--<think>内部</think>--><plot>正文</plot><details><summary>近期记忆</summary>[1]（今）内容</details>';
    const out = stripThink(raw);
    expect(out).not.toContain('内部');
    expect(out).toContain('正文');
    // 记忆块留着：它本身就是上下文的一部分，剥了却没入库就等于信息消失
    expect(out).toContain('近期记忆');
    expect(out).toContain('[1]（今）内容');
  });
});
