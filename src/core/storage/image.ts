/**
 * 图片上传的校验与压缩。
 *
 * 真正的防护在这里，**不是**「要有账号才能上传」那条产品门槛（谁都能注册）。
 * 三条硬规则：
 * 1. **magic byte 白名单**：只看文件头，不信副檔名（把 HTML 改名成 .png 会被挡下）。
 * 2. **不接受 SVG**：SVG 可以带脚本，inline 渲染就等于把 XSS 请进来。
 * 3. **体积与边长上限**：挡解压炸弹与超大文件。
 */
import { crc32 } from '../cards/crc32';

export const ALLOWED_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type AllowedImageMime = (typeof ALLOWED_IMAGE_MIMES)[number];

/** 原文件体积上限（压缩前）。手机照片动辄 3–8 MB，卡太小会让人以为「上传不了」 */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** 最长边上限（防解压炸弹） */
export const IMAGE_MAX_EDGE = 4096;
/** 1920×1920 以 RGBA 导出为 PNG，仍可容纳在卡包的 16 MiB 单文件上限内。 */
export const COVER_MAX_EDGE = 1920;
export const AVATAR_MAX_EDGE = 512;
/** 同步上传限制的是 8 MiB 的加密 blob；为 IV、GCM 标签和格式头预留空间。 */
const CARD_IMAGE_MAX_BYTES = 8 * 1024 * 1024 - 64;

function ascii(bytes: Uint8Array, start: number, len: number): string {
  return String.fromCharCode(...Array.from(bytes.subarray(start, start + len)));
}

/** 只看文件头判断真实类型；认不出来就回 null（= 拒绝） */
export function sniffImageMime(bytes: Uint8Array): AllowedImageMime | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && ascii(bytes, 1, 3) === 'PNG') return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a')) return 'image/gif';
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'image/webp';
  return null;
}

export function isSvgLike(bytes: Uint8Array): boolean {
  const head = ascii(bytes, 0, Math.min(bytes.length, 256)).toLowerCase();
  return head.includes('<svg') || head.includes('<?xml');
}

/** 校验；不合法就抛错（错误讯息直接给使用者看） */
export function assertUploadableImage(bytes: Uint8Array): AllowedImageMime {
  if (bytes.byteLength === 0) throw new Error('这个文件是空的');
  if (bytes.byteLength > IMAGE_MAX_BYTES) {
    throw new Error(`图片太大了（${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB），请压到 10 MB 以内`);
  }
  if (isSvgLike(bytes)) throw new Error('不支持 SVG（它可以带脚本），请用 PNG / JPEG / WebP / GIF');
  const mime = sniffImageMime(bytes);
  if (!mime) throw new Error('这看起来不是图片（只接受 PNG / JPEG / WebP / GIF）');
  return mime;
}

export interface CompressedImage {
  bytes: Uint8Array;
  mime: AllowedImageMime;
  width: number;
  height: number;
}

export interface ImageFraming {
  /** undefined = 原图比例。 */
  aspect?: number;
  zoom: number;
  /** 0..1：从左/上到右/下的可移动范围。 */
  x: number;
  y: number;
}

export function getImageCrop(width: number, height: number, { aspect, zoom, x, y }: ImageFraming) {
  const ratio = aspect ?? width / height;
  const scale = Math.max(1, Math.min(3, zoom));
  const cropWidth = (ratio < width / height ? height * ratio : width) / scale;
  const cropHeight = (ratio > width / height ? width / ratio : height) / scale;
  return {
    x: (width - cropWidth) * Math.max(0, Math.min(1, x)),
    y: (height - cropHeight) * Math.max(0, Math.min(1, y)),
    width: cropWidth,
    height: cropHeight,
  };
}

export interface CardImageSource {
  bytes: Uint8Array;
  mime: AllowedImageMime;
  image: HTMLImageElement;
  release: () => void;
}

export async function openCardImage(bytes: Uint8Array): Promise<CardImageSource> {
  const mime = assertUploadableImage(bytes);
  const url = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: mime }));
  const release = () => URL.revokeObjectURL(url);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片解码失败，可能已损坏'));
      img.src = url;
    });
    const { naturalWidth: width, naturalHeight: height } = image;
    if (!width || !height || width > IMAGE_MAX_EDGE || height > IMAGE_MAX_EDGE) {
      throw new Error(`图片尺寸无效或太大（${width}×${height}），最长边请压到 ${IMAGE_MAX_EDGE} 以内`);
    }
    return { bytes, mime, image, release };
  } catch (err) {
    release();
    throw err;
  }
}

/** 只对由像素和显示参数组成的静态 PNG 直存，避免把 EXIF、文字等元数据带进分享卡。 */
const PNG_PIXEL_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'tRNS', 'cHRM', 'gAMA', 'sRGB', 'sBIT', 'pHYs', 'bKGD', 'IEND']);
function isPixelOnlyPng(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let hasData = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = view.getUint32(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return false;
    const chunk = ascii(bytes, offset + 4, 4);
    if (!PNG_PIXEL_CHUNKS.has(chunk) || (offset === 8 && (chunk !== 'IHDR' || length !== 13)) ||
        crc32(bytes.subarray(offset + 4, end - 4)) !== view.getUint32(end - 4)) return false;
    if (chunk === 'IDAT') hasData = true;
    if (chunk === 'IEND') return hasData && length === 0 && end === bytes.length;
    offset = end;
  }
  return false;
}

/** 把预览里的同一块区域从原图取样，绝不把已丢失的像素用放大来补。 */
export async function renderCardImage(
  { bytes, mime, image }: CardImageSource, maxEdge: number, framing: ImageFraming,
): Promise<CompressedImage> {
  const { naturalWidth, naturalHeight } = image;
  const crop = getImageCrop(naturalWidth, naturalHeight, framing);
  if (crop.width === naturalWidth && crop.height === naturalHeight &&
      Math.max(naturalWidth, naturalHeight) <= maxEdge && bytes.byteLength <= CARD_IMAGE_MAX_BYTES &&
      mime === 'image/png' && isPixelOnlyPng(bytes)) {
    return { bytes, mime, width: naturalWidth, height: naturalHeight };
  }

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('当前浏览器无法处理图片');
  const preferred = mime === 'image/gif' ? 'image/png' : mime;
  const encoders = preferred === 'image/png' ? [preferred, 'image/webp'] : [preferred];
  let scale = Math.min(1, maxEdge / Math.max(crop.width, crop.height));
  try {
    for (let attempt = 0; attempt < 3; attempt++, scale *= 0.72) {
      const width = Math.max(1, Math.floor(crop.width * scale + 1e-8));
      const height = Math.max(1, Math.floor(crop.height * scale + 1e-8));
      canvas.width = width;
      canvas.height = height;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image, crop.x, crop.y, crop.width, crop.height, 0, 0, width, height);
      for (const encoder of encoders) {
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, encoder, 0.95));
        if (!blob || blob.size > CARD_IMAGE_MAX_BYTES) continue;
        const encoded = new Uint8Array(await blob.arrayBuffer());
        const encodedMime = sniffImageMime(encoded);
        // 不支持 WebP 编码的浏览器可能回传 PNG；MIME 必须与字节一致。
        if (encodedMime && encodedMime !== 'image/gif') return { bytes: encoded, mime: encodedMime, width, height };
      }
      if (width === 1 && height === 1) break;
    }
    throw new Error('无法处理这张图片或处理后仍过大，请换一张图片');
  } finally {
    canvas.width = canvas.height = 1;
  }
}

function maxEdgeOf(bytes: Uint8Array, mime: AllowedImageMime): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: mime }));
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('图片解码失败，可能已损坏'));
    };
    img.src = url;
  });
}

/**
 * 聊天发送图片压到指定最长边。卡片图片改走上面的裁切与保真流程。
 * 浏览器没有 canvas 能力时（例如测试环境）退化成「原样存」—— 体积已经在前面校验过了。
 */
export async function compressImage(
  bytes: Uint8Array,
  mime: AllowedImageMime,
  maxEdge: number,
  forceCanvas = false,
): Promise<CompressedImage> {
  const { width, height } = await maxEdgeOf(bytes, mime);
  if (width > IMAGE_MAX_EDGE || height > IMAGE_MAX_EDGE) {
    throw new Error(`图片尺寸太大（${width}×${height}），最长边请压到 ${IMAGE_MAX_EDGE} 以内`);
  }
  if (typeof document === 'undefined' || (!forceCanvas && width <= maxEdge && height <= maxEdge === false)) {
    return { bytes, mime, width, height };
  }
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  const targetW = Math.max(1, Math.round(width * scale));
  const targetH = Math.max(1, Math.round(height * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return { bytes, mime, width, height };

  const url = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: mime }));
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('图片解码失败'));
      el.src = url;
    });
    ctx.drawImage(img, 0, 0, targetW, targetH);
    const outMime: AllowedImageMime = mime === 'image/gif' ? 'image/png' : mime;
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, outMime, 0.9));
    if (!blob) return { bytes, mime, width, height };
    const buf = new Uint8Array(await blob.arrayBuffer());
    return { bytes: buf, mime: outMime, width: targetW, height: targetH };
  } finally {
    URL.revokeObjectURL(url);
  }
}
