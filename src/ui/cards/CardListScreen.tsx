import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CardRecord } from '../../core/storage/types';
import { currentDbName, db } from '../../core/storage/db';
import { deleteCard, ensureSeedCard, listCards, loadCardPackage, saveCardPackage } from '../../core/storage/cardRepo';
import { packCard, unpackCard } from '../../core/cards/package';
import { exportDshPng, importAnyPng, MAX_PNG_CARD_BYTES } from '../../core/cards/stCard';
import { useNav } from '../../state/useNav';
import { useClassicDialog } from '../components/ClassicDialog';
import { useSession } from '../../state/useSession';
import { useComposer } from '../../state/useComposer';
import { useData } from '../../state/useData';
import { useRecentPlay } from '../../state/useRecentPlay';
import { downloadBytes, readFileBytes } from './fileUtils';
import { useAssetUrl } from './useAssetUrl';
import { CardReorder, LibraryIcon as Icon } from './CardLibraryControls';
import {
  cardExportName, exportCardBatch, matchesCardQuery, normalizeCardQuery, orderedCardIds,
  readCardLibraryPreference, saveCardLibraryPreference, type CardSort, type CardLibraryPreference,
} from './cardLibrary';
import './cardList.css';

const EMPTY_CARDS: CardRecord[] = [];
type LibraryMode = 'browse' | 'select' | 'reorder';

function CardCover({ assetId, fallback }: { assetId?: string; fallback: string }) {
  const url = useAssetUrl(assetId);
  return url ? <img src={url} alt="" loading="lazy" />
    : <span aria-hidden="true" className="card-library-cover-letter">{fallback}</span>;
}

interface CardItemProps {
  card: CardRecord;
  selecting: boolean;
  selected: boolean;
  busy: boolean;
  actions: boolean;
  onSelect: () => void;
  onPlay: () => void;
  onEdit: () => void;
  onActions: () => void;
  onExport: (format: 'zip' | 'png') => void;
  onDelete: () => void;
}

function CardItem({ card, selecting, selected, busy, actions, onSelect, onPlay, onEdit, onActions, onExport, onDelete }: CardItemProps) {
  const actionId = useId();
  const more = useRef<HTMLButtonElement>(null);
  return (
    <article className="dsh-card card-library-card" data-selected={selected || undefined} onKeyDown={(event) => {
      if (event.key === 'Escape' && actions) {
        event.stopPropagation();
        onActions();
        more.current?.focus();
      }
    }}>
      <div className="card-library-cover">
        <CardCover assetId={card.coverAssetId} fallback={Array.from(card.name)[0] ?? '卡'} />
        {selecting && (
          <label className="card-library-checkbox">
            <input type="checkbox" aria-label={'选择：' + card.name} checked={selected} disabled={busy} onChange={onSelect} />
          </label>
        )}
      </div>
      <div className="card-library-card-body">
        <h2>{card.name}</h2>
        {card.author && <p className="card-library-author">{card.author}</p>}
        {card.description && <p className="card-library-description">{card.description}</p>}
        {Array.isArray(card.tags) && card.tags.length > 0 && (
          <div className="card-library-tags">{card.tags.filter((tag) => typeof tag === 'string').slice(0, 3).map((tag, i) =>
            <span key={i}>{tag}</span>)}</div>
        )}
        {!selecting && (
          <div className="card-library-card-controls">
            <button type="button" disabled={busy} onClick={onPlay} className="dsh-btn card-library-control">开始游玩</button>
            <button type="button" disabled={busy} onClick={onEdit} className="dsh-chip card-library-control">编辑</button>
            <button ref={more} type="button" disabled={busy} aria-label={'更多操作：' + card.name}
              aria-expanded={actions} aria-controls={actions ? actionId : undefined}
              onClick={onActions} className="dsh-chip card-library-icon-control card-library-more"><Icon icon="more" /></button>
          </div>
        )}
        {actions && (
          <div id={actionId} className="card-library-card-actions" data-motion="popover">
            <button type="button" disabled={busy} onClick={() => onExport('zip')} className="dsh-chip card-library-control">ZIP 包</button>
            <button type="button" disabled={busy} onClick={() => onExport('png')} className="dsh-chip card-library-control">PNG 卡</button>
            <button type="button" disabled={busy} onClick={onDelete} className="dsh-chip card-library-control card-library-danger">删除卡片</button>
          </div>
        )}
      </div>
    </article>
  );
}

export default function CardListScreen() {
  const dataVersion = useData((s) => s.version);
  const library = currentDbName();
  return <CardLibrary key={library} library={library} dataVersion={dataVersion} />;
}

function CardLibrary({ library, dataVersion }: { library: string; dataVersion: number }) {
  const [loaded, setLoaded] = useState<CardRecord[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [query, setQuery] = useState('');
  const [preferences, setPreferences] = useState<CardLibraryPreference | null>(null);
  const [mode, setMode] = useState<LibraryMode>('browse');
  const [selection, setSelection] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [actionsOpen, setActionsOpen] = useState<string | null>(null);
  const loadVersion = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const queryRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLElement>(null);
  const openCard = useSession((s) => s.openCard);
  const setTab = useNav((s) => s.setTab);
  const openEditor = useNav((s) => s.openEditor);
  const showToast = useNav((s) => s.showToast);
  const { choose, confirm, dialog } = useClassicDialog();
  const { visits } = useRecentPlay();

  const cards = loaded ?? EMPTY_CARDS;
  const normalizedQuery = normalizeCardQuery(query);
  const cardIndex = useMemo(() => new Map(cards.map((card) => [card.id, card])), [cards]);
  const customOrder = useMemo(() => orderedCardIds(cards, preferences?.order ?? []), [cards, preferences]);
  const orderedCards = useMemo(() => {
    if (preferences?.sort === 'custom') return customOrder.flatMap((id) => cardIndex.get(id) ?? []);
    if (preferences?.sort === 'play') {
      return [...cards].sort((a, b) => {
        const left = visits[a.id]?.playedAt ?? -Infinity;
        const right = visits[b.id]?.playedAt ?? -Infinity;
        // 相同或从未游玩时，稳定保留卡片的最近更新顺序。
        return left === right ? 0 : right - left;
      });
    }
    return cards;
  }, [cardIndex, cards, customOrder, preferences?.sort, visits]);
  const visibleCards = useMemo(() => orderedCards.filter((card) => matchesCardQuery(card, normalizedQuery)), [orderedCards, normalizedQuery]);
  const selectedCards = useMemo(() => orderedCards.filter((card) => selection.has(card.id)), [selection, orderedCards]);
  const allVisibleSelected = visibleCards.length > 0 && visibleCards.every((card) => selection.has(card.id));
  const filteredSelectedCount = selectedCards.filter((card) => !matchesCardQuery(card, normalizedQuery)).length;
  const reorderDisabled = Boolean(normalizedQuery) || cards.length < 2 || busy;

  const refresh = useCallback(async () => {
    const request = ++loadVersion.current;
    const isCurrent = () => currentDbName() === library && request === loadVersion.current;
    try {
      let list = await listCards();
      if (list.length === 0 && isCurrent()) {
        // 保留首次打开时种入示例卡的原逻辑。
        await ensureSeedCard();
        if (isCurrent()) list = await listCards();
      }
      if (isCurrent()) {
        setLoaded(list);
        setLoadError(false);
        const available = new Set(list.map((card) => card.id));
        setSelection((old) => [...old].some((id) => !available.has(id))
          ? new Set([...old].filter((id) => available.has(id))) : old);
        setActionsOpen((old) => old && available.has(old) ? old : null);
      }
    } catch {
      if (isCurrent()) setLoadError(true);
    }
  }, [library]);

  useEffect(() => {
    let active = true;
    void readCardLibraryPreference().then((value) => {
      if (active && currentDbName() === library) setPreferences(value);
    });
    return () => { active = false; };
  }, [library]);

  useEffect(() => {
    void refresh();
    return () => { loadVersion.current += 1; };
  }, [dataVersion, refresh]);

  useEffect(() => {
    if (!loaded || !preferences || (preferences.sort !== 'custom' && preferences.order.length === 0)) return;
    if (customOrder.length === preferences.order.length && customOrder.every((id, i) => id === preferences.order[i])) return;
    // 新卡保持首次出现时的顺序，移除的卡片不留废弃编号。
    const next = { sort: preferences.sort, order: customOrder };
    setPreferences(next);
    void saveCardLibraryPreference(library, next);
  }, [customOrder, library, loaded, preferences]);

  function changePreference(next: CardLibraryPreference) {
    setPreferences(next);
    void saveCardLibraryPreference(library, next).then((saved) => {
      if (!saved && currentDbName() === library) showToast('浏览器未能保存排序，当前页面仍可使用。');
    });
  }

  function changeSort(sort: CardSort) {
    changePreference({ sort, order: sort === 'custom' ? customOrder : preferences?.order ?? [] });
  }

  function changeMode(next: LibraryMode) {
    setMode(next);
    setActionsOpen(null);
    setSelection(new Set());
    if (next === 'reorder' || mode === 'reorder') listRef.current?.scrollTo?.({ top: 0 });
  }

  function moveCard(source: string, destination: string) {
    const from = customOrder.indexOf(source);
    const to = customOrder.indexOf(destination);
    if (from < 0 || to < 0 || from === to) return;
    const order = [...customOrder];
    order.splice(to, 0, ...order.splice(from, 1));
    changePreference({ sort: 'custom', order });
  }

  function toggleCard(cardId: string) {
    setSelection((old) => {
      const next = new Set(old);
      if (next.has(cardId)) next.delete(cardId);
      else next.add(cardId);
      return next;
    });
  }

  function toggleAllVisible() {
    setSelection((old) => {
      const next = new Set(old);
      for (const { id } of visibleCards) {
        if (allVisibleSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }

  const onImport = async (file: File) => {
    setBusy(true);
    try {
      if (file.size > MAX_PNG_CARD_BYTES) throw new Error('卡片文件过大，文件上限为 48 MB');
      const bytes = await readFileBytes(file);
      if (currentDbName() !== library) return;
      const pkg = file.name.toLowerCase().endsWith('.png') ? importAnyPng(bytes) : unpackCard(bytes);
      if (!pkg.json.name) pkg.json.name = file.name.replace(/\.[^.]+$/, '');
      pkg.json.id = '';
      const id = await saveCardPackage(pkg);
      await refresh();
      if (currentDbName() !== library) return;
      showToast('导入成功：' + pkg.json.name);
      openEditor(id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onExport = async ({ id, name }: CardRecord, format: 'zip' | 'png') => {
    const target = db;
    setBusy(true);
    try {
      const pkg = await loadCardPackage(id);
      if (currentDbName() !== library) return;
      if (!pkg) throw new Error('找不到这张卡片');
      const filename = cardExportName(name);
      if (format === 'zip') {
        const choice = pkg.assets.length > 0 ? await choose({
          title: '导出卡片 ZIP',
          detail: '「' + name + '」含 ' + pkg.assets.length + ' 张图片。不含图片的 ZIP 会更小。',
          choices: [{ value: 'without', label: '不含图片' }, { value: 'with', label: '包含图片', kind: 'primary' }],
        }) : 'without';
        if (choice === null || target !== db) return;
        downloadBytes(packCard(pkg, { includeAssets: choice === 'with' }), filename + '.card.zip', 'application/zip');
      } else {
        const bytes = await exportDshPng(pkg);
        if (currentDbName() !== library) return;
        downloadBytes(bytes, filename + '.png', 'image/png');
        showToast('已导出 PNG 卡（可再导入本应用，也能给酒馆类工具读）');
      }
      setActionsOpen(null);
    } catch (err) {
      showToast('导出失败：' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setBusy(false);
    }
  };

  const onBatchExport = async () => {
    if (selectedCards.length === 0 || busy) return;
    setBusy(true);
    try {
      const bytes = await exportCardBatch(selectedCards, library);
      if (currentDbName() !== library) return;
      downloadBytes(bytes, '织境AI-卡片-' + selectedCards.length + '张.zip', 'application/zip');
      showToast('已打包 ' + selectedCards.length + ' 张卡片；请在浏览器中查看下载。');
    } catch (err) {
      showToast('导出失败：' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setBusy(false);
    }
  };

  const onDelete = async ({ id, name }: CardRecord) => {
    const target = db;
    setBusy(true);
    try {
      const chatIds = await target.chats.where('cardId').equals(id).primaryKeys();
      const chatCount = chatIds.length;
      if (currentDbName() !== library) return;
      const effects = chatCount > 0 ? '\n' + chatCount + ' 个关联对话也会从对话列表中移除。' : '\n这张卡片没有关联对话。';
      if (!await confirm('删除卡片？', '删除「' + name + '」。' + effects + '\n此操作无法撤销。') || target !== db) return;
      const current = useSession.getState();
      if (current.cardId === id && (current.streaming || current.summarizing)) {
        showToast('请先停止生成或等待本轮结束。');
        return;
      }
      await deleteCard(id);
      if (target !== db) return;
      for (const key of chatIds) useComposer.getState().forget(key);
      if (useSession.getState().cardId === id) useSession.getState().reset();
      await refresh();
      showToast('已删除卡片');
    } catch (err) {
      showToast('删除失败：' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setBusy(false);
    }
  };

  const onPlay = async (cardId: string) => {
    await openCard(cardId);
    if (currentDbName() === library) setTab('play');
  };

  return (
    <div className="card-library">
      <header className="dsh-header card-library-header">
        <div className="card-library-heading">
          <h1>我的卡片</h1>
          <span className="card-library-count" aria-live="polite" aria-atomic="true">
            {!loaded ? '读取中' : normalizedQuery
              ? '找到 ' + visibleCards.length + ' 张／共 ' + cards.length + ' 张'
              : '共 ' + cards.length + ' 张'}
          </span>
        </div>
        {mode === 'reorder' ? (
          <div className="card-library-tools">
            <p className="card-library-hint">拖动把手或使用上下移按钮，顺序会保存在这台设备。</p>
            <button type="button" className="dsh-btn card-library-control" onClick={() => changeMode('browse')}>完成排序</button>
          </div>
        ) : (
          <>
            <div className="card-library-search" role="search">
              <Icon icon="search" />
              <input ref={queryRef} type="search" aria-label="搜寻卡片" value={query}
                placeholder="搜寻卡名、作者、标签或简介"
                onChange={(e) => { setQuery(e.target.value); setActionsOpen(null); }} />
              {query && (
                <button type="button" className="card-library-clear" aria-label="清除搜寻" onClick={() => {
                  setQuery(''); queryRef.current?.focus();
                }}><Icon icon="close" /></button>
              )}
            </div>
            <div className="card-library-tools">
              <div className="dsh-chip card-library-sort">
                <Icon icon="sort" />
                <select aria-label="卡片排序" value={preferences?.sort ?? 'recent'} disabled={busy || !loaded || !preferences}
                  onChange={(event) => {
                    const sort = event.target.value;
                    changeSort(sort === 'custom' || sort === 'play' ? sort : 'recent');
                  }}>
                  <option value="recent">最近更新</option>
                  <option value="play">最近游玩</option>
                  <option value="custom">自定义</option>
                </select>
                <Icon icon="chevron" />
              </div>
              {preferences?.sort === 'custom' && mode === 'browse' && (
                <button type="button" className="dsh-chip card-library-control" disabled={reorderDisabled}
                  title={normalizedQuery ? '请先清除搜寻，再调整完整列表' : undefined}
                  onClick={() => changeMode('reorder')}>调整顺序</button>
              )}
              <button type="button" className="dsh-chip card-library-control card-library-select-toggle"
                disabled={busy || (mode === 'browse' && cards.length === 0)}
                onClick={() => changeMode(mode === 'select' ? 'browse' : 'select')}>
                <Icon icon={mode === 'select' ? 'close' : 'select'} />{mode === 'select' ? '退出多选' : '选择'}
              </button>
            </div>
          </>
        )}
      </header>

      <main ref={listRef} className="card-library-list" data-reordering={mode === 'reorder' || undefined}>
        {loadError && (
          <div className="card-library-empty" data-motion="status">
            <p role="alert">暂时无法读取卡片。</p>
            <button className="dsh-chip card-library-control" type="button" onClick={() => void refresh()}>重试</button>
          </div>
        )}
        {!loaded && !loadError && <p className="card-library-hint" role="status">正在读取卡片…</p>}
        {loaded && !loadError && visibleCards.length === 0 && (
          <div className="card-library-empty" data-motion="status">
            <div className="card-library-empty-icon"><Icon icon="search" /></div>
            <p>{normalizedQuery ? '没有符合的卡片' : '还没有卡片'}</p>
            <span>{normalizedQuery ? '试试其他关键词，或清除搜寻。' : '从新建或导入一张开始。'}</span>
          </div>
        )}
        {mode === 'reorder' ? <CardReorder cards={orderedCards} move={moveCard} /> : visibleCards.map((card) => (
          <CardItem key={card.id} card={card} selecting={mode === 'select'} selected={selection.has(card.id)}
            busy={busy} actions={actionsOpen === card.id} onSelect={() => toggleCard(card.id)}
            onPlay={() => void onPlay(card.id)} onEdit={() => openEditor(card.id)}
            onActions={() => setActionsOpen(actionsOpen === card.id ? null : card.id)}
            onExport={(format) => void onExport(card, format)} onDelete={() => void onDelete(card)} />
        ))}
      </main>
      {dialog}

      {mode === 'select' && (
        <div className="dsh-tabbar card-library-footer" data-motion="panel">
          <div className="card-library-batch-summary">
            <span className="card-library-hint" aria-live="polite">
              已选 {selectedCards.length} 张{filteredSelectedCount > 0 ? '（' + filteredSelectedCount + ' 张不在当前结果）' : ''}
            </span>
            <div className="card-library-batch-controls">
              <button type="button" className="dsh-chip card-library-control" disabled={busy || visibleCards.length === 0}
                onClick={toggleAllVisible}>{allVisibleSelected ? '取消全选' : '全选可见'}</button>
              {selectedCards.length > 0 && (
                <button type="button" className="dsh-chip card-library-control" disabled={busy}
                  onClick={() => setSelection(new Set())}>清空已选</button>
              )}
            </div>
          </div>
          <button type="button" className="dsh-btn card-library-control" disabled={busy || selectedCards.length === 0}
            aria-describedby="card-batch-formats"
            onClick={() => void onBatchExport()}>{busy ? '正在导出…' : '批量导出 ZIP'}</button>
          <p id="card-batch-formats" className="card-library-hint card-library-formats">不含对话；解压后可逐张导入。</p>
        </div>
      )}
      {mode === 'browse' && (
        <div className="dsh-tabbar card-library-footer">
          <div className="card-library-footer-controls">
            <button type="button" disabled={busy} onClick={() => openEditor(null)} className="dsh-btn-ghost card-library-control">新建卡片</button>
            <button type="button" disabled={busy} onClick={() => fileRef.current?.click()} className="dsh-btn card-library-control"
              aria-describedby="card-import-formats">导入卡片</button>
            <input ref={fileRef} type="file" accept=".zip,.png" hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void onImport(file);
              }} />
          </div>
          <p id="card-import-formats" className="card-library-hint card-library-formats">支持 .card.zip 与 PNG 卡（含酒馆卡）</p>
        </div>
      )}
    </div>
  );
}
