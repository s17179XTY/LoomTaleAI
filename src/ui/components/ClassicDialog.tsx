import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

interface Choice {
  value: string;
  label: string;
  kind?: 'primary' | 'danger';
}

interface Request {
  title: string;
  detail: ReactNode;
  choices: Choice[];
}

function ClassicDialog({ request, close }: { request: Request; close: (value: string | null) => void }) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current;
    const opener = document.activeElement;
    node?.showModal();
    cancel.current?.focus();
    return () => {
      if (node?.open) node.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  const dangerous = request.choices.some((choice) => choice.kind === 'danger');
  return (
    <dialog ref={dialog} role={dangerous ? 'alertdialog' : 'dialog'}
      aria-modal="true" aria-labelledby={id + '-title'} aria-describedby={id + '-detail'}
      onCancel={(event) => { event.preventDefault(); close(null); }}
      onClick={(event) => { if (event.currentTarget === event.target) close(null); }}
      className="dsh-card dsh-float fixed inset-0 m-auto max-h-[min(80dvh,36rem)] w-[calc(100%-2rem)] max-w-sm overflow-auto p-0 text-slate-800 backdrop:bg-black/45">
      <div data-motion="panel" className="p-5">
        <h2 id={id + '-title'} className="break-words text-[16px] font-semibold">{request.title}</h2>
        <div id={id + '-detail'} className="mt-2 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-slate-600">
          {request.detail}
        </div>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button ref={cancel} type="button" className="dsh-btn-ghost min-h-11 px-4 text-[13px]" onClick={() => close(null)}>取消</button>
          {request.choices.map(({ value, label, kind }) => (
            <button key={value} type="button" onClick={() => close(value)}
              className={'min-h-11 px-4 text-[13px] ' + (kind === 'danger'
                ? 'dsh-btn-ghost border-red-100 bg-red-50 text-red-700 font-semibold'
                : kind === 'primary' ? 'dsh-btn' : 'dsh-btn-ghost')}>
              {label}
            </button>
          ))}
        </div>
      </div>
    </dialog>
  );
}

/** A cancelled or unmounted prompt never authorizes a write. */
export function useClassicDialog() {
  const [request, setRequest] = useState<Request | null>(null);
  const pending = useRef<((value: string | null) => void) | null>(null);
  const choose = useCallback((next: Request) => {
    if (pending.current) return Promise.resolve(null);
    return new Promise<string | null>((resolve) => {
      pending.current = resolve;
      setRequest(next);
    });
  }, []);
  const settle = useCallback((value: string | null) => {
    const resolve = pending.current;
    pending.current = null;
    setRequest(null);
    resolve?.(value);
  }, []);
  useEffect(() => () => {
    const resolve = pending.current;
    pending.current = null;
    resolve?.(null);
  }, []);
  const confirm = (title: string, detail: ReactNode, label = '确认删除') =>
    choose({ title, detail, choices: [{ value: 'yes', label, kind: 'danger' }] }).then((value) => value === 'yes');

  return { choose, confirm, dialog: request && <ClassicDialog request={request} close={settle} /> };
}
