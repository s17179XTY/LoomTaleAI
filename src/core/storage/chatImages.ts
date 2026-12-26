import { db } from './db';
import { IMAGE_MAX_BYTES, sniffImageMime, type AllowedImageMime } from './imageHeader';
import type { CompressedImage, ImageFraming } from './image';
import type { MessageRecord } from './types';

export const CHAT_IMAGE_ASSET_PREFIX = 'msgimg_';
export const MAX_CHAT_IMAGES = 4;
export const CHAT_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const CHAT_IMAGE_MAX_EDGE = 1280;

export interface ChatImage {
  mime: AllowedImageMime;
  bytes: ArrayBuffer;
}

/** 原图与取景只存在于本机草稿；消息素材库和模型只接收渲染过的 bytes。 */
export interface ChatImageDraft extends ChatImage {
  original?: ArrayBuffer;
  framing?: ImageFraming;
}

export function chatImageDraft(image: CompressedImage, original: ArrayBuffer, framing?: ImageFraming): ChatImageDraft {
  return { mime: image.mime, bytes: new Uint8Array(image.bytes).buffer, original, framing };
}

export async function prepareChatImage(file: File): Promise<ChatImageDraft> {
  if (file.size > IMAGE_MAX_BYTES) throw new Error('单张原图不能超过 10 MB。');
  const { openCardImage, renderCardImage } = await import('./image');
  const original = await file.arrayBuffer();
  const source = await openCardImage(new Uint8Array(original));
  try {
    const image = await renderCardImage(source, CHAT_IMAGE_MAX_EDGE, { zoom: 1, x: 0.5, y: 0.5 }, CHAT_IMAGE_MAX_BYTES);
    return chatImageDraft(image, original);
  } finally {
    source.release();
  }
}

export function validateChatImages(images: readonly ChatImage[]): void {
  if (images.length > MAX_CHAT_IMAGES) throw new Error(`每条消息最多发送 ${MAX_CHAT_IMAGES} 张图片。`);
  for (const { mime, bytes } of images) {
    if (bytes.byteLength > CHAT_IMAGE_MAX_BYTES || sniffImageMime(new Uint8Array(bytes)) !== mime) {
      throw new Error('图片无效或超过 2 MB，请重新选择。');
    }
  }
}

/** 聊天素材由单条消息拥有（不会与卡片或其他消息共享 asset ID）。 */
export async function deleteChatMessages(messages: MessageRecord[], target = db): Promise<void> {
  await target.transaction('rw', target.assets, target.messages, async () => {
    await target.messages.bulkDelete(messages.map((m) => m.id));
    const assetIds = messages.flatMap((m) => (m.imageAssetIds ?? []).filter((id) => id.startsWith(CHAT_IMAGE_ASSET_PREFIX)));
    if (assetIds.length) await target.assets.bulkDelete(assetIds);
  });
}
