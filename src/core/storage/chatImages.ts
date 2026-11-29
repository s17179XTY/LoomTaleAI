import { db } from './db';
import { assertUploadableImage, compressImage, IMAGE_MAX_BYTES, sniffImageMime, type AllowedImageMime } from './image';
import type { MessageRecord } from './types';

export const CHAT_IMAGE_ASSET_PREFIX = 'msgimg_';
export const MAX_CHAT_IMAGES = 4;
const MAX_CHAT_IMAGE_BYTES = 2 * 1024 * 1024;

export interface ChatImage {
  mime: AllowedImageMime;
  bytes: ArrayBuffer;
}

export async function prepareChatImage(file: File): Promise<ChatImage> {
  if (file.size > IMAGE_MAX_BYTES) throw new Error('单张原图不能超过 10 MB。');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const mime = assertUploadableImage(bytes);
  const image = await compressImage(bytes, mime, 1280, true);
  const outputMime = sniffImageMime(image.bytes);
  if (!outputMime || outputMime === 'image/gif') throw new Error('无法转换图片，请改用 PNG 或 JPEG。');
  if (image.bytes.byteLength > MAX_CHAT_IMAGE_BYTES) throw new Error('处理后的图片超过 2 MB，请缩小图片或改用 JPEG。');
  return { mime: outputMime, bytes: new Uint8Array(image.bytes).buffer };
}

export function validateChatImages(images: readonly ChatImage[]): void {
  if (images.length > MAX_CHAT_IMAGES) throw new Error(`每条消息最多发送 ${MAX_CHAT_IMAGES} 张图片。`);
  for (const { mime, bytes } of images) {
    if (bytes.byteLength > MAX_CHAT_IMAGE_BYTES || sniffImageMime(new Uint8Array(bytes)) !== mime) {
      throw new Error('图片无效或超过 2 MB，请重新选择。');
    }
  }
}

/** 聊天素材由单条消息拥有（不会与卡片或其他消息共享 asset ID）。 */
export async function deleteChatMessages(messages: MessageRecord[]): Promise<void> {
  const target = db;
  await target.transaction('rw', target.assets, target.messages, async () => {
    await target.messages.bulkDelete(messages.map((m) => m.id));
    const assetIds = messages.flatMap((m) => (m.imageAssetIds ?? []).filter((id) => id.startsWith(CHAT_IMAGE_ASSET_PREFIX)));
    if (assetIds.length) await target.assets.bulkDelete(assetIds);
  });
}
