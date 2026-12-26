/** 轻量文件头校验供聊天显示和卡包读取共用；解码、裁切和编码在选图后才加载。 */
export const ALLOWED_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type AllowedImageMime = (typeof ALLOWED_IMAGE_MIMES)[number];

/** 原文件体积上限（压缩前）。手机照片动辄 3–8 MB，卡太小会让人以为「上传不了」 */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** 最长边上限（防解压炸弹） */
export const IMAGE_MAX_EDGE = 4096;

export function ascii(bytes: Uint8Array, start: number, len: number): string {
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
