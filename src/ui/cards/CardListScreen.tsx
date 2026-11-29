import { useCallback, useEffect, useRef, useState } from 'react';
import type { CardRecord } from '../../core/storage/types';
import { deleteCard, ensureSeedCard, listCards, loadCardPackage, saveCardPackage } from '../../core/storage/cardRepo';
import { packCard, unpackCard } from '../../core/cards/package';
import { exportDshPng, importAnyPng, MAX_PNG_CARD_BYTES } from '../../core/cards/stCard';
import { useNav } from '../../state/useNav';
import { useSession } from '../../state/useSession';
import { useData } from '../../state/useData';
import { downloadBytes, readFileBytes } from './fileUtils';
import { useAssetUrl } from './useAssetUrl';

/**
 * 卡片封面：铺满整个卡片顶部（16:10 通栏大图）。
 * 没有封面就显示渐变底 + 名字首字，而不是把图塞进一个小方块里。
 */
function CardCover({ assetId, fallback }: { assetId?: string; fallback: string }) {
  const url = useAssetUrl(assetId);
  if (url) return <img src={url} alt="" className="h-full w-full object-cover" />;
  return (
    <div className="flex h-full w-full items-center justify-center">
      <span className="text-[30px] font-semibold text-white/90">{fallback}</span>
    </div>
  );
}

export default function CardListScreen() {
  const [cards, setCards] = useState<CardRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [exportOpen, setExportOpen] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const openCard = useSession((s) => s.openCard);
  const setTab = useNav((s) => s.setTab);
  const openEditor = useNav((s) => s.openEditor);
  const showToast = useNav((s) => s.showToast);
  const dataVersion = useData((s) => s.version);

  const refresh = useCallback(async () => {
    let list = await listCards();
    if (list.length === 0) {
      // 首次打开：先把内置卡种下去，任何入口进来都不会看到空列表
      await ensureSeedCard();
      list = await listCards();
    }
    setCards(list);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 登入 / 登出 / 同步之後卡片清單也會整個換一份，不重讀就看不到
  useEffect(() => {
    if (dataVersion > 0) void refresh();
  }, [dataVersion, refresh]);

  const onImport = async (file: File) => {
    setBusy(true);
    try {
      if (file.size > MAX_PNG_CARD_BYTES) throw new Error('卡片文件过大，文件上限为 48 MB');
      const bytes = await readFileBytes(file);
      const lower = file.name.toLowerCase();
      // PNG 一律先試本應用私有區塊（完整互動頁也能還原），沒有才按酒館卡解析
      const pkg = lower.endsWith('.png') ? importAnyPng(bytes) : unpackCard(bytes);
      if (!pkg.json.name) pkg.json.name = file.name.replace(/\.[^.]+$/, '');
      pkg.json.id = '';
      const id = await saveCardPackage(pkg);
      await refresh();
      showToast('导入成功：' + pkg.json.name);
      openEditor(id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onCreate = () => {
    // 只打开一张空白草稿，点了保存才真正创建
    openEditor(null);
  };

  const onExportZip = async (cardId: string, name: string) => {
    try {
      const pkg = await loadCardPackage(cardId);
      if (!pkg) throw new Error('找不到这张卡片');
      setExportOpen(null);
      // 默认不含图片（避免夹带文件、也避免把包撑大）；备份走「导出全部数据」那条路，一定会带图
      const includeAssets = pkg.assets.length > 0
        ? window.confirm(`导出「${name}」\n\n确定 = 含 ${pkg.assets.length} 张图片\n取消 = 不含图片（推荐，包更小）`)
        : false;
      downloadBytes(packCard(pkg, { includeAssets }), name + '.card.zip', 'application/zip');
    } catch (err) {
      showToast('导出失败：' + (err instanceof Error ? err.message : String(err)));
    }
  };

  /**
   * PNG 卡（使用者要求）：
   * 一张 PNG 同时帶酒館標準欄位 + 本應用私有區塊（完整互動頁/世界書），
   * 匯回本應用可以 100% 還原；給外部工具也能讀提示詞。
   */
  const onExportPng = async (cardId: string, name: string) => {
    try {
      const pkg = await loadCardPackage(cardId);
      if (!pkg) throw new Error('找不到这张卡片');
      setExportOpen(null);
      downloadBytes(await exportDshPng(pkg), name + '.png', 'image/png');
      showToast('已导出 PNG 卡（可再导入本应用，也能给酒馆类工具读）');
    } catch (err) {
      showToast('导出失败：' + (err instanceof Error ? err.message : String(err)));
    }
  };

  const onDelete = async (cardId: string) => {
    await deleteCard(cardId);
    await refresh();
    showToast('已删除');
  };

  const onPlay = async (cardId: string) => {
    await openCard(cardId);
    setTab('play');
  };

  return (
    <div className="flex h-full flex-col">
      <header className="dsh-header sticky top-0 z-10 px-4 pb-3 pt-3.5">
        <div className="flex items-end justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[17px] font-semibold text-slate-800">我的卡片</div>
            <div className="mt-0.5 text-[11px] text-slate-400">支持 .card.zip 与 PNG 卡（可导入酒馆卡；本应用导出的 PNG 可完整还原）</div>
          </div>
          <span className="dsh-chip shrink-0 whitespace-nowrap">共 {cards.length} 张</span>
        </div>
      </header>

      <main className="flex-1 overflow-y-auto px-3.5 py-3">
        {cards.map((c) => (
          // 一张卡 = 整张图 + 图片下方的名字/简介/按钮（封面不再塞进小方块）
          <div key={c.id} className="dsh-card mb-3 overflow-hidden">
            <div
              className="relative w-full overflow-hidden rounded-t-[18px]"
              style={{ aspectRatio: '16 / 10', background: 'linear-gradient(140deg,#7bb8ff,#0072e3)' }}
            >
              <CardCover assetId={c.coverAssetId} fallback={Array.from(c.name)[0] ?? '卡'} />
            </div>

            <div className="p-3.5">
              <div className="truncate text-[14px] font-semibold text-slate-800">{c.name}</div>
              <div className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-slate-400">
                {c.description || '（无简介）'}
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => void onPlay(c.id)} className="dsh-btn px-4 py-2 text-[12px]">
                  开始游玩
                </button>
                <button type="button" onClick={() => openEditor(c.id)} className="dsh-chip">编辑</button>
                <button type="button" onClick={() => setExportOpen(exportOpen === c.id ? null : c.id)} className="dsh-chip">导出</button>
                <button
                  type="button"
                  onClick={() => void onDelete(c.id)}
                  className="dsh-chip"
                  style={{ color: '#ef4444', borderColor: 'rgba(239,68,68,0.22)' }}
                >
                  删除
                </button>
              </div>

              {exportOpen === c.id && (
                <div className="mt-2 flex gap-2 rounded-xl bg-black/[0.03] p-2">
                  <button type="button" onClick={() => void onExportZip(c.id, c.name)} className="dsh-chip flex-1 justify-center py-2 text-[12px]">
                    ZIP 包
                  </button>
                  <button type="button" onClick={() => void onExportPng(c.id, c.name)} className="dsh-chip flex-1 justify-center py-2 text-[12px]">
                    PNG 卡
                  </button>
                </div>
              )}
            </div>
          </div>
        ))}

        {cards.length === 0 && (
          <div className="mt-16 text-center text-[13px] text-slate-400">还没有卡片，先新建或导入一张</div>
        )}
      </main>

      <div className="dsh-tabbar flex gap-2 px-3.5 py-3">
        <button type="button" onClick={onCreate} className="dsh-btn-ghost flex-1 py-3 text-[13px]">
          新建卡片
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => fileRef.current?.click()}
          className="dsh-btn flex-1 py-3 text-[13px]"
        >
          导入卡片
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".zip,.png"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void onImport(file);
          }}
        />
      </div>
    </div>
  );
}
