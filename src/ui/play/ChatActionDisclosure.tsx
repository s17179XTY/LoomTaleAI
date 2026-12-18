import { useLayoutEffect, useRef, type ReactNode } from 'react';
import './chatActions.css';

function makeRoom(panel: HTMLDivElement, behavior: ScrollBehavior) {
  const scroller = panel.closest<HTMLElement>('[data-chat-action-scroll]');
  if (!scroller) return;
  const area = scroller.getBoundingClientRect();
  const row = panel.getBoundingClientRect();
  const clipped = row.bottom - area.bottom;
  // Only reveal the menu that is still beside the viewport, without jumping to an offscreen row.
  if (clipped > 1 && row.top < area.bottom + 4) {
    scroller.scrollBy({ top: clipped + 4, behavior });
  }
}

/** Remain mounted so opening and closing can both transition without leaving hidden controls tabbable. */
export default function ChatActionDisclosure({ id, open, label, className, children }: {
  id: string;
  open: boolean;
  label: string;
  className: string;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (open && panel.current && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      makeRoom(panel.current, 'instant');
    }
  }, [open]);
  return (
    <div ref={panel} id={id} role="group" aria-label={label} aria-hidden={!open}
      onTransitionEnd={(event) => {
        if (open && event.target === event.currentTarget && event.propertyName === 'grid-template-rows') {
          makeRoom(event.currentTarget, 'smooth');
        }
      }}
      data-open={open} className="dsh-chat-action-disclosure">
      <div className="dsh-chat-action-clip">
        <div className={'dsh-chat-action-content ' + className}>{children}</div>
      </div>
    </div>
  );
}
