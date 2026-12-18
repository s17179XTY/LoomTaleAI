import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type TouchEvent, type UIEvent, type WheelEvent } from 'react';

type Direction = 'top' | 'bottom';
const FOLLOW_DISTANCE = 48;
const EDGE_DISTANCE = 2;
const IDLE = 900;

function position(el: HTMLDivElement) {
  const end = Math.max(0, el.scrollHeight - el.clientHeight);
  // Safari can report negative or over-limit scrollTop during elastic overscroll.
  const top = Math.min(end, Math.max(0, el.scrollTop));
  return { top, end, atStart: top <= EDGE_DISTANCE, atEnd: end - top <= EDGE_DISTANCE };
}

export function usePlayScroll(chatId: string | null, visible: boolean, count: number, draft: string) {
  const ref = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const lastTop = useRef(0);
  const intent = useRef<{ direction: Direction; until: number } | null>(null);
  const touchY = useRef<number | null>(null);
  const idleTimer = useRef<number>();
  const [hint, setHint] = useState<Direction | null>(null);

  const clearTimer = useCallback(() => {
    window.clearTimeout(idleTimer.current);
    idleTimer.current = undefined;
  }, []);
  const hide = useCallback(() => {
    intent.current = null;
    clearTimer();
    setHint(null);
  }, [clearTimer]);
  useEffect(() => clearTimer, [clearTimer]);

  const jump = useCallback((direction: Direction) => {
    follow.current = direction === 'bottom';
    hide();
    const el = ref.current;
    if (!el) return;
    el.scrollTop = direction === 'bottom' ? position(el).end : 0;
    lastTop.current = position(el).top;
  }, [hide]);

  useLayoutEffect(() => { follow.current = true; }, [chatId]);
  useLayoutEffect(() => {
    touchY.current = null;
    const el = ref.current;
    lastTop.current = el ? position(el).top : 0;
    hide();
  }, [chatId, visible, hide]);
  useLayoutEffect(() => {
    if (visible && follow.current) jump('bottom');
  }, [chatId, visible, count, draft, jump]);

  function noteIntent(el: HTMLDivElement, direction: Direction) {
    const { atStart, atEnd } = position(el);
    if ((direction === 'top' && atStart) || (direction === 'bottom' && atEnd)) {
      hide();
      return;
    }
    intent.current = { direction, until: performance.now() + IDLE };
  }

  function onScroll({ currentTarget }: UIEvent<HTMLDivElement>) {
    const { top, end, atStart, atEnd } = position(currentTarget);
    const delta = top - lastTop.current;
    lastTop.current = top;
    const direction = delta < 0 ? 'top' : 'bottom';
    const motion = intent.current;
    const now = performance.now();
    const userMoved = Math.abs(delta) > 0.5 && motion?.direction === direction && now <= motion.until;
    follow.current = end - top <= FOLLOW_DISTANCE && !(userMoved && direction === 'top');
    if (atStart || atEnd) {
      hide();
      return;
    }
    if (!userMoved) {
      if (Math.abs(delta) > 0.5) hide();
      return;
    }
    intent.current = { direction, until: now + IDLE };
    setHint(direction);
    clearTimer();
    idleTimer.current = window.setTimeout(hide, IDLE);
  }

  const events = {
    onScroll,
    onPointerDown: hide,
    onWheel: (event: WheelEvent<HTMLDivElement>) => {
      if (event.deltaY && Math.abs(event.deltaY) >= Math.abs(event.deltaX)) {
        noteIntent(event.currentTarget, event.deltaY < 0 ? 'top' : 'bottom');
      }
    },
    onTouchStart: (event: TouchEvent<HTMLDivElement>) => {
      hide();
      touchY.current = event.touches.length === 1 ? event.touches[0].clientY : null;
    },
    onTouchMove: (event: TouchEvent<HTMLDivElement>) => {
      if (touchY.current === null || event.touches.length !== 1) return;
      const y = event.touches[0].clientY;
      const delta = touchY.current - y;
      if (Math.abs(delta) < 2) return;
      touchY.current = y;
      noteIntent(event.currentTarget, delta > 0 ? 'bottom' : 'top');
    },
    onTouchEnd: () => { touchY.current = null; },
    onTouchCancel: () => { touchY.current = null; },
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
        (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]'))) return;
      if (event.key === ' ' && event.target instanceof Element && event.target.closest('button, a, summary')) return;
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) {
        noteIntent(event.currentTarget, 'top');
      } else if (['ArrowDown', 'PageDown', 'End', ' '].includes(event.key)) {
        noteIntent(event.currentTarget, 'bottom');
      }
    },
  };
  return { ref, hint, events, hide, toTop: () => jump('top'), toBottom: () => jump('bottom') };
}
