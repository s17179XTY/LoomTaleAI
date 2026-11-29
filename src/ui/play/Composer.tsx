import { useLayoutEffect, useRef, useState, type ChangeEvent } from 'react';
import { useComposer } from '../../state/useComposer';
import { MAX_CHAT_IMAGES, prepareChatImage, type ChatImage } from '../../core/storage/chatImages';
import { useChatImageUrl } from './ChatImageView';

const NO_IMAGES: readonly ChatImage[] = [];

/**
 * 底部输入列。
 *
 * 严格一对（使用者 2026-10-15 定稿）：**AI 在生成／整理记忆时，输入框与发送键一起锁住**，
 * 只留「停止」—— 这样就不会出现「两条使用者讯息连着」，也保证「按对压缩」永远拿得到完整的交换。
 * 但停止键一定要在：不然卡住就只能重新整理页面。
 *
 * 草稿存在模组层的 useComposer（按 chatId 分），切到别的 tab 再回来不会丢。
 * `safe-bottom` 只给整个画面最底部的那一条（在 AppShell 的导航上），这里只留一般内距。
 */
export default function Composer({
  draftKey, disabled, streaming, summarizing, contextPercent, restoreText, restoreImages, onConsumeRestore,
  onSend, onStop, onOpenContext,
}: {
  /** 草稿归属（对话 id）；换对话就换一份草稿 */
  draftKey: string;
  disabled?: boolean;
  streaming?: boolean;
  summarizing?: boolean;
  /** 0–100，画成输入框右边的环形进度图标 */
  contextPercent?: number;
  restoreText?: string | null;
  restoreImages?: readonly ChatImage[];
  onConsumeRestore?: () => void;
  onSend: (text: string, images: readonly ChatImage[]) => void;
  onStop?: () => void;
  onOpenContext?: () => void;
}) {
  const key = draftKey || 'default';
  const text = useComposer((s) => s.texts[key] ?? '');
  const images = useComposer((s) => s.images[key] ?? NO_IMAGES);
  const locked = Boolean(streaming || summarizing);
  const fileInput = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const selection = useRef<symbol | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [imageError, setImageError] = useState('');

  // 在第一个字之前按停止或发送被拒 → 恢复完整草稿，包括只发图片的情况。
  useLayoutEffect(() => {
    if (restoreText !== null && restoreText !== undefined) {
      useComposer.getState().setText(key, restoreText);
      useComposer.getState().setImages(key, restoreImages ?? NO_IMAGES);
      onConsumeRestore?.();
    }
  }, [key, onConsumeRestore, restoreImages, restoreText]);

  useLayoutEffect(() => {
    const box = textarea.current;
    if (!box) return;
    const resize = () => {
      box.style.height = '0px';
      box.style.height = `${box.scrollHeight}px`;
    };
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [text]);

  useLayoutEffect(() => () => { selection.current = null; }, [key]);

  const pick = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    // 移除后可以再次选择同一文件。
    event.target.value = '';
    if (!files.length || disabled || locked || selection.current) return;
    if (files.length + images.length > MAX_CHAT_IMAGES) {
      setImageError(`每条消息最多添加 ${MAX_CHAT_IMAGES} 张图片。`);
      return;
    }
    const ticket = Symbol();
    selection.current = ticket;
    setPreparing(true);
    setImageError('');
    const added: ChatImage[] = [];
    let failure = '';
    // 逐张解码，避免手机同时展开多张原图。
    for (const file of files) {
      try {
        added.push(await prepareChatImage(file));
      } catch (err) {
        failure ||= err instanceof Error ? err.message : '无法读取所选图片。';
      }
      if (selection.current !== ticket) return;
    }
    useComposer.getState().setImages(key, [...images, ...added]);
    setImageError(failure);
    setPreparing(false);
    selection.current = null;
  };

  const canSend = !disabled && !locked && !preparing && (Boolean(text.trim()) || images.length > 0);
  const submit = () => {
    if (!canSend) return;
    useComposer.getState().clear(key);
    setImageError('');
    onSend(text, images);
  };

  return (
    <div className="dsh-tabbar px-3 pb-1 pt-2.5">
      {images.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-2">
          {images.map((image, index) => (
            <DraftImage key={index} image={image} index={index} disabled={disabled || locked || preparing}
              onRemove={() => useComposer.getState().setImages(key, images.filter((_, i) => i !== index))} />
          ))}
        </div>
      )}
      {imageError && <p role="alert" className="mb-2 text-[12px] text-red-600">{imageError}</p>}
      {preparing && <p role="status" className="mb-2 text-[12px] text-slate-500">正在处理图片…</p>}
      <div className="flex items-end gap-2">
        <button type="button" aria-label="添加图片" onClick={() => fileInput.current?.click()}
          disabled={disabled || locked || preparing || images.length >= MAX_CHAT_IMAGES}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-slate-600 active:bg-black/5 disabled:opacity-40">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
            <rect x="3.5" y="4" width="17" height="16" rx="3" />
            <path d="m4 16 4.5-4.5 3.5 3.5 2.5-2.5L20 18" strokeLinecap="round" strokeLinejoin="round" />
            <circle cx="15.5" cy="8.5" r="1.25" />
          </svg>
        </button>
        <input ref={fileInput} type="file" multiple accept="image/png,image/jpeg,image/webp,image/gif"
          hidden aria-label="选择聊天图片" disabled={disabled || locked || preparing} onChange={(e) => void pick(e)} />
        <div className="dsh-input flex min-w-0 flex-1 items-end px-3.5 py-2.5">
          <textarea
            ref={textarea}
            value={text}
            disabled={disabled || locked}
            onChange={(e) => useComposer.getState().setText(key, e.target.value)}
            rows={1}
            placeholder={summarizing ? '正在整理之前的记忆…' : streaming ? 'AI 正在回复…' : '开始你的第一次 AI 聊天吧'}
            className="max-h-[min(8rem,30dvh)] min-h-[22px] min-w-0 flex-1 resize-none overflow-y-auto bg-transparent text-[14px] leading-relaxed outline-none placeholder:text-slate-400 disabled:opacity-60"
          />
        </div>

        {/* 上下文占用：只有环形图标，没有边框也不占视觉（使用者要求）。按下去才看明细 */}
        <button
          type="button"
          onClick={onOpenContext}
          data-testid="context-button"
          aria-label="上下文占用"
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-slate-500 active:bg-black/5"
        >
          <ContextRing percent={Math.max(0, Math.min(100, contextPercent ?? 0))} />
        </button>

        {locked ? (
          <button
            type="button"
            onClick={onStop}
            data-testid="composer-stop"
            className="composer-stop h-11 min-w-[64px] shrink-0 rounded-full px-4 text-[14px] font-semibold"
          >
            停止
          </button>
        ) : (
          <button
            type="button"
            onClick={submit}
            disabled={!canSend}
            className="dsh-btn h-11 min-w-[64px] shrink-0 px-4 text-[14px]"
          >
            发送
          </button>
        )}
      </div>
    </div>
  );
}

function DraftImage({ image, index, disabled, onRemove }: {
  image: ChatImage; index: number; disabled?: boolean; onRemove: () => void;
}) {
  const url = useChatImageUrl(image.bytes, image.mime);
  return (
    <div className="relative h-16 w-16 shrink-0 rounded-xl bg-slate-100">
      {url && <img src={url} alt={`待发送图片 ${index + 1}`} className="h-full w-full rounded-xl object-cover" />}
      <button type="button" aria-label={`移除图片 ${index + 1}`} disabled={disabled} onClick={onRemove}
        className="absolute right-0 top-0 h-8 w-8 rounded-full bg-slate-900/75 text-white disabled:opacity-40">×</button>
    </div>
  );
}

function ContextRing({ percent }: { percent: number }) {
  const r = 9;
  const c = 2 * Math.PI * r;
  const filled = (percent / 100) * c;
  const color = percent >= 90 ? '#ef4444' : percent >= 75 ? '#f59e0b' : '#0072e3';
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r={r} fill="none" stroke="rgba(16,24,40,0.14)" strokeWidth="2.4" />
      <circle
        cx="12" cy="12" r={r} fill="none" stroke={color} strokeWidth="2.4" strokeLinecap="round"
        strokeDasharray={`${filled} ${c - filled}`}
        transform="rotate(-90 12 12)"
      />
      <text x="12" y="15" textAnchor="middle" fontSize="7.5" fill="#737b8c">{Math.round(percent)}</text>
    </svg>
  );
}
