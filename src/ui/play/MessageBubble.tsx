import { useMemo } from 'react';
import { renderMessage } from '../../core/render/pipeline';
import type { RegexRule } from '../../core/cards/regex';
import Collapse from '../components/Collapse';
import OptionBar from '../components/OptionBar';
import { StoredChatImage } from './ChatImageView';
import ChatActionIcon from './ChatActionIcon';

export interface MessageActions {
  onRegenerate?: () => void;
  onBranch?: () => void;
  onDelete?: () => void;
  onCopy?: () => void;
  locked?: boolean;
}

const actionClass = 'inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-slate-500 active:bg-black/5 disabled:opacity-40';

function MessageActionRow({ actions }: { actions?: MessageActions }) {
  if (!actions) return null;
  return (
    <div role="group" aria-label="消息操作" className="flex items-center">
      {actions.onBranch && <button type="button" aria-label="分支" className={actionClass} disabled={actions.locked} onClick={actions.onBranch}><ChatActionIcon name="branch" /></button>}
      {actions.onCopy && <button type="button" aria-label="复制文字" className={actionClass} onClick={actions.onCopy}><ChatActionIcon name="copy" /></button>}
      {actions.onRegenerate && <button type="button" aria-label="重新生成回复" className={actionClass} disabled={actions.locked} onClick={actions.onRegenerate}><ChatActionIcon name="retry" /></button>}
      {actions.onDelete && <button type="button" aria-label="删除消息" className={actionClass} disabled={actions.locked} onClick={actions.onDelete}><ChatActionIcon name="delete" /></button>}
    </div>
  );
}

export default function MessageBubble({
  role, raw, onOption, showOptions, streaming, rules, actions, avatarText, avatarUrl, imageAssetIds, animateIn,
}: {
  role: 'user' | 'assistant';
  raw: string;
  imageAssetIds?: string[];
  onOption: (text: string) => void;
  showOptions: boolean;
  streaming?: boolean;
  animateIn?: boolean;
  rules?: RegexRule[];
  actions?: MessageActions;
  avatarText?: string;
  /** 卡片自带的头像；没有就显示 avatarText 的首字 */
  avatarUrl?: string;
}) {
  const result = useMemo(() => renderMessage(raw, { rules: role === 'assistant' ? rules : undefined }), [raw, rules, role]);

  if (role === 'user') {
    return (
      <div data-motion={animateIn ? 'message' : undefined} className="flex items-start justify-end gap-2 px-3 py-2">
        <div className="flex max-w-[78%] flex-col items-end">
          <div
            className="dsh-bubble-user min-w-0 max-w-full whitespace-pre-wrap break-words px-3.5 py-2.5 text-left leading-relaxed"
          >
            {imageAssetIds?.length ? (
              <span className="flex flex-col items-start gap-2">
                {imageAssetIds.map((assetId, index) => <StoredChatImage key={assetId} assetId={assetId} index={index} />)}
                {raw && <span>{raw}</span>}
              </span>
            ) : raw}
          </div>
          <MessageActionRow actions={actions} />
        </div>
        <div className="dsh-avatar">你</div>
      </div>
    );
  }

  return (
    <div data-motion={animateIn ? 'message' : undefined} className="flex items-start gap-2 px-3 py-2">
      <div className="dsh-avatar overflow-hidden">
        {avatarUrl ? <img src={avatarUrl} alt="" className="h-full w-full object-cover" /> : (avatarText || 'AI')}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div
          className="dsh-bubble block w-full px-3.5 py-3 text-left leading-[1.85] text-slate-800"
        >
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

        {!streaming && <MessageActionRow actions={actions} />}
      </div>
    </div>
  );
}
