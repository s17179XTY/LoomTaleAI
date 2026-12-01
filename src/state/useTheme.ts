import { useLayoutEffect, useSyncExternalStore } from 'react';

export type ThemeMode = 'system' | 'light' | 'dark';
export const THEME_MODE_KEY = 'loomtale.classic.theme';
const SYSTEM_DARK = '(prefers-color-scheme: dark)';
const THEME_COLORS = { light: '#F3F6FB', dark: '#0D0D0D' } as const;
const subscribers = new Set<() => void>();
let temporaryMode: ThemeMode | undefined;

function readMode(): ThemeMode {
  if (temporaryMode) return temporaryMode;
  try {
    const mode = window.localStorage.getItem(THEME_MODE_KEY);
    return mode === 'light' || mode === 'dark' ? mode : 'system';
  } catch {
    return 'system';
  }
}

function notify() {
  subscribers.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  const onStorage = ({ key }: StorageEvent) => {
    if (key !== THEME_MODE_KEY && key !== null) return;
    temporaryMode = undefined;
    listener();
  };
  subscribers.add(listener);
  window.addEventListener('storage', onStorage);
  return () => {
    subscribers.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

function setMode(mode: ThemeMode) {
  try {
    window.localStorage.setItem(THEME_MODE_KEY, mode);
    temporaryMode = undefined;
  } catch {
    // 私密模式或浏览器禁用储存时，仍能在本次使用期间切换主题。
    temporaryMode = mode;
  }
  notify();
}

/** 主题是本浏览器的界面偏好，不进入账号资料或同步队列。 */
export function useTheme(): { mode: ThemeMode; setMode: (mode: ThemeMode) => void } {
  const mode = useSyncExternalStore(subscribe, readMode, () => 'system' as const);
  return { mode, setMode };
}

/** 与入口的预先着色使用同一个储存键；这里只管理挂载后的变化。 */
export function useBindTheme(): void {
  const { mode } = useTheme();

  useLayoutEffect(() => {
    const media = mode === 'system' ? window.matchMedia?.(SYSTEM_DARK) : undefined;
    const apply = () => {
      const color = mode === 'system' ? (media?.matches ? 'dark' : 'light') : mode;
      document.documentElement.dataset.dshTheme = color;
      const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      if (themeColor) themeColor.content = THEME_COLORS[color];
    };
    apply();
    if (!media) return;
    if (media.addEventListener) {
      media.addEventListener('change', apply);
      return () => media.removeEventListener('change', apply);
    }
    media.addListener?.(apply);
    return () => media.removeListener?.(apply);
  }, [mode]);
}
