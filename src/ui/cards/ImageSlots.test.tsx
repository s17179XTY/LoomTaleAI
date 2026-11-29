import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyCardJson } from '../../core/cards/spec';
import ImageSlots from './ImageSlots';

const account = vi.hoisted(() => ({ username: 'image-test' as string | null }));
vi.mock('../../state/useSync', () => ({ useSync: (select: (s: typeof account) => unknown) => select(account) }));
vi.mock('../../state/useNav', () => ({ useNav: () => vi.fn() }));

const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='), (char) => char.charCodeAt(0));
const path = 'assets/cover.png';
const pkg = { json: { ...emptyCardJson('测试卡片'), cover: path }, texts: [], assets: [{ path, mime: 'image/png', bytes: png }] };

function stubImageBrowser() {
  vi.stubGlobal('Image', class {
    naturalWidth = 1200;
    naturalHeight = 800;
    onload = () => {};
    #src = '';
    set src(value: string) { this.#src = value; queueMicrotask(() => this.onload()); }
    get src() { return this.#src; }
  });
  // jsdom 不实现原生 dialog 的这俩方法，也不实现 canvas。
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true; },
    close(this: HTMLDialogElement) { this.open = false; },
  });
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => {
    callback({ size: png.length, arrayBuffer: async () => new Uint8Array(png).buffer } as Blob);
  });
  return drawImage;
}

afterEach(() => {
  account.username = 'image-test';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('卡片图片调整', () => {
  it('未登录仍显示现有图片，但上传、调整都不可用', () => {
    account.username = null;
    const { container } = render(<ImageSlots pkg={pkg} onChange={vi.fn()} />);
    expect(container.querySelector('img')).not.toBeNull();
    expect((screen.getByTestId('upload-cover') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '调整封面' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('裁切预览的取消不改包，应用才写入同一个封面槽位', async () => {
    const drawImage = stubImageBrowser();
    const change = vi.fn();
    render(<ImageSlots pkg={pkg} onChange={change} />);
    fireEvent.click(screen.getByRole('button', { name: '调整封面' }));
    await screen.findByRole('dialog', { name: '调整封面' });
    const aspect = await screen.findByLabelText('裁切比例');
    fireEvent.change(aspect, { target: { value: 'square' } });
    fireEvent.change(screen.getByLabelText('缩放'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(change).not.toHaveBeenCalled();
    expect(drawImage).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '调整封面' }));
    fireEvent.change(await screen.findByLabelText('裁切比例'), { target: { value: 'square' } });
    fireEvent.change(screen.getByLabelText('缩放'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('水平位置'), { target: { value: '1' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '应用' })));
    await waitFor(() => expect(change).toHaveBeenCalledTimes(1));
    expect(drawImage.mock.calls[0].slice(1)).toEqual([800, 200, 400, 400, 0, 0, 400, 400]);
    const next = change.mock.calls[0][0];
    expect(next.json.cover).toBe(path);
    expect(next.assets).toHaveLength(1);
    expect(next.assets[0].path).toBe(path);
  });

  it('选择新图先预览，原图比例直接应用会放进空封面槽', async () => {
    const drawImage = stubImageBrowser();
    const change = vi.fn();
    const fresh = { json: emptyCardJson('新卡片'), texts: [], assets: [] };
    const { container } = render(<ImageSlots pkg={fresh} onChange={change} />);
    const file = new File([new Uint8Array(png)], '原图.png', { type: 'image/png' });
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array(png).buffer });
    fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [file] } });
    expect(await screen.findByLabelText('裁切比例')).toHaveProperty('value', 'original');
    expect(change).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '应用' })));
    expect(drawImage).not.toHaveBeenCalled();
    expect(change.mock.calls[0][0]).toEqual({ ...fresh, json: { ...fresh.json, cover: path }, assets: pkg.assets });
  });
});
