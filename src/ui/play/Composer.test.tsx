import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import Composer from './Composer';
import { useComposer } from '../../state/useComposer';

describe('聊天图片草稿', () => {
  it('有独立的图片调整入口；取消调整不会移除或替换草稿', async () => {
    const key = 'image-edit-test';
    const image = { mime: 'image/png' as const, bytes: Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10).buffer };
    useComposer.getState().setImages(key, [image]);
    const dialog = HTMLDialogElement.prototype;
    Object.defineProperties(dialog, {
      showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.setAttribute('open', ''); } },
      close: { configurable: true, value: function (this: HTMLDialogElement) { this.removeAttribute('open'); } },
    });
    try {
      const onSend = vi.fn();
      render(<Composer draftKey={key} onSend={onSend} />);
      fireEvent.click(screen.getByRole('button', { name: '调整图片 1' }));
      expect(await screen.findByRole('dialog', { name: '调整图片 1' })).toBeTruthy();
      expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: '取消' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(useComposer.getState().images[key][0]).toBe(image);
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
      expect(onSend).toHaveBeenCalledWith('', [image]);
    } finally {
      Reflect.deleteProperty(dialog, 'showModal');
      Reflect.deleteProperty(dialog, 'close');
      useComposer.getState().clear(key);
    }
  });
});
