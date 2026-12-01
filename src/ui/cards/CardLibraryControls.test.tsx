import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import type { CardRecord } from '../../core/storage/types';
import { CardReorder } from './CardLibraryControls';

const initial = [
  { id: 'first', name: '晨潮' },
  { id: 'second', name: '星桥' },
  { id: 'third', name: '远山' },
] as CardRecord[];

function Harness() {
  const [cards, setCards] = useState(initial);
  return (
    <main>
      <CardReorder cards={cards} move={(source, target) => setCards((current) => {
        const next = [...current];
        const from = next.findIndex((card) => card.id === source);
        const to = next.findIndex((card) => card.id === target);
        if (from !== to && from >= 0 && to >= 0) next.splice(to, 0, ...next.splice(from, 1));
        return next;
      })} />
    </main>
  );
}

function rect(x: number, y: number, width: number, height: number): DOMRect {
  return new DOMRect(x, y, width, height);
}

function pointer(target: HTMLElement, type: string, y: number) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { pointerId: 1, pointerType: 'touch', button: 0, clientX: 32, clientY: y });
  fireEvent(target, event);
  return event;
}

function grab() {
  render(<Harness />);
  const handle = screen.getByRole('button', { name: '拖动排序：晨潮' });
  Object.defineProperty(handle, 'setPointerCapture', { configurable: true, value: vi.fn() });
  return { handle, row: handle.closest('article')!, list: screen.getByRole('main') };
}

function names() {
  return within(screen.getByRole('main')).getAllByRole('heading').map((item) => item.textContent);
}

let reduced = false;
let animation: ReturnType<typeof vi.fn>;
let previousAnimate: PropertyDescriptor | undefined;
let previousHit: PropertyDescriptor | undefined;

beforeEach(() => {
  reduced = false;
  vi.stubGlobal('matchMedia', () => ({ matches: reduced }));
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(42);
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.tagName === 'MAIN') return rect(0, 80, 390, 260);
    const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : -1;
    const dragOffset = parseFloat(this.style.getPropertyValue('--card-drag-y')) || 0;
    return rect(14, 100 + index * 65 - (this.parentElement?.scrollTop ?? 0) + dragOffset, 362, 55);
  });
  previousHit = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: (_x: number, y: number) => screen.getByRole('main').children[Math.floor((y - 100) / 65)] ?? null,
  });
  animation = vi.fn(() => ({ cancel: vi.fn(), addEventListener: vi.fn() }));
  previousAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate');
  Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animation });
});

afterEach(() => {
  if (previousAnimate) Object.defineProperty(HTMLElement.prototype, 'animate', previousAnimate);
  else Reflect.deleteProperty(HTMLElement.prototype, 'animate');
  if (previousHit) Object.defineProperty(document, 'elementFromPoint', previousHit);
  else Reflect.deleteProperty(document, 'elementFromPoint');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Classic 卡片拖动', () => {
  it('阻止拖动选字，并在抬手前让卡片跟随触点', () => {
    const { handle, row, list } = grab();
    const start = pointer(handle, 'pointerdown', 120);
    expect(start.defaultPrevented).toBe(true);
    expect(row.hasAttribute('data-dragging')).toBe(true);
    pointer(handle, 'pointermove', 192);
    expect(row.style.getPropertyValue('--card-drag-y')).toBe('72px');
    list.scrollTop = 40;
    pointer(handle, 'pointermove', 192);
    expect(row.style.getPropertyValue('--card-drag-y')).toBe('112px');
    expect(row.getBoundingClientRect().top).toBe(172);
    expect(names()).toEqual(['晨潮', '星桥', '远山']);
    pointer(handle, 'pointercancel', 192);
    expect(row.hasAttribute('data-dragging')).toBe(false);
    expect(row.style.getPropertyValue('--card-drag-y')).toBe('');
    expect(names()).toEqual(['晨潮', '星桥', '远山']);
  });

  it('放手后保存新顺序，并让位置变化的卡片平滑就位', () => {
    const { handle, row } = grab();
    pointer(handle, 'pointerdown', 120);
    pointer(handle, 'pointermove', 192);
    pointer(handle, 'pointerup', 192);
    expect(names()).toEqual(['星桥', '晨潮', '远山']);
    expect(row.style.getPropertyValue('--card-drag-y')).toBe('');
    expect(animation).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ transform: 'translateY(65px)' })]), expect.objectContaining({ duration: 190 }),
    );
  });

  it('减少动态效果时仍跟手和正常排序，不播放落位动画', () => {
    reduced = true;
    const { handle, row } = grab();
    pointer(handle, 'pointerdown', 120);
    pointer(handle, 'pointermove', 192);
    expect(row.style.getPropertyValue('--card-drag-y')).toBe('72px');
    pointer(handle, 'pointerup', 192);
    expect(names()).toEqual(['星桥', '晨潮', '远山']);
    expect(animation).not.toHaveBeenCalled();
  });
});
