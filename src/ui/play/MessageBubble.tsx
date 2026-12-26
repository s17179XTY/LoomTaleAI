import { useId, useMemo, useRef, type KeyboardEvent, type MouseEvent } from 'react';
import { renderMessage } from '../../core/render/pipeline';
import type { RegexRule } from '../../core/cards/regex';
import Collapse from '../components/Collapse';
import OptionBar from '../components/OptionBar';
import { StoredChatImage } from './ChatImageView';
import ChatActionIcon from './ChatActionIcon';
import ChatActionDisclosure from './ChatActionDisclosure';

export interface MessageActions {
  versions?: { ids: string[]; current: number; select: (id: string) => void };
  onRegenerate?: () => void;
  onBranch?: () => void;
  onDelete?: () => void;
  onCopy?: () => void;
  locked?: boolean;
}

const actionClass = 'inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-slate-500 active:bg-black/5 disabled:opacity-40';

function MessageActionRow({ id, actions, open }: { id: string; actions: MessageActions; open: boolean }) {
  const versions = actions.versions;
  const buttons = [
    ['branch', '分支', actions.onBranch],
    ['copy', '复制文字', actions.onCopy],
    ['retry', '在此重新生成', actions.onRegenerate],
    ['delete', '删除消息', actions.onDelete],
  ] as const;
  return (
    <ChatActionDisclosure id={id} label="消息操作" open={open} className="flex flex-wrap items-center px-1 py-1">
      {versions && (
        <div className="flex shrink-0 items-center text-[12px] tabular-nums text-slate-500">
          <button type="button" data-motion="press" aria-label="上一个回复版本" tabIndex={open ? 0 : -1}
            className="flex h-11 w-9 items-center justify-center rounded-full disabled:opacity-30"
            disabled={actions.locked || versions.current === 0}
            onClick={open ? () => versions.select(versions.ids[versions.current - 1]) : undefined}>
            <ChatActionIcon name="previous" />
          </button>
          <span aria-live="polite">{versions.current + 1}/{versions.ids.length}</span>
          <button type="button" data-motion="press" aria-label="下一个回复版本" tabIndex={open ? 0 : -1}
            className="flex h-11 w-9 items-center justify-center rounded-full disabled:opacity-30"
            disabled={actions.locked || versions.current === versions.ids.length - 1}
            onClick={open ? () => versions.select(versions.ids[versions.current + 1]) : undefined}>
            <ChatActionIcon name="next" />
          </button>
        </div>
      )}
      {buttons.map(([icon, label, run]) => run && (
        <button key={icon} type="button" data-motion="press" aria-label={label} className={actionClass}
          disabled={icon !== 'copy' && actions.locked} tabIndex={open ? 0 : -1} onClick={open ? run : undefined}>
          <ChatActionIcon name={icon} />
        </button>
      ))}
    </ChatActionDisclosure>
  );
}

export default function MessageBubble({
  role, raw, onOption, showOptions, streaming, rules, actions, actionsOpen = false, onToggleActions,
  avatarText, avatarUrl, imageAssetIds, animateIn, reading,
}: {
  role: 'user' | 'assistant';
  raw: string;
  imageAssetIds?: string[];
  onOption: (text: string) => void;
  showOptions: boolean;
  streaming?: boolean;
  animateIn?: boolean;
  reading?: boolean;
  rules?: RegexRule[];
  actions?: MessageActions;
  actionsOpen?: boolean;
  onToggleActions?: () => void;
  avatarText?: string;
  /** 卡片自带的头像；没有就显示 avatarText 的首字 */
  avatarUrl?: string;
}) {
  const result = useMemo(() => renderMessage(raw, { rules: role === 'assistant' ? rules : undefined }), [raw, rules, role]);
  const actionId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const tappable = Boolean(actions && onToggleActions && !streaming);
  const tapBubble = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest('a, button, input, select, textarea, summary')) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed &&
      (event.currentTarget.contains(selection.anchorNode) || event.currentTarget.contains(selection.focusNode))) return;
    onToggleActions?.();
  };
  const closeWithEscape = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!tappable || !actionsOpen || event.key !== 'Escape') return;
    event.stopPropagation();
    trigger.current?.focus();
    onToggleActions?.();
  };
  // Let keyboard users use a real button without nesting links, options or collapse controls inside it.
  const actionTrigger = tappable && (
    <button type="button" className="dsh-chat-action-trigger sr-only" ref={trigger}
      aria-label="切换此消息的操作" aria-expanded={actionsOpen} aria-controls={actionId} onClick={onToggleActions} />
  );
  const actionRow = tappable && actions && <MessageActionRow id={actionId} actions={actions} open={actionsOpen} />;
  const tapClass = tappable ? ' dsh-chat-tappable' : '';

  if (role === 'user') {
    return (
      <div data-reading-turn="user" data-motion={animateIn ? 'message' : undefined} onKeyDown={closeWithEscape}
        className="flex items-start justify-end gap-2 px-3 py-2">
        <div className="flex max-w-[78%] flex-col items-end">
          <div
            className={'dsh-bubble-user min-w-0 max-w-full whitespace-pre-wrap break-words px-3.5 py-2.5 text-left leading-relaxed' + tapClass}
            onClick={tappable ? tapBubble : undefined}
          >
            {actionTrigger}
            {imageAssetIds?.length ? (
              <span className="flex flex-col items-start gap-2">
                {imageAssetIds.map((assetId, index) => <StoredChatImage key={assetId} assetId={assetId} index={index} />)}
                {raw && <span>{raw}</span>}
              </span>
            ) : raw}
          </div>
          {actionRow}
        </div>
        <div className="dsh-avatar">你</div>
      </div>
    );
  }

  return (
    <div data-reading-turn="assistant" data-motion={animateIn ? 'message' : undefined} onKeyDown={closeWithEscape}
      className="flex items-start gap-2 px-3 py-2">
      <div className="dsh-avatar overflow-hidden">
        {avatarUrl ? <img src={avatarUrl} alt="" className="h-full w-full object-cover" /> : (avatarText || 'AI')}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div
          className={'dsh-bubble block w-full px-3.5 py-3 text-left leading-[1.85] text-slate-800' + tapClass}
          onClick={tappable ? tapBubble : undefined}
        >
          {actionTrigger}
          {result.blocks.map((b, i) => {
            if (b.kind === 'collapse') {
              return (
                <span key={i} className="block" onClick={(e) => e.stopPropagation()}>
                  <Collapse summary={b.summary}>
                    <span className="block" dangerouslySetInnerHTML={{ __html: b.html }} />
                  </Collapse>
                </span>
              );
            }
            if (b.kind === 'plot') {
              return <span key={i} className="block whitespace-pre-wrap" dangerouslySetInnerHTML={{ __html: b.html }} />;
            }
            if (b.kind === 'options') {
              return showOptions ? (
                <span key={i} className="block" onClick={(e) => e.stopPropagation()}>
                  <OptionBar items={b.items} onPick={onOption} disabled={streaming} />
                </span>
              ) : null;
            }
            if (b.kind === 'text') {
              if (reading) return b.text.split(/\n{2,}/).map((para, n) =>
                <span key={i + ':' + n} className="reading-paragraph block whitespace-pre-wrap">{para}</span>);
              // 純文字走 React 自己的跳脫，不碰 dangerouslySetInnerHTML
              return <span key={i} className="block whitespace-pre-wrap">{b.text}</span>;
            }
            return <span key={i} className="block" dangerouslySetInnerHTML={{ __html: b.html }} />;
          })}
          {streaming && <span aria-hidden="true" className="dsh-stream-cursor ml-0.5 inline-block h-4 w-[2px] rounded-full align-middle" />}
        </div>

        {result.skippedRegexRules > 0 && !streaming && (
          <p className="mt-1 pl-1 text-[11px] text-amber-700" role="status">
            有 {result.skippedRegexRules} 条正则规则因不支持或超过安全限制而跳过，原文仍保留。
          </p>
        )}

        {actionRow}
      </div>
    </div>
  );
}
