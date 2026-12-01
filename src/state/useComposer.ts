import { create } from 'zustand';
import type { ChatImageDraft } from '../core/storage/chatImages';

/**
 * 输入框草稿（按对话 id 存）。
 *
 * 为什么要放到 store 而不是 Composer 的 useState：切到「卡片 / 设置」再切回来时
 * PlayScreen 会被卸载，组件内 state 直接消失 —— 使用者回来发现刚打的一大段字没了。
 * 这里放在模组层，重挂载后原样取回；发送成功才清掉。
 */
export interface ComposerDraftState {
  texts: Record<string, string>;
  images: Record<string, readonly ChatImageDraft[]>;
  setText: (key: string, text: string) => void;
  setImages: (key: string, images: readonly ChatImageDraft[]) => void;
  clear: (key: string) => void;
}

export const useComposer = create<ComposerDraftState>((set) => ({
  texts: {},
  images: {},
  setImages: (key, images) => set((state) => {
    const next = { ...state.images };
    if (images.length) next[key] = images;
    else delete next[key];
    return { images: next };
  }),
  setText: (key, text) => set((state) => (
    state.texts[key] === text ? state : { texts: { ...state.texts, [key]: text } }
  )),
  clear: (key) => set((state) => {
    if (state.texts[key] === undefined && state.images[key] === undefined) return state;
    const texts = { ...state.texts };
    const images = { ...state.images };
    delete texts[key];
    delete images[key];
    return { texts, images };
  }),
}));
