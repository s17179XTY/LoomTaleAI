import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { THEME_MODE_KEY, useBindTheme, useTheme } from './useTheme';

const darkMedia = '(prefers-color-scheme: dark)';
const lightColor = '#FFFFFF';
const darkColor = '#151515';

function systemColor(dark: boolean) {
  const listeners = new Set<() => void>();
  const media = {
    get matches() { return dark; },
    addEventListener(_event: string, listener: () => void) { listeners.add(listener); },
    removeEventListener(_event: string, listener: () => void) { listeners.delete(listener); },
  };
  vi.stubGlobal('matchMedia', vi.fn((query) => {
    expect(query).toBe(darkMedia);
    return media;
  }));
  return (value: boolean) => {
    dark = value;
    for (const listener of listeners) listener();
  };
}

describe('Classic 的主题偏好', () => {
  let meta: HTMLMetaElement;
  beforeEach(() => {
    localStorage.removeItem(THEME_MODE_KEY);
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.append(meta);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute('data-dsh-theme');
    meta.remove();
    localStorage.removeItem(THEME_MODE_KEY);
  });

  it('默认跟随系统，并在系统主题变化时更新外壳与状态栏', () => {
    const updateSystem = systemColor(true);
    renderHook(() => useBindTheme());
    expect(document.documentElement.dataset.dshTheme).toBe('dark');
    expect(meta.content).toBe(darkColor);

    act(() => updateSystem(false));
    expect(document.documentElement.dataset.dshTheme).toBe('light');
    expect(meta.content).toBe(lightColor);
  });

  it('立即切换、写入本机并在外壳重挂后恢复；手动选择不跟随系统', () => {
    const updateSystem = systemColor(true);
    const shell = renderHook(() => useBindTheme());
    const picker = renderHook(() => useTheme());
    expect(picker.result.current.mode).toBe('system');

    act(() => picker.result.current.setMode('light'));
    expect(picker.result.current.mode).toBe('light');
    expect(localStorage.getItem(THEME_MODE_KEY)).toBe('light');
    expect(document.documentElement.dataset.dshTheme).toBe('light');
    act(() => updateSystem(false));
    act(() => updateSystem(true));
    expect(document.documentElement.dataset.dshTheme).toBe('light');

    shell.unmount();
    renderHook(() => useBindTheme());
    expect(document.documentElement.dataset.dshTheme).toBe('light');

    act(() => picker.result.current.setMode('system'));
    expect(document.documentElement.dataset.dshTheme).toBe('dark');
  });

  it('忽略损坏的设置，并在其他分页改变设置时更新', () => {
    systemColor(false);
    localStorage.setItem(THEME_MODE_KEY, 'old-invalid-theme');
    const picker = renderHook(() => useTheme());
    renderHook(() => useBindTheme());
    expect(picker.result.current.mode).toBe('system');

    act(() => {
      localStorage.setItem(THEME_MODE_KEY, 'dark');
      window.dispatchEvent(new StorageEvent('storage', { key: THEME_MODE_KEY }));
    });
    expect(picker.result.current.mode).toBe('dark');
    expect(document.documentElement.dataset.dshTheme).toBe('dark');
  });

  it('无法写入本机储存时仍可在本次使用期间切换', () => {
    systemColor(false);
    const picker = renderHook(() => useTheme());
    renderHook(() => useBindTheme());
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    try {
      act(() => picker.result.current.setMode('dark'));
      expect(picker.result.current.mode).toBe('dark');
      expect(document.documentElement.dataset.dshTheme).toBe('dark');
    } finally {
      write.mockRestore();
      act(() => picker.result.current.setMode('system'));
    }
  });

  it('深色方案 B 使用柔和灰阶，浅色仍使用原配色', () => {
    const styles = readFileSync('src/ui/theme.css', 'utf8');
    const dark = /:root\[data-dsh-theme="dark"\]\s*\{([^}]+)\}/.exec(styles)?.[1] ?? '';
    const light = /:root\s*\{([^}]+)\}/.exec(styles)?.[1] ?? '';
    const token = (block: string, name: string) =>
      new RegExp('--dsh-' + name + ':\\s*(#[0-9A-Fa-f]{6})\\s*;').exec(block)?.[1];
    const expected = {
      bg: darkColor, surface: '#202020', panel: '#262626', blue: '#CDCDCD',
      ink: '#CDCDCD', 'ink-2': '#A3A3A3', line: '#353535',
      'chat-user-top': '#2A2A2A', 'chat-user-bottom': '#2A2A2A',
    };
    for (const [name, value] of Object.entries(expected)) expect(token(dark, name), name).toBe(value);
    expect(dark).toMatch(/--dsh-chat-user-ink:\s*var\(--dsh-ink\);/);
    expect(token(light, 'shell-bg')).toBe(lightColor);
    expect(token(light, 'bg')).toBe('#F2F2F7');
    expect(token(light, 'blue')).toBe('#0072E3');
  });

  it.each(['light', 'dark'] as const)('首次载入就恢复已保存的 %s 配色与状态栏', (mode) => {
    const html = readFileSync('index.html', 'utf8');
    const bootstrap = html.match(/<script id="dsh-theme-init">([\s\S]*?)<\/script>/)?.[1];
    expect(bootstrap).toBeTruthy();
    expect(html).not.toMatch(/name="apple-mobile-web-app-status-bar-style"/);
    const attrs: Record<string, string> = {};
    const meta = { content: '' };
    const matchMedia = vi.fn(() => ({ matches: mode === 'light' }));
    runInNewContext(bootstrap!, {
      document: { documentElement: { dataset: attrs }, querySelector: () => meta },
      localStorage: { getItem: (key: string) => key === THEME_MODE_KEY ? mode : null },
      matchMedia,
    });
    expect(attrs.dshTheme).toBe(mode);
    expect(meta.content).toBe(mode === 'dark' ? darkColor : lightColor);
    if (mode === 'light') expect(matchMedia).not.toHaveBeenCalled();
  });
});
