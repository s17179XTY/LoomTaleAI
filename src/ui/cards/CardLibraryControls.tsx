import { useEffect, useRef, useState, type PointerEvent } from 'react';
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

interface Drag { id: string; pointerId: number; x: number; y: number; list: HTMLElement; frame: number }

export function CardReorder({ cards, move }: {
  cards: readonly CardRecord[];
  move: (source: string, destination: string) => void;
}) {
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const active = useRef<Drag | null>(null);
  useEffect(() => () => {
    if (active.current) window.cancelAnimationFrame(active.current.frame);
    active.current = null;
  }, []);

  function hit(drag: Drag) {
    const el = document.elementFromPoint(drag.x, drag.y)?.closest<HTMLElement>('[data-card-reorder-row]');
    return el && drag.list.contains(el) ? el.dataset.cardReorderRow ?? null : null;
  }

  function advance() {
    const drag = active.current;
    if (!drag) return;
    const { top, bottom } = drag.list.getBoundingClientRect();
    if (drag.y >= top && drag.y <= bottom) {
      if (drag.y - top < 34) drag.list.scrollTop -= 9;
      if (bottom - drag.y < 34) drag.list.scrollTop += 9;
    }
    setOver(hit(drag));
    drag.frame = window.requestAnimationFrame(advance);
  }

  function start(event: PointerEvent<HTMLButtonElement>, id: string) {
    if (event.button !== 0 || active.current) return;
    const list = event.currentTarget.closest('main');
    if (!list) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    active.current = {
      id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, list,
      frame: window.requestAnimationFrame(advance),
    };
    setDragging(id);
  }

  function position(event: PointerEvent<HTMLButtonElement>) {
    const drag = active.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    return drag;
  }

  function finish(event: PointerEvent<HTMLButtonElement>, drop = false) {
    const drag = position(event);
    if (!drag) return;
    window.cancelAnimationFrame(drag.frame);
    active.current = null;
    setDragging(null);
    setOver(null);
    if (drop) {
      const target = hit(drag);
      if (target) move(drag.id, target);
    }
  }

  return cards.map((card, index) => {
    const step = (offset: number) => {
      const target = cards[index + offset];
      if (target) move(card.id, target.id);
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
            step(event.key === 'ArrowUp' ? -1 : 1);
          }}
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
          disabled={index === 0} onClick={() => step(-1)}><LibraryIcon icon="up" /></button>
        <button type="button" className="dsh-chip card-library-icon-control" aria-label={'下移：' + card.name}
          disabled={index === cards.length - 1} onClick={() => step(1)}><LibraryIcon icon="down" /></button>
      </article>
    );
  });
}
