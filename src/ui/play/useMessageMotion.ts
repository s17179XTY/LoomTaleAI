import { useState } from 'react';

type Message = { id: string; role: 'user' | 'assistant' };
const NONE: ReadonlySet<string> = new Set();
const STILL = { ids: NONE, draft: false };

type View = {
  messages: readonly Message[];
  chatId: string | null;
  streaming: boolean;
  hasDraft: boolean;
  visible: boolean;
};

/** Only animate appends in this local turn, never a whole reloaded/branched message path. */
export function useMessageMotion(
  messages: readonly Message[], chatId: string | null, streaming: boolean, hasDraft: boolean, visible: boolean,
) {
  const [previous, setPrevious] = useState<{ view: View; motion: typeof STILL }>(
    () => ({ view: { messages, chatId, streaming, hasDraft, visible }, motion: STILL }),
  );
  const last = previous.view;
  if (last.messages === messages && last.chatId === chatId && last.streaming === streaming &&
    last.hasDraft === hasDraft && last.visible === visible) {
    return previous.motion;
  }
  const view = { messages, chatId, streaming, hasDraft, visible };
  if (!visible || !chatId || last.chatId !== chatId) {
    setPrevious({ view, motion: STILL });
    return STILL;
  }

  const localTurn = streaming || last.streaming;
  const newTurn = streaming && !last.streaming;
  let ids = last.visible && !newTurn ? previous.motion.ids : NONE;
  if (last.messages !== messages) {
    const append = localTurn && messages.length > last.messages.length &&
      last.messages.every((message, index) => messages[index].id === message.id);
    if (append) {
      // The live reply already entered as a draft; replacing it with its persisted bubble is not a second entry.
      const entering = messages.slice(last.messages.length)
        .filter((message) => message.role !== 'assistant' || !last.hasDraft)
        .map((message) => message.id);
      if (entering.length) ids = new Set([...ids, ...entering]);
    } else {
      ids = NONE;
    }
  }
  const draft = hasDraft && streaming &&
    (last.hasDraft ? last.visible && previous.motion.draft : last.visible);
  const motion = { ids, draft };
  setPrevious({ view, motion });
  return motion;
}
