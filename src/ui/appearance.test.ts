import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import tokens from './theme.css?raw';
import css from '../index.css?raw';
import library from './cards/cardList.css?raw';

function rule(source: string, selector: string): string {
  const start = source.indexOf(selector + ' {');
  if (start < 0) return '';
  return source.slice(start, source.indexOf('}', start) + 1);
}

describe('Classic 原浅色与触屏焦点', () => {
  const light = rule(tokens, ':root');
  const dark = rule(tokens, ':root[data-dsh-theme="dark"]');

  it('浅色卡片与设置为旧版白底，聊天保留原有灰底，深色不改', () => {
    expect(light).toContain('--dsh-shell-bg: #FFFFFF');
    expect(light).toContain('--dsh-bg: #F2F2F7');
    expect(light).toContain('--dsh-blue: #0072E3');
    expect(light).toContain('--dsh-blue-soft: #EEF5FF');
    expect(light).toContain('--dsh-input: #FFFFFF');
    expect(dark).toContain('--dsh-bg: #0D0D0D');
    expect(dark).toContain('--dsh-surface: #171717');
    expect(readFileSync('index.html', 'utf8')).toContain(`<meta name="theme-color" content="#FFFFFF"`);
    expect(rule(css, '.dsh-shell')).toContain('background: var(--dsh-shell-bg)');
    expect(rule(library, '.card-library')).toContain('background: var(--dsh-shell-bg)');
  });

  it('浅色主按钮不恢复旧渐变，触屏不出现焦点外框，键盘仍有中性指示', () => {
    expect(light).toContain('--dsh-primary-fill: #1761BC');
    expect(rule(css, '.dsh-btn')).toContain('background: var(--dsh-primary-fill)');
    expect(tokens).toMatch(/:focus-visible\s*\{\s*outline:\s*2px solid var\(--dsh-focus\)/);
    expect(tokens).toMatch(/data-focus-origin="pointer"[\s\S]+?:focus-visible\s*\{\s*outline:\s*none/);
    expect(library).toMatch(/\.card-library-search:focus-within\s*\{\s*border-color:\s*var\(--dsh-line-strong\)/);
  });
});
