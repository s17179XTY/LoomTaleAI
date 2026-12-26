const paths = {
  previous: 'm15 6-6 6 6 6',
  next: 'm9 6 6 6-6 6',
  branch: 'M3 12h3.5c5 0 5-6.5 10-6.5H20m-4-4 4 4-4 4M8.5 12c3.4 0 4.3 6.5 8 6.5H20m-4-4 4 4-4 4',
  copy: 'M8 8h11a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2V8Zm-3 7H4a1 1 0 0 1-1-1V5a2 2 0 0 1 2-2h9a1 1 0 0 1 1 1v1',
  retry: 'M20 7v5h-5M20 12a8 8 0 1 0-2.4 5.7',
  delete: 'M4 6h16m-14 0 1 14h10l1-14M9 6V3h6v3m-5 4v6m4-6v6',
  more: 'M12 5h.01M12 12h.01M12 19h.01',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  upload: 'M12 16V4m-5 5 5-5 5 5M4 16v4h16v-4',
};

export default function ChatActionIcon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={name === 'more' ? 3.4 : 1.7} strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}
