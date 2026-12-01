import { useEffect, useRef, useState } from 'react';
import { readFileBytes } from './fileUtils';
import {
  AVATAR_MAX_EDGE, COVER_MAX_EDGE, IMAGE_MAX_BYTES, assertUploadableImage, sniffImageMime,
  type CompressedImage,
} from '../../core/storage/image';
import type { CardPackage } from '../../core/cards/package';
import { useSync } from '../../state/useSync';
import { useNav } from '../../state/useNav';
import { findCardAsset } from './cardAssets';
import ImageCrop from '../components/ImageCrop';

type ImageSlot = 'cover' | 'avatar';
const SLOT_PATHS: Record<ImageSlot, string> = { cover: 'assets/cover.png', avatar: 'assets/avatar.png' };

/**
 * 卡片的封面与聊天头像。
 *
 * 账号门槛：**没登录时不给上传**（按钮禁用），但已经有图的话照常显示。
 * 注意这只是产品门槛、不是安全边界（谁都能注册）——真正的防护是 image.ts 的
 * magic byte 白名单 / 拒绝 SVG / 体积与边长上限。
 */
export default function ImageSlots({ pkg, onChange }: {
  pkg: CardPackage;
  onChange: (next: CardPackage) => void;
}) {
  const coverRef = useRef<HTMLInputElement>(null);
  const avatarRef = useRef<HTMLInputElement>(null);
  const username = useSync((s) => s.username);
  const showToast = useNav((s) => s.showToast);
  const canUpload = Boolean(username);
  const requestId = useRef(0);
  const [pending, setPending] = useState<{ slot: ImageSlot; bytes: Uint8Array; existingPath?: string } | null>(null);

  useEffect(() => {
    setPending(null);
    return () => { requestId.current++; };
  }, [username]);

  const pick = async (file: File, slot: ImageSlot) => {
    const request = ++requestId.current;
    try {
      if (file.size > IMAGE_MAX_BYTES) throw new Error('图片太大了，请压到 10 MB 以内');
      const bytes = await readFileBytes(file);
      assertUploadableImage(bytes);
      if (request === requestId.current) setPending({ slot, bytes });
    } catch (err) {
      if (request === requestId.current) showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const cover = findCardAsset(pkg, pkg.json.cover ?? SLOT_PATHS.cover);
  const avatarAsset = findCardAsset(pkg, pkg.json.avatar ?? SLOT_PATHS.avatar);
  const adjust = (slot: ImageSlot, asset: NonNullable<typeof cover>) => {
    requestId.current++;
    setPending({ slot, bytes: asset.bytes, existingPath: asset.path });
  };
  const apply = (out: CompressedImage) => {
    if (!pending || !canUpload) return;
    const { slot, bytes, existingPath } = pending;
    setPending(null);
    if (existingPath && out.bytes === bytes && pkg.json[slot] === existingPath) return;
    const otherPath = slot === 'cover' ? avatarAsset?.path : cover?.path;
    let path = existingPath && existingPath !== otherPath ? existingPath : SLOT_PATHS[slot];
    // 导入的卡可让两个槽共用一张图；单独调整时不能悄悄替换另一槽的图。
    if (path === otherPath || pkg.texts.some((file) => file.path === path)) {
      let n = 1;
      do { path = `assets/${slot}-${n++}.png`; }
      while (pkg.assets.some((asset) => asset.path === path) || pkg.texts.some((file) => file.path === path));
    }
    onChange({
      ...pkg,
      json: { ...pkg.json, [slot]: path },
      assets: [...pkg.assets.filter((asset) => asset.path !== path), { path, mime: out.mime, bytes: out.bytes }],
    });
    showToast(slot === 'cover' ? '封面已更新，记得点右上角保存' : '头像已更新，记得点右上角保存');
  };

  const coverButton = 'min-h-11 rounded-full bg-[rgba(20,24,33,0.80)] px-3.5 text-[12px] text-white backdrop-blur disabled:opacity-50';

  return (
    <div className="dsh-card p-3.5">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-1.5 text-[12px] text-slate-500">
        <span>卡片图片</span>
        {!canUpload && <span id="image-account-note" className="text-[12px] text-[var(--dsh-ink-2)]">登录后才能上传或调整图片</span>}
      </div>

      {/* 封面：整行的大图，像一张卡 */}
      <div className="relative overflow-hidden rounded-2xl bg-black/5" style={{ aspectRatio: '16 / 10' }}>
        {cover ? (
          <Preview asset={cover} className="h-full w-full object-cover" />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-[12px] text-slate-400">还没有封面</div>
        )}
        <div className="absolute bottom-2 right-2 flex gap-1.5">
          {cover && sniffImageMime(cover.bytes) && (
            <button type="button" disabled={!canUpload} onClick={() => adjust('cover', cover)} className={coverButton}>调整封面</button>
          )}
          <button type="button" data-testid="upload-cover" disabled={!canUpload}
            aria-describedby={!canUpload ? 'image-account-note' : undefined}
            onClick={() => coverRef.current?.click()} className={coverButton}>
            {cover ? '更换封面' : '上传封面'}
          </button>
        </div>
      </div>

      {/* 头像：小圆 */}
      <div className="mt-3 flex items-center gap-3">
        <div className="h-11 w-11 shrink-0 overflow-hidden rounded-full bg-black/5">
          {avatarAsset ? (
            <Preview asset={avatarAsset} className="h-full w-full object-cover" />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-[10px] text-slate-400">无</div>
          )}
        </div>
        <div className="min-w-0 flex-1 text-[11px] leading-relaxed text-slate-400">
          头像显示在聊天气泡旁边
        </div>
        {avatarAsset && sniffImageMime(avatarAsset.bytes) && (
          <button type="button" disabled={!canUpload} onClick={() => adjust('avatar', avatarAsset)}
            className="dsh-chip min-h-11 shrink-0 text-[11px] disabled:opacity-40">调整头像</button>
        )}
        <button
          type="button"
          data-testid="upload-avatar"
          disabled={!canUpload}
          aria-describedby={!canUpload ? 'image-account-note' : undefined}
          onClick={() => avatarRef.current?.click()}
          className="dsh-chip min-h-11 shrink-0 text-[11px] disabled:opacity-40"
        >
          {avatarAsset ? '更换' : '上传'}
        </button>
      </div>

      <input
        ref={coverRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void pick(file, 'cover');
        }}
      />
      <input
        ref={avatarRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void pick(file, 'avatar');
        }}
      />

      {pending && canUpload && (
        <ImageCrop key={requestId.current} bytes={pending.bytes} title={pending.slot === 'cover' ? '调整封面' : '调整头像'}
          maxEdge={pending.slot === 'cover' ? COVER_MAX_EDGE : AVATAR_MAX_EDGE}
          onCancel={() => setPending(null)} onApply={apply} />
      )}
    </div>
  );
}

function Preview({ asset, className }: { asset: { mime: string; bytes: Uint8Array }; className?: string }) {
  const url = useObjectUrl(asset);
  return url ? <img src={url} alt="" className={className} /> : null;
}

function useObjectUrl(asset: { mime: string; bytes: Uint8Array }): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const created = URL.createObjectURL(new Blob([asset.bytes as unknown as BlobPart], { type: asset.mime }));
    setUrl(created);
    return () => URL.revokeObjectURL(created);
  }, [asset]);
  return url;
}
