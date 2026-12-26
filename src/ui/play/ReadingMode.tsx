import {
  useEffect, useLayoutEffect, useRef, useState,
  type CSSProperties, type MouseEvent, type ReactNode, type RefObject,
} from 'react';
import { useTheme } from '../../state/useTheme';
import './reading.css';

type Mode = 'chat' | 'reading' | 'tools';
const defaults = { size: 18, leading: 1.9, gap: 18, faces: false, bubbles: false };
type Format = typeof defaults;
type ScrollRef = RefObject<HTMLDivElement>;

export function useReadingMode(chatId: string | null, available: boolean, scroll: ScrollRef, hideHint: () => void) {
  const [mode, setMode] = useState<Mode>('chat');
  const [format, setFormat] = useState(defaults);
  const active = available && mode !== 'chat';
  const tools = active && mode === 'tools';
  const anchor = useRef<{ row?: Element; ratio: number; bottom: boolean; top: boolean } | null>(null);

  useEffect(() => { setMode('chat'); }, [chatId]);
  useEffect(() => { if (!available) setMode('chat'); }, [available]);

  // 仅在切换显示方式时记录可见消息；不让重新排版把阅读位置重设到末尾。
  function remember() {
    const el = scroll.current;
    if (!el || !el.clientHeight) return;
    const top = el.getBoundingClientRect().top;
    const row = Array.from(el.querySelectorAll('[data-reading-turn]'))
      .find((node) => node.getBoundingClientRect().bottom > top + el.clientHeight * .3);
    anchor.current = {
      row, ratio: row ? (row.getBoundingClientRect().top - top) / el.clientHeight : 0,
      bottom: el.scrollHeight - el.scrollTop - el.clientHeight < 4, top: el.scrollTop < 4,
    };
  }
  useLayoutEffect(() => {
    const pos = anchor.current;
    const el = scroll.current;
    anchor.current = null;
    if (!el || !pos) return;
    if (pos.top) el.scrollTop = 0;
    else if (pos.bottom) el.scrollTop = el.scrollHeight;
    else if (pos.row?.isConnected) {
      el.scrollTop += pos.row.getBoundingClientRect().top - el.getBoundingClientRect().top - pos.ratio * el.clientHeight;
    }
  }, [mode, format, scroll]);

  function change(next: Mode) {
    if (next === mode) return;
    remember();
    hideHint();
    if (document.activeElement instanceof HTMLTextAreaElement) document.activeElement.blur();
    setMode(next);
  }
  function toggle(event: MouseEvent<HTMLDivElement>) {
    if (!active || event.defaultPrevented || (event.target instanceof Element &&
        event.target.closest('button,a,input,textarea,select,summary,[contenteditable]'))) return;
    if (window.getSelection()?.isCollapsed === false) return;
    change(tools ? 'reading' : 'tools');
  }

  const style = {
    '--read-size': format.size + 'px', '--read-leading': format.leading, '--read-gap': format.gap + 'px',
  } as CSSProperties;
  return {
    active, tools, change, toggle, format, style,
    adjust: (next: Format) => { remember(); setFormat(next); },
  };
}

type Reader = ReturnType<typeof useReadingMode>;

function ReadingSettings({ reader, close }: { reader: Reader; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { format, adjust } = reader;
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog ref={dialog} aria-label="阅读设置" className="dsh-sheet reading-settings" data-motion="dialog"
      onCancel={(e) => { e.preventDefault(); close(); }} onClick={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div data-motion="panel">
        <div className="reading-setting-heading">
          <strong>阅读设置</strong>
          <button type="button" onClick={() => adjust(defaults)}>还原</button>
          <button type="button" onClick={close}>完成</button>
        </div>
        {([['size', '字体大小', 15, 24, 1], ['leading', '行距', 1.4, 2.4, .05], ['gap', '段落间距', 6, 36, 1]] as const)
          .map(([key, label, min, max, step]) => (
            <label key={key}>{label}
              <input type="range" aria-label={label} min={min} max={max} step={step} value={format[key]}
                onChange={(e) => adjust({ ...format, [key]: e.target.valueAsNumber })} />
              <span>{key === 'leading' ? format[key].toFixed(2) : format[key] + ' px'}</span>
            </label>
          ))}
        {([['faces', '显示头像'], ['bubbles', '显示聊天气泡']] as const).map(([key, label]) => (
          <label key={key} className="reading-check">{label}
            <input type="checkbox" checked={format[key]} onChange={(e) => adjust({ ...format, [key]: e.target.checked })} />
          </label>
        ))}
      </div>
    </dialog>
  );
}

function ThemeButton() {
  const { setMode } = useTheme();
  return (
    <button type="button" aria-label="切换深浅色"
      onClick={() => setMode(document.documentElement.dataset.dshTheme === 'dark' ? 'light' : 'dark')}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path className="reading-moon" d="M20.8 14A9 9 0 0 1 10 3.2 9 9 0 1 0 20.8 14Z" />
        <path className="reading-sun" d="M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5" />
      </svg>
    </button>
  );
}

/** 保留唯一的 Composer，避免切换、显隐、调字号时卸载草稿和图片编辑器。 */
export function ReadingControls({ reader, scroll, title, busy, stop, children }: {
  reader: Reader; scroll: ScrollRef; title: string; busy: boolean; stop: () => void; children: ReactNode;
}) {
  const { active, tools, change } = reader;
  const tray = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const [settings, setSettings] = useState(false);
  const [progress, setProgress] = useState(0);
  const hidden = active && !tools;

  useLayoutEffect(() => {
    tray.current?.toggleAttribute('inert', hidden);
    top.current?.toggleAttribute('inert', hidden);
    if (!tools) setSettings(false);
  }, [hidden, tools]);

  useLayoutEffect(() => {
    const el = scroll.current;
    const dock = tray.current;
    if (!el || !dock || !active) return;
    const root = dock.parentElement!;
    const update = () => {
      const end = el.scrollHeight - el.clientHeight;
      setProgress(end > 0 ? Math.round(100 * Math.min(1, Math.max(0, el.scrollTop / end))) : 100);
    };
    const resize = () => {
      const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 4;
      root.style.setProperty('--read-tray', dock.offsetHeight + 'px');
      const viewport = window.visualViewport;
      if (viewport && viewport.scale === 1 && window.innerHeight - viewport.height > 90) {
        root.style.height = viewport.height + 'px';
        root.style.top = viewport.offsetTop + 'px';
      } else {
        root.style.removeProperty('height');
        root.style.removeProperty('top');
      }
      if (bottom) el.scrollTop = el.scrollHeight;
      update();
    };
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    observer?.observe(dock);
    observer?.observe(el);
    el.addEventListener('scroll', update);
    window.visualViewport?.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('scroll', resize);
    resize();
    return () => {
      observer?.disconnect();
      el.removeEventListener('scroll', update);
      window.visualViewport?.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('scroll', resize);
      root.style.removeProperty('height');
      root.style.removeProperty('top');
      root.style.removeProperty('--read-tray');
    };
  }, [active, scroll]);

  return <>
    {active && <>
      <div ref={top} className="reading-top" aria-hidden={!tools}>
        <button type="button" tabIndex={tools ? 0 : -1} onClick={() => change('chat')}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5-7 7 7 7" /></svg>返回聊天
        </button>
        <button type="button" tabIndex={tools ? 0 : -1} className="reading-aa" aria-label="阅读设置" onClick={() => setSettings(true)}>Aa</button>
        <ThemeButton />
      </div>
      {!tools && <div className="reading-info">
        <span className="truncate">{title}</span>
        {busy && <button className="composer-stop" type="button" onClick={stop}>停止</button>}
        <span>{progress}%</span>
      </div>}
    </>}
    <div ref={tray} className="reading-tray" aria-hidden={hidden}>
      {active && <div className="reading-progress">
        <button type="button" aria-label="回到开头" onClick={() => { if (scroll.current) scroll.current.scrollTop = 0; }}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V4M5 11l7-7 7 7" /></svg>
        </button>
        <input type="range" min="0" max="100" aria-label="阅读进度" value={progress} onChange={(e) => {
          const el = scroll.current;
          if (el) el.scrollTop = (el.scrollHeight - el.clientHeight) * e.target.valueAsNumber / 100;
        }} />
        <output>{progress}%</output>
      </div>}
      {children}
    </div>
    {active && settings && <ReadingSettings reader={reader} close={() => setSettings(false)} />}
  </>;
}
