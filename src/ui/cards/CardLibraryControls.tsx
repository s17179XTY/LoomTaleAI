import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import type { CardRecord } from '../../core/storage/types';

type IconType = 'search' | 'close' | 'sort' | 'select' | 'more' | 'grip' | 'up' | 'down' | 'chevron';
const paths: Record<IconType, string> = {
  search: 'M15.7 15.7 21 21M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z',
  close: 'm6 6 12 12M18 6 6 18',
  sort: 'M4 6h16M4 12h12M4 18h8',
  select: 'M8 12l3 3 5-6M6 3h12a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3Z',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  grip: 'M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01',
  up: 'M12 20V4m-6 6 6-6 6 6',
  down: 'M12 4v16m-6-6 6 6 6-6',
  chevron: 'm7 10 5 5 5-5',
};

export function LibraryIcon({ icon }: { icon: IconType }) {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={icon === 'more' || icon === 'grip' ? 3.5 : 1.7} strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[icon]} />
    </svg>
  );
}

interface OrderSlot { id: string; top: number; bottom: number }

interface Drag {
  id: string;
  pointerId: number;
  x: number;
  y: number;
  startY: number;
  startScrollTop: number;
  list: HTMLElement;
  row: HTMLElement;
  slots: OrderSlot[];
  frame: number;
}

const ORDER_ROW = '[data-card-reorder-row]';
const EDGE = 34;
const EDGE_SPEED = 9;
const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

export function CardReorder({ cards, move }: {
  cards: readonly CardRecord[];
  move: (source: string, destination: string) => void;
}) {
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const active = useRef<Drag | null>(null);
  const beforeMove = useRef<Map<HTMLElement, number> | null>(null);
  const settles = useRef(new Set<Animation>());

  useEffect(() => {
    const animations = settles.current;
    return () => {
      const drag = active.current;
      if (drag) window.cancelAnimationFrame(drag.frame);
      active.current = null;
      for (const animation of animations) animation.cancel();
      animations.clear();
    };
  }, []);

  // Snapshot before React updates the order, then ease each row from its
  // previous visual position to its new layout position before paint.
  function capturePositions(list: HTMLElement) {
    beforeMove.current = reducedMotion() ? null : new Map(
      Array.from(list.querySelectorAll<HTMLElement>(ORDER_ROW), (row) => [row, row.getBoundingClientRect().top]),
    );
    for (const animation of settles.current) animation.cancel();
    settles.current.clear();
  }

  useLayoutEffect(() => {
    const previous = beforeMove.current;
    beforeMove.current = null;
    if (!previous || reducedMotion()) return;

    const distances = Array.from(previous, ([row, oldTop]) => ({
      row, delta: oldTop - row.getBoundingClientRect().top,
    }));
    for (const { row, delta } of distances) {
      if (!row.isConnected || Math.abs(delta) < 1 || typeof row.animate !== 'function') continue;
      const animation = row.animate([
        { transform: 'translateY(' + delta + 'px)' }, { transform: 'translateY(0)' },
      ], { duration: 190, easing: 'cubic-bezier(.22,.75,.3,1)' });
      settles.current.add(animation);
      animation.addEventListener('finish', () => settles.current.delete(animation), { once: true });
    }
  }, [cards, dragging]);

  function updateDrag(drag: Drag, bounds = drag.list.getBoundingClientRect()) {
    // Scroll offset keeps the row directly underneath the same grip point
    // even while the list scrolls at an edge. Transform doesn't move its slot.
    const offset = drag.y - drag.startY + drag.list.scrollTop - drag.startScrollTop;
    drag.row.style.setProperty('--card-drag-y', offset + 'px');

    if (drag.x < bounds.left || drag.x > bounds.right || drag.y < bounds.top || drag.y > bounds.bottom) {
      setOver(null);
      return null;
    }
    const y = drag.y - bounds.top + drag.list.scrollTop;
    // Compare only to the original slots, never the transformed row under
    // the pointer. Otherwise it would obscure every potential destination.
    const slot = drag.slots.find(({ top, bottom }, index) =>
      (index === 0 || y >= (drag.slots[index - 1].bottom + top) / 2) &&
      (index === drag.slots.length - 1 || y < (bottom + drag.slots[index + 1].top) / 2),
    );
    const target = slot && slot.id !== drag.id ? slot.id : null;
    setOver(target);
    return target;
  }

  function advance() {
    const drag = active.current;
    if (!drag) return;
    const bounds = drag.list.getBoundingClientRect();
    if (drag.x >= bounds.left && drag.x <= bounds.right && drag.y >= bounds.top && drag.y <= bounds.bottom) {
      if (drag.y - bounds.top < EDGE) drag.list.scrollTop -= EDGE_SPEED;
      else if (bounds.bottom - drag.y < EDGE) drag.list.scrollTop += EDGE_SPEED;
    }
    updateDrag(drag, bounds);
    drag.frame = window.requestAnimationFrame(advance);
  }

  function start(event: PointerEvent<HTMLButtonElement>, id: string) {
    if (event.button !== 0 || active.current) return;
    const list = event.currentTarget.closest('main');
    const row = event.currentTarget.closest<HTMLElement>(ORDER_ROW);
    if (!list || !row) return;

    event.preventDefault();
    if (event.pointerType === 'mouse') event.currentTarget.focus({ preventScroll: true });
    const selection = window.getSelection();
    if (selection && (list.contains(selection.anchorNode) || list.contains(selection.focusNode))) {
      selection.removeAllRanges();
    }
    for (const animation of settles.current) animation.cancel();
    settles.current.clear();

    const origin = list.getBoundingClientRect().top - list.scrollTop;
    const slots = Array.from(list.querySelectorAll<HTMLElement>(ORDER_ROW), (item) => {
      const { top, bottom } = item.getBoundingClientRect();
      return { id: item.dataset.cardReorderRow!, top: top - origin, bottom: bottom - origin };
    });

    event.currentTarget.setPointerCapture(event.pointerId);
    active.current = {
      id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, startY: event.clientY,
      startScrollTop: list.scrollTop, list, row, slots,
      frame: window.requestAnimationFrame(advance),
    };
    setDragging(id);
  }

  function position(event: PointerEvent<HTMLButtonElement>) {
    const drag = active.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    return updateDrag(drag);
  }

  function finish(event: PointerEvent<HTMLButtonElement>, drop = false) {
    const drag = active.current;
    if (!drag || drag.pointerId !== event.pointerId) return;

    const target = drop ? position(event) : null;
    window.cancelAnimationFrame(drag.frame);
    capturePositions(drag.list);
    drag.row.style.removeProperty('--card-drag-y');
    active.current = null;
    setDragging(null);
    setOver(null);
    if (target) move(drag.id, target);
  }

  return cards.map((card, index) => {
    const step = (offset: number, control: HTMLElement) => {
      const target = cards[index + offset];
      const list = control.closest('main');
      if (!target || !list || active.current) return;
      capturePositions(list);
      move(card.id, target.id);
    };
    return (
      <article key={card.id} data-card-reorder-row={card.id}
        className="dsh-card card-library-reorder-row" data-dragging={dragging === card.id || undefined}
        data-drop-target={(over === card.id && dragging !== card.id) || undefined}>
        <button type="button" className="dsh-chip card-library-icon-control card-library-grip"
          aria-label={'拖动排序：' + card.name} title="拖动，或使用向上／向下方向键"
          aria-keyshortcuts="ArrowUp ArrowDown"
          onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            event.preventDefault();
            step(event.key === 'ArrowUp' ? -1 : 1, event.currentTarget);
          }}
          onContextMenu={(event) => event.preventDefault()}
          onPointerDown={(event) => start(event, card.id)}
          onPointerMove={position} onPointerUp={(event) => finish(event, true)}
          onPointerCancel={finish} onLostPointerCapture={finish}
        ><LibraryIcon icon="grip" /></button>
        <span className="card-library-reorder-number" aria-hidden="true">{index + 1}</span>
        <div className="card-library-reorder-name">
          <h2>{card.name}</h2>
          {card.author && <span className="card-library-author">{card.author}</span>}
        </div>
        <button type="button" className="dsh-chip card-library-icon-control" aria-label={'上移：' + card.name}
          disabled={index === 0} onClick={(event) => step(-1, event.currentTarget)}><LibraryIcon icon="up" /></button>
        <button type="button" className="dsh-chip card-library-icon-control" aria-label={'下移：' + card.name}
          disabled={index === cards.length - 1} onClick={(event) => step(1, event.currentTarget)}><LibraryIcon icon="down" /></button>
      </article>
    );
  });
}
