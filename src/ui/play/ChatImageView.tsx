import { useEffect, useRef, useState } from 'react';
import { liveQuery } from 'dexie';
import { db } from '../../core/storage/db';
import { sniffImageMime } from '../../core/storage/imageHeader';

export function useChatImageUrl(bytes: ArrayBuffer | undefined, mime: string | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!bytes?.byteLength || !mime) {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(new Blob([bytes], { type: mime }));
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [bytes, mime]);
  return url;
}

export function StoredChatImage({ assetId, index }: { assetId: string; index: number }) {
  const target = db;
  const slot = useRef<HTMLSpanElement>(null);
  const [nearby, setNearby] = useState(typeof IntersectionObserver === 'undefined');
  const [data, setData] = useState<{ bytes?: ArrayBuffer; mime?: string } | null>(null);
  useEffect(() => {
    if (!slot.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setNearby(entry.isIntersecting), { rootMargin: '320px' });
    observer.observe(slot.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!nearby) {
      setData(null);
      return;
    }
    const sub = liveQuery(() => target.assets.get(assetId)).subscribe({
      next: (asset) => {
        const mime = asset?.bytes && sniffImageMime(new Uint8Array(asset.bytes));
        setData(asset && mime && mime === asset.mime ? asset : {});
      },
      error: () => setData({}),
    });
    return () => sub.unsubscribe();
  }, [assetId, nearby, target]);
  const url = useChatImageUrl(nearby ? data?.bytes : undefined, data?.mime);
  return (
    <span ref={slot} className="block min-h-12 min-w-24 max-w-full">
      {nearby && url
        ? <img src={url} alt={`聊天图片 ${index + 1}`} decoding="async" className="max-h-60 max-w-full rounded-xl object-contain" />
        : <span className="text-[12px]">{nearby && data ? '图片暂不可用' : '图片'}</span>}
    </span>
  );
}
