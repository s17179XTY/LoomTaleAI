import { afterEach, describe, expect, it, vi } from 'vitest';
import * as images from './image';

const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='), (char) => char.charCodeAt(0));
const webp = Uint8Array.from('RIFF....WEBP', (char) => char.charCodeAt(0));

function canvas(outputs: Uint8Array[]) {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => {
    const bytes = outputs.shift()!;
    callback({ size: bytes.length, arrayBuffer: async () => new Uint8Array(bytes).buffer } as Blob);
  });
  return { drawImage, toBlob };
}

function source(bytes: Uint8Array, width: number, height: number) {
  return {
    bytes, mime: images.assertUploadableImage(bytes),
    image: { naturalWidth: width, naturalHeight: height } as HTMLImageElement,
    release: () => {},
  };
}

afterEach(() => vi.restoreAllMocks());

describe('卡片图片质量与裁切', () => {
  it('不裁切且满足上限的清晰封面保留无隐私元数据的 PNG 原字节', async () => {
    const art = source(png, 1800, 1200);
    const { toBlob } = canvas([]);
    const out = await images.renderCardImage(art, images.COVER_MAX_EDGE, { zoom: 1, x: 0.5, y: 0.5 });
    expect(out).toEqual({ bytes: png, mime: 'image/png', width: 1800, height: 1200 });
    expect(out.bytes).toBe(png);
    expect(toBlob).not.toHaveBeenCalled();
  });

  it('不直存带文字元数据的 PNG 或可能包含定位的 JPEG', async () => {
    const pngWithText = new Uint8Array(png.length + 13);
    pngWithText.set(png.subarray(0, -12));
    pngWithText.set([0, 0, 0, 1, 0x74, 0x45, 0x58, 0x74, 0, 0, 0, 0, 0], png.length - 12);
    pngWithText.set(png.subarray(-12), png.length + 1);
    const { toBlob } = canvas([png, jpeg]);
    const settings = { zoom: 1, x: 0.5, y: 0.5 };
    const first = await images.renderCardImage(source(pngWithText, 700, 700), images.COVER_MAX_EDGE, settings);
    const second = await images.renderCardImage(source(jpeg, 700, 700), images.COVER_MAX_EDGE, settings);
    expect(first.bytes).toEqual(png);
    expect(second.bytes).not.toBe(jpeg);
    expect(toBlob.mock.calls.map(([, mime]) => mime)).toEqual(['image/png', 'image/jpeg']);
  });

  it('即使浏览器能解码，也不直存会被导出验证拒绝的 PNG', async () => {
    const invalidCrc = png.slice();
    invalidCrc[invalidCrc.length - 13] ^= 1;
    const { toBlob } = canvas([png]);
    const out = await images.renderCardImage(source(invalidCrc, 800, 800), images.COVER_MAX_EDGE, { zoom: 1, x: 0.5, y: 0.5 });
    expect(toBlob).toHaveBeenCalledTimes(1);
    expect(out.bytes).toEqual(png);
  });

  it('限制竖图和横图的最长边，头像仍可保留 512 像素', async () => {
    const { drawImage } = canvas([jpeg, jpeg, jpeg]);
    const framing = { zoom: 1, x: 0.5, y: 0.5 };
    const portrait = await images.renderCardImage(source(jpeg, 1600, 3200), images.COVER_MAX_EDGE, framing);
    const landscape = await images.renderCardImage(source(jpeg, 3200, 1600), images.COVER_MAX_EDGE, framing);
    const avatar = await images.renderCardImage(source(jpeg, 1024, 1024), images.AVATAR_MAX_EDGE, framing);
    expect([portrait.width, portrait.height]).toEqual([960, 1920]);
    expect([landscape.width, landscape.height]).toEqual([1920, 960]);
    expect([avatar.width, avatar.height]).toEqual([512, 512]);
    expect(drawImage.mock.calls[0].slice(1)).toEqual([0, 0, 1600, 3200, 0, 0, 960, 1920]);
  });

  it('从原图像素按裁切比例、缩放和位置取样，不放大小图', async () => {
    const art = source(png, 1200, 800);
    const { drawImage, toBlob } = canvas([png]);
    const out = await images.renderCardImage(art, images.COVER_MAX_EDGE, { aspect: 1, zoom: 2, x: 1, y: 0 });
    expect(drawImage).toHaveBeenCalledWith(art.image, 800, 0, 400, 400, 0, 0, 400, 400);
    expect(toBlob.mock.calls[0][1]).toBe('image/png');
    expect(out).toEqual({ bytes: png, mime: 'image/png', width: 400, height: 400 });
  });

  it('限制裁切位置和倍数，原图比例 1× 时不裁', () => {
    expect(images.getImageCrop(1920, 1200, { zoom: 1, x: 1, y: 0 })).toEqual({ x: 0, y: 0, width: 1920, height: 1200 });
    expect(images.getImageCrop(1200, 900, { aspect: 1, zoom: 9, x: 3, y: -1 })).toEqual({ x: 900, y: 0, width: 300, height: 300 });
  });

  it('过大的 PNG 用可保留透明度的 WebP 并为加密格式留空间', async () => {
    const tooLarge = new Uint8Array(8 * 1024 * 1024);
    tooLarge.set(png);
    const { toBlob } = canvas([tooLarge, webp]);
    const out = await images.renderCardImage(source(tooLarge, 1600, 1600), images.COVER_MAX_EDGE, { zoom: 1, x: 0.5, y: 0.5 });
    expect(toBlob.mock.calls.map(([, mime]) => mime)).toEqual(['image/png', 'image/webp']);
    expect(out).toEqual({ bytes: webp, mime: 'image/webp', width: 1600, height: 1600 });
  });
});
