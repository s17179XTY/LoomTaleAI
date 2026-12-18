import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { copyConversation } from '../../core/storage/chatCopies';
import {
  CONVERSATION_FILE_LIMIT, CONVERSATION_FILE_SUFFIX, exportConversation, importConversation,
} from '../../core/storage/conversationFile';
import { db } from '../../core/storage/db';
import type { ChatRecord } from '../../core/storage/types';
import { useNav } from '../../state/useNav';
import { useSession } from '../../state/useSession';
import { downloadBytes } from '../cards/fileUtils';
import { useClassicDialog } from '../components/ClassicDialog';
import ChatActionIcon from './ChatActionIcon';
import ChatActionDisclosure from './ChatActionDisclosure';
import { moveChat, orderChats, readChatOrder, saveChatOrder } from './chatOrder';
import { useChatReorder } from './useChatReorder';
import './chatOrder.css';

const iconButton = 'inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-slate-500 active:bg-black/5 disabled:opacity-40';
const menuButton = 'inline-flex min-h-11 min-w-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl px-1 text-[12px] active:bg-black/5 disabled:opacity-40';

function canEdit() {
  const { streaming, summarizing } = useSession.getState();
  return !streaming && !summarizing;
}

export default function ConversationList({ cardId, activeId, scrollRef, locked, onOpened }: {
  cardId: string;
  activeId: string | null;
  scrollRef: RefObject<HTMLDivElement>;
  locked: boolean;
  onOpened: () => void;
}) {
  const target = db;
  const { openChat, newChat, renameChat, deleteChat } = useSession.getState();
  const toast = useNav((s) => s.showToast);
  const alive = useRef(false);
  const inFlight = useRef(false);
  const upload = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [chats, setChats] = useState<ChatRecord[]>([]);
  const [manual, setManual] = useState<string[]>([]);
  const [menu, setMenu] = useState<string | null>(null);
  const actionsPrefix = useId();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const { confirm, dialog } = useClassicDialog();
  const disabled = locked || busy;
  const sorted = useMemo(() => orderChats(chats, manual), [chats, manual]);
  const ids = useMemo(() => sorted.map((chat) => chat.id), [sorted]);

  const current = () => alive.current && target === db && useSession.getState().cardId === cardId;
  const load = useCallback(async (restoreOrder = false) => {
    const [rows, order] = await Promise.all([
      target.chats.where('cardId').equals(cardId).toArray(),
      restoreOrder ? readChatOrder(target, cardId) : null,
    ]);
    if (alive.current && db === target) {
      setChats(rows);
      if (order) setManual(order);
    }
  }, [target, cardId]);
  useEffect(() => {
    alive.current = true;
    void load(true).catch(() => { if (alive.current) toast('无法读取对话列表'); });
    return () => { alive.current = false; };
  }, [load, toast]);

  const move = (source: string, destination: string) => {
    if (inFlight.current || !current() || !canEdit()) return;
    const next = moveChat(ids, source, destination);
    if (next === ids) return;
    setManual(next);
    void saveChatOrder(target, cardId, next).catch(() => {
      if (current()) toast('顺序已调整，但无法保存到本机');
    });
  };
  const moveByKey = useChatReorder(scrollRef, !disabled && !renaming && !menu && !dialog, target.name + ':' + cardId, ids, move);

  async function act(label: string, action: () => Promise<void>) {
    if (disabled || inFlight.current || !current() || !canEdit()) return;
    inFlight.current = true;
    setBusy(true);
    try { await action(); } catch (error) {
      if (current()) toast(label + '失败：' + (error instanceof Error ? error.message : String(error)));
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  }

  async function open(id: string) {
    if (!current() || !canEdit()) return;
    await openChat(id);
    if (current() && useSession.getState().chatId === id) onOpened();
  }

  async function remove(chat: ChatRecord) {
    const yes = await confirm('删除对话？', '「' + chat.title + '」中的消息、聊天图片与摘要将被删除，无法撤销。独立的副本和分支不受影响。');
    if (!yes || !current()) return;
    await act('删除对话', async () => {
      await deleteChat(chat.id);
      setMenu(null);
      if (current()) {
        await load();
        toast('已删除对话');
      }
    });
  }

  async function loadFile(file: File) {
    if (file.size > CONVERSATION_FILE_LIMIT) throw new Error('单个对话文件不能超过 48 MiB。');
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!current()) return;
    const imported = await importConversation(bytes, cardId, target);
    if (current()) {
      toast('已导入为新对话');
      await open(imported.id);
    }
  }

  return (
    <>
      <div className="mb-1 grid grid-cols-2 gap-2">
        <button type="button" disabled={disabled} className="dsh-btn min-h-11 px-2 text-[13px]"
          onClick={() => void act('新建对话', async () => {
            await newChat();
            if (current()) onOpened();
          })}>新建对话</button>
        <button type="button" disabled={disabled} className="dsh-btn-ghost min-h-11 gap-1.5 px-2 text-[13px]"
          onClick={() => upload.current?.click()}><ChatActionIcon name="upload" />导入对话</button>
        <input ref={upload} hidden type="file" aria-label="对话备份文件" accept={CONVERSATION_FILE_SUFFIX + ',application/json,.json'}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void act('导入对话', () => loadFile(file));
          }} />
      </div>
      <p className="mb-3 px-0.5 text-[11px] leading-relaxed text-slate-500">
        长按对话可调整顺序；导入会在当前卡片另建一份对话。
      </p>
      {sorted.map((chat) => (
        <div key={chat.id} data-chat-drag-row={chat.id} className="dsh-card mb-2 px-2.5 py-1.5"
          onKeyDown={(event) => {
            if (event.key === 'Escape' && (menu === chat.id || renaming === chat.id)) {
              event.preventDefault();
              setMenu(null);
              setRenaming(null);
              event.currentTarget.querySelector<HTMLButtonElement>('[data-chat-more]')?.focus();
            }
          }}>
          {renaming === chat.id ? (
            <form className="flex items-center gap-2" onSubmit={(event) => {
              event.preventDefault();
              void act('改名', async () => {
                if (title.trim()) await renameChat(chat.id, title);
                setRenaming(null);
                await load();
              });
            }}>
              <input autoFocus value={title} onChange={(event) => setTitle(event.target.value)} aria-label="对话名称"
                className="dsh-input min-w-0 flex-1 px-3 py-2 text-[13px]" />
              <button type="submit" disabled={disabled} className="dsh-btn min-h-11 px-3 text-[12px]">保存</button>
              <button type="button" className="dsh-btn-ghost min-h-11 px-3 text-[12px]"
                onClick={() => setRenaming(null)}>取消</button>
            </form>
          ) : (
            <>
              <div className="flex items-center gap-1.5">
                <button type="button" data-motion="press" data-chat-drag-handle aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                  disabled={disabled} className="min-h-11 min-w-0 flex-1 rounded-xl px-1.5 text-left active:bg-black/5"
                  onKeyDown={(event) => {
                    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') || menu) return;
                    event.preventDefault();
                    moveByKey(chat.id, event.key === 'ArrowUp' ? -1 : 1);
                  }}
                  onClick={() => void act('打开对话', () => open(chat.id))}>
                  <div className="flex items-center gap-2">
                    {chat.id === activeId && <span className="dsh-chip dsh-chip-active px-2 py-1 text-[10px]">当前</span>}
                    <span className="truncate text-[13px] text-slate-700">{chat.title}</span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-400">{new Date(chat.updatedAt).toLocaleString('zh-CN')}</div>
                </button>
                <button type="button" data-motion="press" disabled={disabled} aria-label={'改名 ' + chat.title} className={iconButton}
                  onClick={() => { setMenu(null); setRenaming(chat.id); setTitle(chat.title); }}>
                  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M3 13h2.2l7-7-2.2-2.2-7 7V13zM10.6 4.6l1.6-1.6 2.2 2.2-1.6 1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
                  </svg>
                </button>
                <button type="button" data-motion="press" data-chat-more disabled={disabled} aria-expanded={menu === chat.id}
                  aria-controls={actionsPrefix + '-' + chat.id}
                  aria-label={'更多操作：' + chat.title} className={iconButton}
                  onClick={() => setMenu((prior) => prior === chat.id ? null : chat.id)}>
                  <ChatActionIcon name="more" />
                </button>
              </div>
              <ChatActionDisclosure id={actionsPrefix + '-' + chat.id} label="对话操作" open={menu === chat.id}
                className="mt-1 grid grid-cols-3 gap-2 border-t border-black/10 px-1 pb-1 pt-2">
                <button type="button" data-motion="press" disabled={disabled} tabIndex={menu === chat.id ? 0 : -1}
                  className={menuButton + ' text-slate-700'}
                  onClick={() => void act('复制对话', async () => {
                    const copy = await copyConversation(chat.id, undefined, target);
                    if (current()) { toast('已复制对话'); await open(copy.id); }
                  })}><ChatActionIcon name="copy" />复制对话</button>
                <button type="button" data-motion="press" disabled={disabled} tabIndex={menu === chat.id ? 0 : -1}
                  className={menuButton + ' text-slate-700'}
                  onClick={() => void act('导出对话', async () => {
                    const { title: fileTitle, bytes } = await exportConversation(chat.id, target);
                    if (!current()) return;
                    const name = fileTitle.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().slice(0, 100) || '对话';
                    downloadBytes(bytes, name + CONVERSATION_FILE_SUFFIX, 'application/json');
                    toast('已导出对话；文件未加密，请妥善保管');
                  })}><ChatActionIcon name="download" />导出对话</button>
                <button type="button" data-motion="press" disabled={disabled} tabIndex={menu === chat.id ? 0 : -1}
                  className={menuButton + ' text-red-600'}
                  onClick={() => void remove(chat)}><ChatActionIcon name="delete" />删除对话</button>
              </ChatActionDisclosure>
            </>
          )}
        </div>
      ))}
      {sorted.length === 0 && <div className="py-6 text-center text-[13px] text-slate-400">还没有对话</div>}
      {dialog}
    </>
  );
}
