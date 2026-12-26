import type { PackageAsset } from './package';
import { BUILTIN_COVER_SVG } from './builtinCover';
import { IMAGE_MAX_BYTES, IMAGE_MAX_EDGE, sniffImageMime } from '../storage/imageHeader';

/** 把卡片实际封面转为 PNG；不能转时抛错，避免静默导出空白图。 */
export async function coverImageToPng(asset: PackageAsset): Promise<Uint8Array> {
  if (asset.bytes.byteLength === 0 || asset.bytes.byteLength > IMAGE_MAX_BYTES) {
    throw new Error('封面为空或超过 10 MB，无法导出 PNG');
  }
  const mime = sniffImageMime(asset.bytes);
  const isBuiltinSvg = asset.mime === 'image/svg+xml' && new TextDecoder().decode(asset.bytes) === BUILTIN_COVER_SVG;
  if (!mime && !isBuiltinSvg) throw new Error('封面格式不受支持，请更换为 PNG、JPEG、WebP 或 GIF');
  if (mime === 'image/png') return asset.bytes;
  if (typeof document === 'undefined') throw new Error('当前环境无法转换封面图片');

  const url = URL.createObjectURL(new Blob([asset.bytes as unknown as BlobPart], { type: mime ?? 'image/svg+xml' }));
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error('封面图片解码失败，请重新上传'));
      element.src = url;
    });
    const width = image.naturalWidth;
    const height = image.naturalHeight;
    if (!width || !height || width > IMAGE_MAX_EDGE || height > IMAGE_MAX_EDGE) {
      throw new Error('封面图片尺寸无效或过大，无法导出 PNG');
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('当前环境无法转换封面图片');
    context.drawImage(image, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('封面转换失败，请重新上传');
    const result = new Uint8Array(await blob.arrayBuffer());
    if (sniffImageMime(result) !== 'image/png') throw new Error('封面转换失败，请重新上传');
    return result;
  } finally {
    URL.revokeObjectURL(url);
  }
}
