import { lazy, useEffect, useRef, useState, type MouseEvent } from 'react';
import PlayScreen from './play/PlayScreen';
import Deferred from './components/Deferred';
import { useNav } from '../state/useNav';
import { useSetting } from '../state/useSetting';
import { useSync } from '../state/useSync';
import { useBindTheme } from '../state/useTheme';
import './motion.css';

const CardListScreen = lazy(() => import('./cards/CardListScreen'));
const CardEditorScreen = lazy(() => import('./cards/CardEditorScreen'));
const SettingsScreen = lazy(() => import('./settings/SettingsScreen'));

const TABS: { key: 'cards' | 'play' | 'settings'; label: string; icon: string }[] = [
  { key: 'cards', label: '卡片', icon: '📚' },
  { key: 'play', label: '游玩', icon: '💬' },
  { key: 'settings', label: '设置', icon: '⚙️' },
];

const tapAnimations = new WeakMap<HTMLButtonElement, Animation>();
function playTapFeedback(event: MouseEvent<HTMLDivElement>) {
  const button = event.target instanceof Element ? event.target.closest('button') : null;
  if (!button || button.disabled || button.classList.contains('card-library-grip') ||
      button.getAttribute('aria-disabled') === 'true' || typeof button.animate !== 'function' ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  tapAnimations.get(button)?.cancel();
  const animation = button.animate(
    [{ scale: '1' }, { scale: '.93', offset: .35 }, { scale: '1' }],
    { duration: 180, easing: 'ease-out' },
  );
  tapAnimations.set(button, animation);
}

export default function AppShell() {
  const tab = useNav((s) => s.tab);
  const editorOpen = useNav((s) => s.editorOpen);
  const editingCardId = useNav((s) => s.editingCardId);
  const setTab = useNav((s) => s.setTab);
  const toast = useNav((s) => s.toast);
  const refreshSync = useSync((s) => s.refresh);
  const [fontScale] = useSetting('fontScale', '16');
  const [restoredDatabase, setRestoredDatabase] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);
  useBindTheme();

  useEffect(() => {
    const pointer = () => { if (shellRef.current) shellRef.current.dataset.focusOrigin = 'pointer'; };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === 'Tab' && shellRef.current) shellRef.current.dataset.focusOrigin = 'keyboard';
    };
    document.addEventListener('pointerdown', pointer, true);
    document.addEventListener('keydown', keyboard, true);
    return () => {
      document.removeEventListener('pointerdown', pointer, true);
      document.removeEventListener('keydown', keyboard, true);
    };
  }, []);

  /**
   * 啟動時就跑一次登入狀態檢查。
   * 一定要在 AppShell（而不是只放在設定頁）：若 token 還在，這裡會把連線切回帳號專屬的庫，
   * 否則重新載入頁面後看到的是未登入那一份資料，使用者會以為同步過的資料全沒了。
   */
  useEffect(() => {
    let active = true;
    void Promise.resolve(refreshSync()).finally(() => {
      if (active) setRestoredDatabase(true);
    });
    return () => { active = false; };
  }, [refreshSync]);

  // 正文字号全局生效：设置页点一下，聊天里的气泡与折叠面板立刻变
  useEffect(() => {
    document.documentElement.style.setProperty('--dsh-fs', (Number(fontScale) || 16) + 'px');
  }, [fontScale]);

  const tabActive = (key: 'cards' | 'play' | 'settings') =>
    tab === key && !editorOpen;

  return (
    <div className="dsh-shell" ref={shellRef} onClickCapture={playTapFeedback}>
      <div key={editorOpen ? 'editor' : tab} data-motion="page" className="min-h-0 flex-1">
        {!restoredDatabase ? (
          <div role="status" className="p-4 text-[13px] text-slate-500">正在打开本机资料…</div>
        ) : editorOpen || tab !== 'play' ? (
          <Deferred onCancel={() => editorOpen ? useNav.getState().closeEditor() : setTab('play')}>
            {editorOpen ? <CardEditorScreen cardId={editingCardId} />
              : tab === 'cards' ? <CardListScreen /> : <SettingsScreen />}
          </Deferred>
        ) : (
          <PlayScreen />
        )}
      </div>

      {toast && (
        <div key={toast} data-motion="toast" className="dsh-float pointer-events-none absolute left-1/2 top-6 z-50 -translate-x-1/2 rounded-full bg-[rgba(20,24,33,0.88)] px-4 py-2 text-[12px] text-white backdrop-blur">
          {toast}
        </div>
      )}

      <nav className="dsh-tabbar safe-bottom flex shrink-0 items-center gap-2 px-3 pb-0.5 pt-1.5">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            aria-current={tabActive(t.key) ? 'page' : undefined}
            onClick={() => setTab(t.key)}
            className={
              // 注意：.dsh-chip 自带 padding，Tailwind 的 py-* 会被它盖掉 —— 用 min-h 控制高度才有效
              'dsh-chip flex-1 flex-col justify-center gap-1 border-transparent bg-transparent min-h-[56px] px-2 py-1 text-[12px] ' +
              (tabActive(t.key) ? 'dsh-chip-active' : '')
            }
          >
            <span aria-hidden="true" className="text-[17px] leading-none">{t.icon}</span>
            <span className="text-[11px] leading-none">{t.label}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}
