import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { NO_MODEL_LABEL, useSession, type ContextPreview } from '../../state/useSession';
import { useSettingFlag } from '../../state/useSetting';
import { useData } from '../../state/useData';
import { useNav } from '../../state/useNav';
import { useComposer } from '../../state/useComposer';
import { listMods, setModEnabled } from '../../core/storage/modRepo';
import type { MessageRecord, ModRecord } from '../../core/storage/types';
import { useBlobUrl } from '../cards/useAssetUrl';
import { resolveCardImages } from '../cards/cardAssets';
import { db } from '../../core/storage/db';
import { copyConversation } from '../../core/storage/chatCopies';
import { replyVersions } from '../../core/storage/replyVersions';
import { useClassicDialog } from '../components/ClassicDialog';
import MessageBubble from './MessageBubble';
import CardPagePanel from './CardPagePanel';
import Composer from './Composer';
import ConversationList from './ConversationList';
import { useMessageMotion } from './useMessageMotion';
import { usePlayScroll } from './usePlayScroll';
import { ReadingControls, useReadingMode } from './ReadingMode';

function formatTokens(n: number): string {
  return n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
}

function MenuItem({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="block w-full whitespace-nowrap px-3.5 py-2.5 text-left text-slate-700 active:bg-black/5">
      {label}
    </button>
  );
}

export default function PlayScreen() {
  const ready = useSession((s) => s.ready);
  const cardId = useSession((s) => s.cardId);
  const cardName = useSession((s) => s.cardName);
  const messages = useSession((s) => s.messages);
  const draft = useSession((s) => s.draft);
  const streaming = useSession((s) => s.streaming);
  const summarizing = useSession((s) => s.summarizing);
  const restoreInput = useSession((s) => s.restoreInput);
  const restoreImages = useSession((s) => s.restoreImages);
  const consumeRestoreInput = useSession((s) => s.consumeRestoreInput);
  const preview = useSession((s) => s.preview);
  const modelLabel = useSession((s) => s.modelLabel);
  const error = useSession((s) => s.error);
  const regexRules = useSession((s) => s.regexRules);
  const cardUiHtml = useSession((s) => s.cardUiHtml);
  const memories = useSession((s) => s.memories);
  const chatId = useSession((s) => s.chatId);
  const init = useSession((s) => s.init);
  const reload = useSession((s) => s.reload);
  const send = useSession((s) => s.send);
  const stop = useSession((s) => s.stop);
  const branchTo = useSession((s) => s.branchTo);
  const regenerate = useSession((s) => s.regenerate);
  const deleteMessage = useSession((s) => s.deleteMessage);
  const removeMemory = useSession((s) => s.removeMemory);
  const editMemory = useSession((s) => s.editMemory);
  const openChat = useSession((s) => s.openChat);
  const newChat = useSession((s) => s.newChat);
  const dataVersion = useData((s) => s.version);
  const thinkingLevels = useSession((s) => s.thinkingLevels);
  const thinkingLevel = useSession((s) => s.thinkingLevel);
  const setThinkingLevel = useSession((s) => s.setThinkingLevel);
  const thinkingLabelNow = thinkingLevels.find((l) => l.value === thinkingLevel)?.label ?? null;
  const [memoryOn, setMemoryOn] = useSettingFlag('summaryEnabled', true);
  const showToast = useNav((s) => s.showToast);
  const setTab = useNav((s) => s.setTab);
  const noModel = modelLabel === NO_MODEL_LABEL;
  const [editingSummary, setEditingSummary] = useState<string | null>(null);
  const [summaryDraft, setSummaryDraft] = useState('');
  const [mods, setMods] = useState<ModRecord[]>([]);
  const modsOn = mods.filter((m) => m.enabled && m.content.trim()).length;

  const [pageOpen, setPageOpen] = useState(false);
  const [sheet, setSheet] = useState<'chats' | 'memory' | 'mods' | 'context' | 'thinking' | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [activeMessageActions, setActiveMessageActions] = useState<string | null>(null);
  const [versions, setVersions] = useState<string[]>([]);
  const versionAnchor = useRef<{ id: string; top: number } | null>(null);
  // iOS 長時間聊天黑屏（WebProcess 被回收）：一次只渲染最近 60 條氣泡，往上載入更早的
  const [renderLimit, setRenderLimit] = useState(60);
  const [info, setInfo] = useState<ContextPreview | null>(null);
  const [copying, setCopying] = useState(false);
  const branching = useRef(false);
  const chatListScroll = useRef<HTMLDivElement>(null);
  const { confirm, dialog } = useClassicDialog();

  const card = useSession((s) => s.card);
  const lastId = messages.length > 0 ? messages[messages.length - 1].id : null;
  const visibleMessages = messages.slice(Math.max(0, messages.length - renderLimit));
  const userIds = useMemo(() => new Set(messages.filter((msg) => msg.role === 'user').map((msg) => msg.id)), [messages]);
  const locked = copying || streaming || summarizing;
  const avatarText = cardName ? Array.from(cardName)[0] : 'AI';
  // 卡片自带的头像（聊天气泡旁边）；没有头像就用封面，两样都没有才退回「首字」
  const cardImages = resolveCardImages(card);
  const avatarUrl = useBlobUrl(cardImages.avatar?.bytes, cardImages.avatar?.mime);
  const hasMessages = messages.length > 0 || draft.length > 0;
  useEffect(() => { setRenderLimit(60); setActiveMessageActions(null); }, [chatId]);
  const activeReply = messages.find((m) => m.id === activeMessageActions && m.role === 'assistant');
  useEffect(() => {
    const target = db;
    if (!activeReply?.parentId || !userIds.has(activeReply.parentId)) {
      setVersions([]);
      return;
    }
    let current = true;
    void replyVersions(target, activeReply.chatId, activeReply.parentId).then((ids) => {
      if (current && target === db) setVersions(ids);
    }).catch(() => { if (current && target === db) showToast('无法读取回复版本'); });
    return () => { current = false; };
  }, [activeReply, userIds, showToast]);

  const chooseVersion = async (id: string) => {
    if (locked || branching.current || !activeReply || !id) return;
    const target = db;
    const top = scrollRef.current?.querySelector('.dsh-chat-action-disclosure[data-open="true"]')?.getBoundingClientRect().top;
    branching.current = true;
    setCopying(true);
    try {
      if (await useSession.getState().switchReply(activeReply.id, id)) {
        if (top !== undefined) versionAnchor.current = { id, top };
        setActiveMessageActions(id);
        hideScrollHint();
      }
    } catch (err) {
      if (target === db) showToast(err instanceof Error ? err.message : '无法切换回复版本');
    } finally {
      branching.current = false;
      setCopying(false);
    }
  };
  // 卡片打开时互动页占满聊天框；发出第一条消息后自动收起
  const showPage = Boolean(cardUiHtml) && (!hasMessages || pageOpen);
  const messageMotion = useMessageMotion(messages, chatId, streaming, Boolean(draft), !showPage);
  const {
    ref: scrollRef, hint: scrollHint, events: scrollEvents, hide: hideScrollHint, toBottom: scrollToBottom, toTop: scrollToTop,
  } =
    usePlayScroll(chatId, !showPage, messages.length, draft);

  const canRead = ready && !showPage && hasMessages;
  const reader = useReadingMode(chatId, canRead, scrollRef, hideScrollHint);
  const enterReading = () => {
    setMenuOpen(false);
    setActiveMessageActions(null);
    reader.change('reading');
    showToast('轻触正文即可回复，再点一下收起');
  };
  const submit: Parameters<typeof Composer>[0]['onSend'] = (text, images) => {
    if (reader.active) {
      scrollToBottom();
      reader.change('reading');
    }
    void send(text, images, true);
  };
  useEffect(() => {
    if (reader.active && !streaming && !summarizing && error) reader.change('tools');
  }, [error, streaming, summarizing]);

  // 旧版本可能有很长的后续。切换时尽量让左右箭头停在手指下，不因条数变化跳到底部。
  useLayoutEffect(() => {
    const anchor = versionAnchor.current;
    if (!anchor || activeMessageActions !== anchor.id) return;
    versionAnchor.current = null;
    const box = scrollRef.current;
    const row = box?.querySelector('.dsh-chat-action-disclosure[data-open="true"]');
    if (box && row) box.scrollTop += row.getBoundingClientRect().top - anchor.top;
  }, [activeMessageActions, scrollRef]);

  useEffect(() => {
    void init().catch(() => showToast('无法打开本机资料或演示卡，请检查网络和储存空间后重试。'));
  }, [init, showToast]);

  // 換庫（登入 / 登出）或同步拉進新資料之後，把畫面上的資料重讀一次
  useEffect(() => {
    if (dataVersion > 0) void reload();
  }, [dataVersion, reload]);

  // 输入停顿后才刷新，避免每次按键重绘整页、每个流式片段重读整段对话。
  const contextOpen = sheet === 'context';
  useEffect(() => { setInfo(null); }, [chatId]);
  useEffect(() => {
    if (!chatId) return;
    let version = 0;
    let timer: number | undefined;
    const refresh = async () => {
      const ticket = ++version;
      try {
        const next = await preview();
        if (ticket === version) setInfo(next);
      } catch {
        if (ticket === version) {
          setInfo(null);
          if (contextOpen) showToast('暂时无法估算上下文，请重试');
        }
      }
    };
    void refresh();
    const unsubscribe = useComposer.subscribe((next, previous) => {
      if (next.texts[chatId] === previous.texts[chatId] &&
          next.images[chatId]?.length === previous.images[chatId]?.length) return;
      version++;
      window.clearTimeout(timer);
      timer = window.setTimeout(refresh, 250);
    });
    return () => { version++; window.clearTimeout(timer); unsubscribe(); };
  }, [preview, messages, memories, chatId, dataVersion, contextOpen, memoryOn, mods, modelLabel, showToast]);

  const openSheet = async (kind: 'chats' | 'memory' | 'mods' | 'context' | 'thinking') => {
    if (kind === 'mods') setMods(await listMods());
    setMenuOpen(false);
    setSheet(kind);
  };

  const stillEditing = (target: typeof db, original: string | null) => {
    const current = useSession.getState();
    return target === db && current.chatId === original && !current.streaming && !current.summarizing;
  };

  const branchFrom = async (message: MessageRecord) => {
    if (locked || branching.current || message.chatId !== chatId) return;
    const target = db;
    branching.current = true;
    setCopying(true);
    try {
      const copy = await copyConversation(message.chatId, message.id, target);
      if (!stillEditing(target, message.chatId)) return;
      await openChat(copy.id);
      if (useSession.getState().chatId === copy.id) {
        setPageOpen(false);
        scrollToBottom();
        showToast('已建立分支，原对话不变');
      }
    } catch (error) {
      if (target === db) showToast('建立分支失败：' + (error instanceof Error ? error.message : String(error)));
    } finally {
      branching.current = false;
      setCopying(false);
    }
  };

  const removeMessage = async (message: MessageRecord) => {
    const target = db;
    if (locked || message.chatId !== chatId || !await confirm('删除消息？', '这条消息及其后续消息会从本对话删除，无法撤销。')) return;
    if (!stillEditing(target, message.chatId)) return;
    try { await deleteMessage(message.id); }
    catch { showToast('无法删除消息，请重试'); }
  };

  const confirmRemoveMemory = async (id: string) => {
    const target = db;
    if (locked || !await confirm('删除摘要？', '这条摘要将不再送给模型，原有聊天消息不受影响。')) return;
    if (!stillEditing(target, chatId)) return;
    try { await removeMemory(id); }
    catch { showToast('无法删除摘要，请重试'); }
  };

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast('已复制文字');
    } catch {
      showToast('无法访问剪贴板，请选取文字后复制');
    }
  };

  /** 本地已經有一則訊息在生成時，先顯示「等待吐字」而不是一片空白 */
  const waiting = streaming && draft.length === 0;

  return (
    <div className="relative flex h-full flex-col bg-[var(--dsh-bg)]"
      data-reading={reader.active ? (reader.tools ? 'tools' : 'quiet') : undefined}
      data-faces={reader.active && reader.format.faces || undefined}
      data-bubbles={reader.active && reader.format.bubbles || undefined}
      style={reader.active ? reader.style : undefined}
      onKeyDown={(e) => {
        if (!reader.active || e.defaultPrevented || e.key !== 'Escape' || sheet ||
            (e.target instanceof Element && e.target.closest('dialog'))) return;
        reader.change(reader.tools ? 'reading' : 'chat');
      }}>
      <header hidden={reader.active} className="dsh-header sticky top-0 z-10 px-4 pb-2.5 pt-3.5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] font-semibold text-slate-800">{cardName || '加载中…'}</div>
            {noModel ? (
              <button type="button" onClick={() => setTab('settings')}
                className="mt-0.5 inline-flex min-h-7 max-w-full items-center gap-1.5 text-[12px] font-medium text-[var(--dsh-blue)] hover:underline">
                <span>{modelLabel}</span><span>· 去配置</span>
              </button>
            ) : (
              <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500">
                <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#34c759]" />
                <span className="truncate">{modelLabel}</span>
              </div>
            )}
          </div>
          {/* 右上角：+ 新对话、⋮ 菜单。图标不要边框、菜单宽度跟着文字走（使用者要求） */}
          <div className="flex shrink-0 items-center gap-0.5">
            {canRead && <button type="button" aria-label="沉浸阅读" data-motion="press" onClick={enterReading}
              className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--dsh-blue)] active:bg-black/5">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
                strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 6C9 4 5 4 2 5v14c4-1.3 7-1 10 1 3-2 6-2.3 10-1V5c-3-1-7-1-10 1v14" />
              </svg>
            </button>}
            <button
              type="button"
              data-testid="play-new-chat"
              aria-label="新对话"
              disabled={locked}
              onClick={() => { setPageOpen(false); setMenuOpen(false); void newChat(); }}
              className="flex h-9 w-9 items-center justify-center rounded-full text-slate-500 active:bg-black/5 disabled:opacity-40"
            >
              <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
                <path d="M10 4v12M4 10h12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
            </button>
            <div className="relative">
              <button
                type="button"
                data-testid="play-menu"
                aria-label="更多"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((v) => !v)}
                className="flex h-9 w-9 items-center justify-center rounded-full text-slate-500 active:bg-black/5"
              >
                <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
                  <circle cx="9" cy="3.5" r="1.5" fill="currentColor" />
                  <circle cx="9" cy="9" r="1.5" fill="currentColor" />
                  <circle cx="9" cy="14.5" r="1.5" fill="currentColor" />
                </svg>
              </button>
              {menuOpen && (
                <div
                  className="dsh-float absolute right-0 top-10 z-30 w-max min-w-[6.5rem] overflow-hidden rounded-2xl bg-white py-1 text-[13px] shadow-lg"
                  data-testid="play-menu-panel"
                   data-motion="popover"
                >
                  {cardUiHtml && hasMessages && !pageOpen && (
                    <MenuItem label="互动页" onClick={() => { setPageOpen(true); setMenuOpen(false); }} />
                  )}
                  {canRead && <MenuItem label="沉浸阅读" onClick={enterReading} />}
                  <MenuItem label="对话" onClick={() => void openSheet('chats')} />
                  <MenuItem label={`MOD${modsOn > 0 ? ' · ' + modsOn + ' 开' : ''}`} onClick={() => void openSheet('mods')} />
                  <MenuItem label={`记忆${memories.length > 0 ? ' · ' + memories.length : ''}`} onClick={() => void openSheet('memory')} />
                  {thinkingLevels.length > 0 && (
                    <MenuItem
                      label={'思考' + (thinkingLabelNow ? ' · ' + thinkingLabelNow : '')}
                      onClick={() => void openSheet('thinking')}
                    />
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      <main className="relative flex min-h-0 flex-1 flex-col">
        {showPage && cardUiHtml ? (
          <CardPagePanel
            html={cardUiHtml}
            title={cardName}
            onExit={hasMessages ? () => setPageOpen(false) : undefined}
          />
        ) : (
          <>
            <div
              ref={scrollRef}
              {...scrollEvents}
              onClick={reader.toggle}
              tabIndex={reader.active ? 0 : undefined}
              onKeyDown={(event) => {
                if (reader.active && event.target === event.currentTarget && event.key === 'Enter') {
                  reader.change(reader.tools ? 'reading' : 'tools');
                } else scrollEvents.onKeyDown(event);
              }}
              data-chat-action-scroll
              data-testid="message-scroll"
              className="flex-1 overflow-y-auto py-2"
            >
              {ready && messages.length > visibleMessages.length && (
                <button
                  type="button"
                  onClick={() => setRenderLimit((n) => n + 60)}
                  className="mx-auto mb-2 block rounded-full bg-black/5 px-4 py-1.5 text-[11px] text-slate-500"
                >
                  载入更早的 {Math.min(60, messages.length - visibleMessages.length)} 条（已显示 {visibleMessages.length}/{messages.length}）
                </button>
              )}
              {ready &&
                visibleMessages.map((m) => {
                  const regenerateAt = m.role === 'user' ? m.id : m.parentId;
                  return (
                    <MessageBubble
                      key={m.id}
                      reading={reader.active}
                      role={m.role}
                      raw={m.raw}
                      imageAssetIds={m.imageAssetIds}
                      rules={regexRules}
                      avatarText={m.role === 'assistant' ? avatarText : undefined}
                      avatarUrl={m.role === 'assistant' ? (avatarUrl ?? undefined) : undefined}
                      animateIn={messageMotion.ids.has(m.id)}
                      showOptions={m.id === lastId && !draft && !streaming}
                      onOption={(t) => void send(t)}
                      actionsOpen={activeMessageActions === m.id}
                      onToggleActions={reader.active ? undefined : () => {
                        hideScrollHint();
                        setActiveMessageActions((open) => open === m.id ? null : m.id);
                      }}
                      actions={{
                        locked,
                        versions: activeReply?.id === m.id && versions.length > 1 && versions.includes(m.id)
                          ? { ids: versions, current: versions.indexOf(m.id), select: (id) => void chooseVersion(id) }
                          : undefined,
                        onCopy: m.raw ? () => void copyText(m.raw) : undefined,
                        onRegenerate: regenerateAt && userIds.has(regenerateAt) ? () => {
                          setActiveMessageActions(null);
                          void branchTo(regenerateAt);
                        } : undefined,
                        onBranch: () => void branchFrom(m),
                        onDelete: () => void removeMessage(m),
                      }}
                    />
                  );
                })}
              {draft && (
                <MessageBubble role="assistant" reading={reader.active} raw={draft} streaming animateIn={messageMotion.draft} showOptions={false} onOption={() => {}} avatarText={avatarText} avatarUrl={avatarUrl ?? undefined} />
              )}
              {waiting && (
                <div className="flex items-start gap-2 px-3 py-2" data-testid="waiting-hint">
                  <div className="dsh-avatar overflow-hidden">
                    {avatarUrl ? <img src={avatarUrl} alt="" className="h-full w-full object-cover" /> : avatarText}
                  </div>
                  <div className="dsh-bubble flex items-center gap-2 px-3.5 py-3 text-slate-500">
                    <span className="flex gap-1">
                      <i className="dsh-dot" />
                      <i className="dsh-dot" />
                      <i className="dsh-dot" />
                    </span>
                    <span className="text-[12px]">正在等模型吐字，可以按「停止」</span>
                  </div>
                </div>
              )}
              {error && (
                <div role="alert" className="mx-3 my-2 whitespace-pre-wrap rounded-2xl bg-red-50 px-3.5 py-2.5 text-[12px] leading-relaxed text-red-600">
                  {error}
                  {!streaming && !summarizing && messages[messages.length - 1]?.role === 'assistant'
                    && ['error', 'incomplete'].includes(messages[messages.length - 1].status) && (
                      <button type="button" onClick={() => void regenerate()}
                        className="dsh-chip mt-2 block text-red-700">
                        重新生成
                      </button>
                    )}
                </div>
              )}
              <div className="h-2" />
            </div>

            {/*
              单颗浮动圆钮（参考风月）：往上滚显示向上三角「回到顶部」，往下滚三角向左转成向下「回到底部」。
              有阴影、渐入渐出；到顶 / 到底时淡出。图标按钮里永远没有文字。
            */}
            <div hidden={reader.active} className="pointer-events-none absolute bottom-3 right-3 z-10">
              <button
                type="button"
                aria-label={scrollHint === 'bottom' ? '回到底部' : '回到顶部'}
                data-testid={scrollHint === 'top' ? 'scroll-to-top' : scrollHint === 'bottom' ? 'scroll-to-bottom' : 'scroll-button'}
                onClick={scrollHint === 'bottom' ? scrollToBottom : scrollToTop}
                aria-hidden={scrollHint === null}
                tabIndex={scrollHint === null ? -1 : 0}
                className={
                  'flex h-10 w-10 items-center justify-center rounded-full bg-white text-slate-600 ' +
                  'shadow-[0_8px_24px_rgba(16,24,40,0.18)] transition-all duration-300 ease-out ' +
                  (scrollHint
                    ? 'pointer-events-auto translate-y-0 scale-100 opacity-100'
                    : 'pointer-events-none translate-y-2 scale-90 opacity-0')
                }
              >
                <svg
                  width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"
                  className={'transition-transform duration-300 ease-out ' + (scrollHint === 'bottom' ? '-rotate-180' : 'rotate-0')}
                >
                  <path d="M8 3 L14 12 L2 12 Z" fill="currentColor" />
                </svg>
              </button>
            </div>
          </>
        )}
      </main>

      {showPage && cardUiHtml && error && (
        <p role="alert" className="mx-3 my-1 rounded-xl bg-red-50 px-3 py-2 text-[12px] text-red-600">{error}</p>
      )}
      <ReadingControls reader={reader} scroll={scrollRef} title={cardName} busy={streaming || summarizing} stop={stop}>
        <Composer
          key={chatId ?? 'default'}
          reading={reader.active}
          draftKey={chatId ?? 'default'}
          disabled={!ready || copying}
          streaming={streaming}
          summarizing={summarizing}
          contextPercent={info && info.budget > 0 && info.totalTokens > 0
            ? Math.max(1, Math.round((info.totalTokens / info.budget) * 100))
            : 0}
          restoreText={restoreInput}
          restoreImages={restoreImages}
          noModel={noModel}
          onConsumeRestore={consumeRestoreInput}
          onSend={submit}
          onStop={stop}
          onOpenContext={() => void openSheet('context')}
        />
      </ReadingControls>

      {sheet && (
        <div data-motion="backdrop" className="absolute inset-0 z-20 flex flex-col justify-end bg-black/35" onClick={() => setSheet(null)}>
          <div ref={sheet === 'chats' ? chatListScroll : undefined} data-motion="panel"
            data-chat-action-scroll={sheet === 'chats' || undefined}
            className="dsh-sheet max-h-[70%] overflow-y-auto p-4" onClick={(e) => e.stopPropagation()}>
            <div className="mb-3 flex items-center justify-between">
              <div className="text-[15px] font-semibold text-slate-800">
                {sheet === 'chats' ? '对话列表'
                  : sheet === 'mods' ? 'MOD（下一轮立刻生效）'
                    : sheet === 'context' ? '上下文占用'
                    : sheet === 'thinking' ? '思考强度（下一轮生效）'
                      : '记忆库'}
              </div>
              <button type="button" className="dsh-chip" onClick={() => setSheet(null)}>关闭</button>
            </div>

            {sheet === 'context' && info && (
              <>
                {info.rows.map((row) => (
                  <div key={row.label} className="flex items-center justify-between border-b border-black/5 py-2 text-[12px]">
                    <span className="text-slate-600">{row.label}</span>
                    <span className="text-slate-400">{formatTokens(row.tokens)} tok</span>
                  </div>
                ))}
                <div className="mt-2 flex items-center justify-between py-2 text-[12px] font-medium">
                  <span className="text-slate-700">合计</span>
                  <span className="text-slate-700">
                    {formatTokens(info.totalTokens)} / {formatTokens(info.budget)} tok
                    （{info.budget > 0 && info.totalTokens > 0
                      ? Math.max(1, Math.round((info.totalTokens / info.budget) * 100))
                      : 0}%）
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-black/10">
                  <div
                    className="h-full rounded-full bg-[#0072E3]"
                    style={{ width: `${Math.min(100, info.budget > 0 ? Math.round((info.totalTokens / info.budget) * 100) : 0)}%` }}
                  />
                </div>
                <div className="mt-3 space-y-1 text-[11px] leading-relaxed text-slate-400">
                  <div>Token 数量为估算，实际用量以模型为准。</div>
                  <div>被裁掉：历史 {info.droppedHistory} 条 · 世界书 {info.droppedWorldbook} 条</div>
                  <div>记忆库：{info.summaryCount} 条摘要</div>
                  <div>
                    模式：{info.mode === 'recent' ? `最近 ${info.windowLimit} 条（待整理的旧消息暂时保留）` : '全部带（按占用阈值主动压缩）'}
                    （可在设置里改）
                  </div>
                </div>
              </>
            )}

            {sheet === 'chats' && cardId && (
              <ConversationList key={db.name + ':' + cardId} cardId={cardId} activeId={chatId}
                scrollRef={chatListScroll} locked={locked}
                onOpened={() => { setSheet(null); setPageOpen(false); scrollToBottom(); }} />
            )}

            {sheet === 'mods' && (
              <>
                <div className="mb-2 text-[11px] leading-relaxed text-slate-500">
                  MOD 是接在系统提示词后面的一段提示词。这里改开关**下一轮回复立刻生效**，不用重开对话。
                </div>
                {mods.length === 0 && (
                  <div className="py-8 text-center text-[13px] text-slate-400">
                    还没有 MOD，到「设置 → MOD」新增一个
                  </div>
                )}
                {mods.map((m) => (
                  <div key={m.id} className="dsh-card mb-2 flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] text-slate-700">{m.name}</div>
                      <div className="mt-0.5 line-clamp-2 whitespace-pre-wrap text-[11px] text-slate-400">{m.content}</div>
                    </div>
                    <button
                      type="button"
                      aria-label={`切换 ${m.name}`}
                      aria-pressed={m.enabled}
                      onClick={async () => {
                        await setModEnabled(m.id, !m.enabled);
                        setMods(await listMods());
                      }}
                      className={'relative h-6 w-11 shrink-0 rounded-full transition ' + (m.enabled ? 'bg-[#0072E3]' : 'bg-black/15')}
                    >
                      <span className={'absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ' + (m.enabled ? 'left-[22px]' : 'left-0.5')} />
                    </button>
                  </div>
                ))}
              </>
            )}

            {sheet === 'thinking' && (
              <>
                <div className="mb-2 text-[11px] leading-relaxed text-slate-400">
                  只列当前模型支持的档位；选中的值会原样发给服务商（reasoning_effort），下一轮回复生效。
                </div>
                {[{ label: '使用模型配置默认', value: null as string | null }]
                  .concat(thinkingLevels.map((l) => ({ label: l.label, value: l.value as string | null })))
                  .map((opt, i) => {
                    const active = opt.value === thinkingLevel;
                    return (
                      <button
                        key={i}
                        type="button"
                        onClick={() => { void setThinkingLevel(opt.value); setSheet(null); }}
                        className={'mb-1.5 flex w-full items-center justify-between rounded-xl border px-3.5 py-2.5 text-left text-[13px] ' +
                          (active ? 'border-[#0072E3] bg-[#0072E3]/5 text-[#0072E3]' : 'border-black/10 bg-white text-slate-700')}
                      >
                        <span>{opt.label}</span>
                        <span className="text-[11px] text-slate-400">
                          {opt.value === null ? (thinkingLabelNow ?? '不传') : opt.value}
                          {active ? ' ✓' : ''}
                        </span>
                      </button>
                    );
                  })}
                {thinkingLevels.length === 0 && (
                  <div className="text-[12px] text-slate-400">当前模型没有启用思考档位（到设置 → 模型配置里打开）。</div>
                )}
              </>
            )}

            {sheet === 'memory' && (
              <>
                <div className="dsh-card mb-3 p-3.5">
                  <div className="flex items-center justify-between">
                    <div className="text-[13px] font-medium text-slate-700">记忆库（自动摘要）</div>
                    <button
                      type="button"
                      data-testid="memory-toggle"
                      aria-pressed={memoryOn}
                      onClick={() => setMemoryOn(!memoryOn)}
                      className={
                        'relative h-6 w-11 shrink-0 rounded-full transition ' +
                        (memoryOn ? 'bg-[#0072E3]' : 'bg-black/15')
                      }
                    >
                      <span
                        className={
                          'absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ' +
                          (memoryOn ? 'left-[22px]' : 'left-0.5')
                        }
                      />
                    </button>
                  </div>
                  <div className="mt-1.5 text-[11px] leading-relaxed text-slate-500">
                    开启后：掉出上下文的对话会**按对**（一条你的输入 + 一条 AI 回复）交给模型压成摘要，
                    存进这里，并在下一轮以「更早的对话摘要」回注 —— 让 AI 记得窗口外面发生过什么。
                    摘要分「用户 / 叙事」两段，AI 不会把你的选择当成自己写的。
                    关掉后：窗口外的内容不再记录（长对话会失忆）。
                  </div>
                </div>
                {!memoryOn && (
                  <div className="mb-2 rounded-xl bg-amber-50 px-3 py-2 text-[12px] text-amber-700">
                    自动摘要已关闭，下面的条目不会再增加。
                  </div>
                )}
                {memories.length === 0 && (
                  <div className="py-8 text-center text-[13px] text-slate-400">
                    还没有摘要。聊到超出上下文条数时，更早的对话会自动压成摘要出现在这里。
                  </div>
                )}
                {memories.map((m) => (
                  <div key={m.id} className="dsh-card mb-2 px-3.5 py-2.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-[#0072e3]">
                        {m.dateLabel}
                        {m.rangeLabel ? ` · ${m.rangeLabel}` : ''}
                        {m.origin === 'merged' ? ' · 合并' : m.origin === 'local-skeleton' ? ' · 骨架（模型失败）' : m.origin === 'verbatim' ? ' · 原文保留（已是最短）' : ''}
                      </span>
                      <span className="flex gap-3">
                        <button
                          type="button"
                          className="text-slate-400"
                          disabled={locked}
                          onClick={() => { setEditingSummary(m.id); setSummaryDraft(m.text); }}
                        >
                          编辑
                        </button>
                        <button type="button" disabled={locked} className="text-red-400" onClick={() => void confirmRemoveMemory(m.id)}>删除</button>
                      </span>
                    </div>
                    {editingSummary === m.id ? (
                      <div className="mt-1.5 space-y-2">
                        <textarea
                          className="dsh-input w-full px-3 py-2 text-[12px] outline-none"
                          rows={5}
                          value={summaryDraft}
                          onChange={(e) => setSummaryDraft(e.target.value)}
                        />
                        <div className="flex gap-2">
                          <button
                            type="button"
                            className="dsh-btn flex-1 py-2 text-[12px]"
                            disabled={locked}
                            onClick={async () => {
                              const target = db;
                              try {
                                await editMemory(m.id, summaryDraft);
                                if (!stillEditing(target, chatId)) return;
                                setEditingSummary(null);
                                showToast('摘要已更新');
                              } catch (err) {
                                if (stillEditing(target, chatId)) showToast(err instanceof Error ? err.message : '保存失败，请重试');
                              }
                            }}
                          >
                            保存
                          </button>
                          <button
                            type="button"
                            className="rounded-xl border border-black/10 px-4 py-2 text-[12px] text-slate-500"
                            onClick={() => setEditingSummary(null)}
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="mt-1.5 whitespace-pre-wrap text-[12px] leading-relaxed text-slate-600">{m.text}</div>
                    )}
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      )}
      {dialog}
    </div>
  );
}
