import { create } from 'zustand';
import type { ChatImageDraft } from '../core/storage/chatImages';
import { db, type LocalDraftRecord } from '../core/storage/db';
import { useNav } from './useNav';

/**
 * 输入框草稿（按对话 id 存）。
 *
 * 为什么要放到 store 而不是 Composer 的 useState：切到「卡片 / 设置」再切回来时
 * PlayScreen 会被卸载，组件内 state 直接消失 —— 使用者回来发现刚打的一大段字没了。
 * 内存用于界面，文字与图片分别立即提交到当前账号的本机库。没有等待卸载才写的计时器。
 */
export interface ComposerDraftState {
  texts: Record<string, string>;
  images: Record<string, readonly ChatImageDraft[]>;
  setText: (key: string, text: string) => void;
  setImages: (key: string, images: readonly ChatImageDraft[]) => void;
  clear: (key: string) => void;
  load: (key: string) => Promise<void>;
  forget: (key: string) => void;
}

function save(row: LocalDraftRecord) {
  const target = db;
  const empty = row.part === 'text' ? !row.text : !row.images.length;
  const write: Promise<unknown> = empty ? target.localDrafts.delete([row.chatId, row.part]) : target.localDrafts.put(row);
  void write.catch(() => {
    if (db === target) useNav.getState().showToast('草稿未能保存到本机，请检查储存空间，暂勿关闭页面。');
  });
}

export const useComposer = create<ComposerDraftState>((set, get) => ({
  texts: {},
  images: {},
  load: async (key) => {
    const target = db;
    const before = get();
    // 已打开的输入框以本次编辑为准，切回时不重复读取大图。
    if (before.texts[key] !== undefined || before.images[key] !== undefined) return;
    try {
      const rows = await target.localDrafts.where('chatId').equals(key).toArray();
      if (db !== target || get().texts[key] !== before.texts[key] || get().images[key] !== before.images[key]) return;
      for (const row of rows) {
        if (row.part === 'text') set((s) => ({ texts: { ...s.texts, [key]: row.text } }));
        else set((s) => ({ images: { ...s.images, [key]: row.images } }));
      }
    } catch {
      if (target === db) useNav.getState().showToast('无法读取本机草稿，请稍后重试。');
    }
  },
  setImages: (key, images) => set((state) => {
    save({ chatId: key, part: 'images', images });
    const next = { ...state.images };
    if (images.length) next[key] = images;
    else delete next[key];
    return { images: next };
  }),
  setText: (key, text) => {
    if (get().texts[key] === text) return;
    save({ chatId: key, part: 'text', text });
    set((state) => ({ texts: { ...state.texts, [key]: text } }));
  },
  clear: (key) => {
    save({ chatId: key, part: 'text', text: '' });
    save({ chatId: key, part: 'images', images: [] });
    get().forget(key);
  },
  // 发送及删除对话已在同一事务中清理本机记录，只需释放内存。
  forget: (key) => set((state) => {
    if (state.texts[key] === undefined && state.images[key] === undefined) return state;
    const texts = { ...state.texts };
    const images = { ...state.images };
    delete texts[key];
    delete images[key];
    return { texts, images };
  }),
}));
