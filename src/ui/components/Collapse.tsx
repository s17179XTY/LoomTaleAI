import { useId, useState, type ReactNode } from 'react';

export default function Collapse({ summary, children, defaultOpen = false }: {
  summary: string; children: ReactNode; defaultOpen?: boolean;
}) {
  const contentId = useId();
  const [state, setState] = useState(defaultOpen ? 'initial' : 'closed');
  const open = state !== 'closed';
  return (
    <div className="dsh-panel my-2 overflow-hidden">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? contentId : undefined}
        onClick={() => setState((current) => current === 'closed' ? 'opened' : 'closed')}
        className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-[0.82em] font-medium text-[var(--dsh-blue)] active:opacity-70"
      >
        <span aria-hidden="true" className="dsh-disclosure-arrow text-[10px]">{'▶'}</span>
        <span className="flex-1">{summary || '详情'}</span>
      </button>
      {open && (
        <div id={contentId} data-motion={state === 'opened' ? 'popover' : undefined} className="px-3.5 pb-3 pt-0.5 text-[0.86em] leading-relaxed text-slate-600">
          {children}
        </div>
      )}
    </div>
  );
}
