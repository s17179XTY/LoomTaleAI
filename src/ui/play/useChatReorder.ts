import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

const HOLD_MS = 280;
const SLOP = 9;
const HANDLE = '[data-chat-drag-handle]';
const ROW = '[data-chat-drag-row]';

type Slot = { element: HTMLElement; id: string; center: number };
type Press = {
  input: 'pointer' | 'touch'; ident: number; id: string; row: HTMLElement;
  handle: HTMLElement; atX: number; atY: number; x: number; y: number; timer: number;
  drag?: { slots: Slot[]; scroll: number; frame: number; over?: Slot; offset: number };
};

function rows(list: HTMLElement) { return Array.from(list.querySelectorAll<HTMLElement>(ROW)); }
function reduceMotion() { return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches; }
function glide(row: HTMLElement, delta: number): void {
  if (reduceMotion() || Math.abs(delta) < 1 || typeof row.animate !== 'function') return;
  row.animate([{ transform: 'translateY(' + delta + 'px)' }, { transform: 'translateY(0)' }],
    { duration: 190, easing: 'cubic-bezier(.2,.75,.25,1)' });
}

/** Tap still opens a chat; a stationary hold lifts it. Touch scrolling is intercepted only once lifted. */
export function useChatReorder(
  scrollRef: RefObject<HTMLDivElement>, enabled: boolean, listKey: string, ids: readonly string[],
  move: (source: string, destination: string) => void,
) {
  const before = useRef<Map<HTMLElement, number> | null>(null);
  const mover = useRef(move);
  useLayoutEffect(() => { mover.current = move; }, [move]);
  useLayoutEffect(() => {
    const positions = before.current;
    before.current = null;
    if (!positions) return;
    for (const [row, top] of positions) if (row.isConnected) glide(row, top - row.getBoundingClientRect().top);
  }, [ids]);

  useEffect(() => {
    const list = scrollRef.current;
    if (!enabled || !list) return;
    let press: Press | undefined;
    let clickBlock: { id: string; until: number } | undefined;

    function update(p: Press, autoscroll = false): Slot | undefined {
      const drag = p.drag;
      if (!drag) return;
      const bounds = list!.getBoundingClientRect();
      const inside = p.x >= bounds.left && p.x <= bounds.right && p.y >= bounds.top && p.y <= bounds.bottom;
      if (inside && autoscroll) {
        if (p.y - bounds.top < 32) list!.scrollTop -= 8;
        if (bounds.bottom - p.y < 32) list!.scrollTop += 8;
      }
      drag.offset = p.y - p.atY + list!.scrollTop - drag.scroll;
      p.row.style.transform = 'translateY(' + drag.offset + 'px)';
      const point = p.row.getBoundingClientRect().top - bounds.top + list!.scrollTop + p.row.offsetHeight / 2;
      let nearest: Slot | undefined;
      if (inside) for (const s of drag.slots) {
        if (!nearest || Math.abs(point - s.center) < Math.abs(point - nearest.center)) nearest = s;
      }
      const over = nearest?.id === p.id ? undefined : nearest;
      if (over !== drag.over) {
        drag.over?.element.removeAttribute('data-chat-drop-target');
        drag.over = over;
        over?.element.setAttribute('data-chat-drop-target', '');
      }
      return over;
    }

    function finish(drop = false, animate = true) {
      const p = press;
      press = undefined;
      if (!p) return;
      window.clearTimeout(p.timer);
      if (!p.drag) return;
      const dest = drop ? update(p) : undefined;
      window.cancelAnimationFrame(p.drag.frame);
      if (dest && animate && !reduceMotion()) {
        before.current = new Map(rows(list!).map((row) => [row, row.getBoundingClientRect().top]));
      }
      p.drag.over?.element.removeAttribute('data-chat-drop-target');
      p.row.removeAttribute('data-chat-dragging');
      p.row.style.removeProperty('transform');
      clickBlock = { id: p.id, until: performance.now() + 500 };
      if (dest) mover.current(p.id, dest.id);
      else if (animate) glide(p.row, p.drag.offset);
    }

    function begin(element: EventTarget | null, input: Press['input'], ident: number, x: number, y: number) {
      if (press || !(element instanceof Element)) return;
      const handle = element.closest<HTMLElement>(HANDLE);
      const row = handle?.closest<HTMLElement>(ROW);
      const id = row?.dataset.chatDragRow;
      if (!handle || !row || !id || !list!.contains(row) || (handle as HTMLButtonElement).disabled) return;
      clickBlock = undefined;
      const p: Press = { id, input, ident, row, handle, x, y, atX: x, atY: y, timer: 0 };
      press = p;
      p.timer = window.setTimeout(() => {
        if (press !== p || !row.isConnected) return;
        const top = list!.getBoundingClientRect().top - list!.scrollTop;
        const slots = rows(list!).map((element) => {
          const r = element.getBoundingClientRect();
          return { id: element.dataset.chatDragRow!, element, center: r.top - top + r.height / 2 };
        });
        if (slots.length < 2) return;
        const selection = window.getSelection();
        if (selection && list!.contains(selection.anchorNode)) selection.removeAllRanges();
        row.setAttribute('data-chat-dragging', '');
        if (input === 'pointer') {
          try { handle.setPointerCapture(ident); } catch { /* document listeners still own the drag */ }
        }
        const advance = () => {
          if (press !== p || !p.drag) return;
          update(p, true);
          p.drag.frame = requestAnimationFrame(advance);
        };
        p.drag = { slots, scroll: list!.scrollTop, offset: 0, frame: requestAnimationFrame(advance) };
      }, HOLD_MS);
    }

    function position(p: Press, x: number, y: number) {
      p.x = x;
      p.y = y;
      if (p.drag) update(p);
      else if (Math.hypot(x - p.atX, y - p.atY) > SLOP) finish();
    }
    const pointerDown = (event: PointerEvent) => {
      if (event.button === 0 && event.pointerType !== 'touch') begin(event.target, 'pointer', event.pointerId, event.clientX, event.clientY);
    };
    const pointerMove = (event: PointerEvent) => {
      if (press?.input === 'pointer' && press.ident === event.pointerId) position(press, event.clientX, event.clientY);
    };
    const pointerEnd = (event: PointerEvent) => {
      if (press?.input !== 'pointer' || press.ident !== event.pointerId) return;
      if (press.drag && event.type === 'pointerup') position(press, event.clientX, event.clientY);
      finish(event.type === 'pointerup');
    };
    const touchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) { finish(); return; }
      const t = event.touches[0];
      begin(event.target, 'touch', t.identifier, t.clientX, t.clientY);
    };
    const touchMove = (event: TouchEvent) => {
      if (press?.input !== 'touch') return;
      const t = Array.from(event.changedTouches).find((item) => item.identifier === press?.ident);
      if (!t) return;
      if (press.drag) {
        if (!event.cancelable) { finish(); return; }
        event.preventDefault();
      }
      position(press, t.clientX, t.clientY);
    };
    const touchEnd = (event: TouchEvent) => {
      if (press?.input !== 'touch') return;
      const t = Array.from(event.changedTouches).find((item) => item.identifier === press?.ident);
      if (!t) return;
      if (press.drag && event.cancelable) event.preventDefault();
      if (press.drag && event.type === 'touchend') position(press, t.clientX, t.clientY);
      finish(event.type === 'touchend');
    };
    const context = (event: Event) => {
      if (event.target instanceof Element && event.target.closest(HANDLE)) event.preventDefault();
    };
    const click = (event: MouseEvent) => {
      if (event.detail === 0 || !clickBlock || performance.now() > clickBlock.until || !(event.target instanceof Element)) return;
      if (event.target.closest<HTMLElement>(HANDLE)?.closest<HTMLElement>(ROW)?.dataset.chatDragRow === clickBlock.id) {
        event.preventDefault();
        event.stopPropagation();
        clickBlock = undefined;
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && press) { event.stopPropagation(); finish(); }
    };
    const blur = () => finish();

    list.addEventListener('pointerdown', pointerDown);
    document.addEventListener('pointermove', pointerMove);
    document.addEventListener('pointerup', pointerEnd);
    document.addEventListener('pointercancel', pointerEnd);
    list.addEventListener('touchstart', touchStart, { passive: true });
    list.addEventListener('touchmove', touchMove, { passive: false });
    list.addEventListener('touchend', touchEnd, { passive: false });
    list.addEventListener('touchcancel', touchEnd);
    list.addEventListener('contextmenu', context);
    list.addEventListener('click', click, true);
    document.addEventListener('keydown', escape, true);
    window.addEventListener('blur', blur);
    return () => {
      finish(false, false);
      before.current = null;
      list.removeEventListener('pointerdown', pointerDown);
      document.removeEventListener('pointermove', pointerMove);
      document.removeEventListener('pointerup', pointerEnd);
      document.removeEventListener('pointercancel', pointerEnd);
      list.removeEventListener('touchstart', touchStart);
      list.removeEventListener('touchmove', touchMove);
      list.removeEventListener('touchend', touchEnd);
      list.removeEventListener('touchcancel', touchEnd);
      list.removeEventListener('contextmenu', context);
      list.removeEventListener('click', click, true);
      document.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', blur);
    };
  }, [enabled, listKey, scrollRef]);

  return (id: string, offset: -1 | 1) => {
    const to = ids[ids.indexOf(id) + offset];
    const list = scrollRef.current;
    if (!to || !list || !ids.includes(id)) return;
    if (!reduceMotion()) before.current = new Map(rows(list).map((row) => [row, row.getBoundingClientRect().top]));
    move(id, to);
  };
}
