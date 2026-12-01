import { fireEvent, render, renderHook, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import Collapse from '../components/Collapse';
import Composer from './Composer';
import MessageBubble from './MessageBubble';
import { useMessageMotion } from './useMessageMotion';

const noop = () => {};

describe('Classic interaction motion hooks', () => {
  it('only marks an explicitly new chat bubble for entry and keeps the same node through stream updates', () => {
    const { rerender } = render(<MessageBubble role="assistant" raw="历史记录" showOptions={false} onOption={noop} />);
    expect(screen.getByText('历史记录').closest('[data-motion="message"]')).toBeNull();

    rerender(<MessageBubble role="assistant" raw="新回复" streaming animateIn showOptions={false} onOption={noop} />);
    const animationNode = screen.getByText('新回复').closest('[data-motion="message"]');
    expect(animationNode).not.toBeNull();

    rerender(<MessageBubble role="assistant" raw="新回复的后续文字" streaming animateIn showOptions={false} onOption={noop} />);
    expect(screen.getByText('新回复的后续文字').closest('[data-motion="message"]')).toBe(animationNode);
  });

  it('discloses the expanded state and marks only newly opened content for entry', () => {
    render(<Collapse summary="查看信息">详情内容</Collapse>);
    const toggle = screen.getByRole('button', { name: '查看信息' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('详情内容')).toBeNull();

    fireEvent.click(toggle);
    const panel = screen.getByText('详情内容');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(panel.dataset.motion).toBe('popover');
  });

  it('makes it clear that a draft can be written before a provider is configured', () => {
    render(<Composer draftKey="motion-no-provider" noModel onSend={noop} />);
    const draft = screen.getByPlaceholderText('可先写草稿，配置模型后发送');
    expect((draft as HTMLTextAreaElement).disabled).toBe(false);
    fireEvent.change(draft, { target: { value: '本机草稿' } });
    expect((draft as HTMLTextAreaElement).value).toBe('本机草稿');
  });
});

type Row = { id: string; role: 'user' | 'assistant' };
type View = { rows: Row[]; chat?: string; streaming?: boolean; draft?: string; hidden?: boolean };
const motionFor = ({ rows, chat, streaming, draft, hidden }: View) =>
  useMessageMotion(rows, chat ?? 'chat', Boolean(streaming), Boolean(draft), !hidden);
const user = (id: string): Row => ({ id, role: 'user' });
const reply = (id: string): Row => ({ id, role: 'assistant' });

describe('chat motion lifecycle', () => {
  it('ignores reloaded history, animates a local user message and the draft once, and does not re-enter on persist', () => {
    const history = [user('u1'), reply('a1')];
    const active = [...history, user('u2')];
    const { result, rerender } = renderHook(motionFor, { initialProps: { rows: [] } as View });
    rerender({ rows: history });
    expect([...result.current.ids]).toEqual([]);

    rerender({ rows: active, streaming: true });
    expect([...result.current.ids]).toEqual(['u2']);
    expect(result.current.draft).toBe(false);
    rerender({ rows: active, streaming: true, draft: '甲' });
    expect(result.current.draft).toBe(true);
    const entered = result.current;
    rerender({ rows: active, streaming: true, draft: '甲乙' });
    expect(result.current).toBe(entered);

    rerender({ rows: [...active, reply('a2')] });
    expect([...result.current.ids]).toEqual(['u2']);
    expect(result.current.draft).toBe(false);
  });

  it('does not reanimate an in-flight reply when reopening the chat or switching away from the author page', () => {
    const rows = [user('u1')];
    const { result, rerender } = renderHook(motionFor, {
      initialProps: { rows, streaming: true, draft: '原有输出' } as View,
    });
    expect(result.current.draft).toBe(false);
    rerender({ rows, streaming: true, draft: '原有输出', hidden: true });
    rerender({ rows, streaming: true, draft: '原有输出' });
    expect(result.current.draft).toBe(false);
    rerender({ rows: [user('other'), reply('other-reply')], chat: 'other' });
    expect([...result.current.ids]).toEqual([]);
  });
});
