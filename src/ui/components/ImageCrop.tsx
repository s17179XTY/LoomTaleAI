import { useEffect, useId, useRef, useState } from 'react';
import {
  getImageCrop, openCardImage, renderCardImage,
  type CardImageSource, type CompressedImage, type ImageFraming,
} from '../../core/storage/image';

const RATIOS = {
  original: { label: '原图比例', ratio: undefined },
  landscape: { label: '横图 16:10', ratio: 16 / 10 },
  portrait: { label: '竖图 2:3', ratio: 2 / 3 },
  square: { label: '方形 1:1', ratio: 1 },
};
const clamp = (value: number) => Math.max(0, Math.min(1, value));

const CENTER = { x: 0.5, y: 0.5 };

function ratioKey(aspect?: number) {
  return (Object.keys(RATIOS) as Array<keyof typeof RATIOS>).find((key) => RATIOS[key].ratio === aspect) ?? 'original';
}

/** 打开时只读原图，点击「应用」后调用者才写回自己的草稿。 */
export default function ImageCrop({ bytes, title, maxEdge, maxBytes, initialFraming, onApply, onCancel }: {
  bytes: Uint8Array;
  title: string;
  maxEdge: number;
  maxBytes?: number;
  initialFraming?: ImageFraming;
  onApply: (image: CompressedImage, framing: ImageFraming) => void;
  onCancel: () => void;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [source, setSource] = useState<CardImageSource | null>(null);
  const [ratio, setRatio] = useState(() => ratioKey(initialFraming?.aspect));
  const [zoom, setZoom] = useState(initialFraming?.zoom ?? 1);
  const [offset, setOffset] = useState(() => initialFraming ? { x: initialFraming.x, y: initialFraming.y } : CENTER);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  const drag = useRef<{ id: number; startX: number; startY: number; x: number; y: number } | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    active.current = true;
    dialog?.showModal();
    return () => { active.current = false; dialog?.close(); };
  }, []);

  useEffect(() => {
    let active = true;
    let opened: CardImageSource | undefined;
    void openCardImage(bytes).then((image) => {
      if (!active) { image.release(); return; }
      opened = image;
      setSource(image);
    }).catch((err: unknown) => {
      if (active) setError(err instanceof Error ? err.message : String(err));
    });
    return () => { active = false; opened?.release(); };
  }, [bytes]);

  const framing = { aspect: RATIOS[ratio].ratio, zoom, ...offset };
  const width = source?.image.naturalWidth ?? 0;
  const height = source?.image.naturalHeight ?? 0;
  const crop = source ? getImageCrop(width, height, framing) : null;
  const movableX = crop ? width - crop.width : 0;
  const movableY = crop ? height - crop.height : 0;

  const apply = async () => {
    if (!source || busy) return;
    setBusy(true);
    setError('');
    try {
      const output = await renderCardImage(source, maxEdge, framing, maxBytes);
      if (active.current) onApply(output, framing);
    } catch (err) {
      if (!active.current) return;
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      data-motion="dialog"
      className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-y-auto rounded-2xl bg-white p-4 text-slate-800 shadow-2xl backdrop:bg-black/50 min-[480px]:w-[calc(430px-2rem)]"
      onCancel={(event) => { event.preventDefault(); if (!busy) onCancel(); }}
    >
      <h2 id={titleId} className="mb-3 text-[15px] font-semibold">{title}</h2>
      {!source && !error && <p role="status" className="text-sm text-slate-500">正在读取图片…</p>}
      {source && crop && (
        <fieldset disabled={busy} className="min-w-0 space-y-2.5 disabled:opacity-70">
          <div
            className={'relative mx-auto overflow-hidden rounded-xl bg-slate-100 ring-1 ring-black/10 ' +
              (movableX || movableY ? 'touch-none cursor-move' : '')}
            style={{ aspectRatio: crop.width / crop.height, width: `min(100%, ${crop.width / crop.height * 30}dvh, ${crop.width / crop.height * 16}rem)` }}
            onPointerDown={(event) => {
              if (busy || !(movableX || movableY) || event.button !== 0 || !event.isPrimary) return;
              drag.current = { id: event.pointerId, startX: event.clientX, startY: event.clientY, ...offset };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              const start = drag.current;
              if (!start || event.pointerId !== start.id) return;
              const { width: areaW, height: areaH } = event.currentTarget.getBoundingClientRect();
              setOffset({
                x: movableX && areaW ? clamp(start.x - (event.clientX - start.startX) * crop.width / (areaW * movableX)) : start.x,
                y: movableY && areaH ? clamp(start.y - (event.clientY - start.startY) * crop.height / (areaH * movableY)) : start.y,
              });
            }}
            onLostPointerCapture={() => { drag.current = null; }}
          >
            <img src={source.image.src} alt="图片裁切预览" draggable={false} className="pointer-events-none absolute max-w-none select-none"
              style={{
                width: `${width / crop.width * 100}%`, height: `${height / crop.height * 100}%`,
                left: `${-crop.x / crop.width * 100}%`, top: `${-crop.y / crop.height * 100}%`,
              }} />
          </div>
          <label className="flex items-center justify-between gap-3 text-[13px]">
            裁切比例
            <select className="dsh-input min-h-11 px-3" value={ratio}
              onChange={(event) => { setRatio(event.target.value as keyof typeof RATIOS); setOffset(CENTER); }}>
              {Object.entries(RATIOS).map(([key, value]) => <option key={key} value={key}>{value.label}</option>)}
            </select>
          </label>
          <div className="flex items-center gap-2">
            <button type="button" aria-label="缩小" title="缩小" className="dsh-chip h-11 min-w-11 disabled:opacity-40"
              disabled={zoom <= 1} onClick={() => setZoom((current) => Math.max(1, Number((current - 0.1).toFixed(2))))}>−</button>
            <label className="min-w-0 flex-1 text-[12px]">
              <span className="flex justify-between">缩放<span aria-hidden="true">{zoom.toFixed(2)}×</span></span>
              <input type="range" aria-label="缩放" aria-valuetext={`${zoom.toFixed(2)} 倍`} min={1} max={3} step={0.01}
                value={zoom} onChange={(event) => setZoom(Number(event.target.value))}
                className="block h-7 w-full accent-blue-600" />
            </label>
            <button type="button" aria-label="放大" title="放大" className="dsh-chip h-11 min-w-11 disabled:opacity-40"
              disabled={zoom >= 3} onClick={() => setZoom((current) => Math.min(3, Number((current + 0.1).toFixed(2))))}>+</button>
          </div>
          {(movableX > 0 || movableY > 0) && (
            <div className="grid gap-x-3 sm:grid-cols-2">
              {movableX > 0 && (
                <label className="text-[12px]">水平位置
                  <input type="range" min={0} max={1} step={0.01} value={offset.x}
                    onChange={(event) => setOffset({ ...offset, x: Number(event.target.value) })}
                    className="block h-7 w-full accent-blue-600" />
                </label>
              )}
              {movableY > 0 && (
                <label className="text-[12px]">垂直位置
                  <input type="range" min={0} max={1} step={0.01} value={offset.y}
                    onChange={(event) => setOffset({ ...offset, y: Number(event.target.value) })}
                    className="block h-7 w-full accent-blue-600" />
                </label>
              )}
            </div>
          )}
          {(movableX > 0 || movableY > 0) && <p className="text-[11px] text-slate-500">也可以拖动预览调整取景。</p>}
          {source.mime === 'image/gif' && <p className="text-[11px] text-slate-500">应用后 GIF 会转为静态图片。</p>}
        </fieldset>
      )}
      {error && <p data-motion="status" role="alert" className="mt-2 text-[12px] text-red-600">{error}</p>}
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <button type="button" className="dsh-chip mr-auto min-h-11 px-3 disabled:opacity-40"
          disabled={!source || busy || (ratio === 'original' && zoom === 1)}
          onClick={() => { setRatio('original'); setZoom(1); setOffset(CENTER); }}>还原取景</button>
        <button type="button" className="dsh-chip min-h-11 px-4 disabled:opacity-40" disabled={busy} onClick={onCancel}>取消</button>
        <button type="button" className="dsh-btn min-h-11 px-4 text-[13px] disabled:opacity-40" disabled={!source || busy}
          onClick={() => void apply()}>{busy ? '处理中…' : '应用'}</button>
      </div>
    </dialog>
  );
}
