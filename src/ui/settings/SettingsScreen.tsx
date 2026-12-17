import { useCallback, useEffect, useRef, useState } from 'react';
import { db, DEFAULT_DB_NAME, switchDatabase } from '../../core/storage/db';
import type {
  ModelCapability, ModelParams, ModelPresetRecord, ProviderRecord, RegexScriptRecord, ThinkingConfig,
} from '../../core/storage/types';
import { DEFAULT_CAPABILITY, DEFAULT_CONTEXT_LIMIT, DEFAULT_PARAMS, DEFAULT_SUMMARY_TRIGGER, EMPTY_THINKING, SETTING_CONTEXT_LIMIT, SETTING_CONTEXT_MODE, SETTING_SUMMARY_TRIGGER, SUMMARY_MAX_PAIRS_PER_RUN, SUMMARY_TARGET_PERCENT, SUMMARY_TRIGGER_MAX, SUMMARY_TRIGGER_MIN, type ContextMode } from '../../core/storage/types';
import {
  deletePreset, deleteProvider, getActive, listPresets, listProviders,
  savePreset, saveProvider, setActive, testConnection,
} from '../../core/storage/providerRepo';
import { defaultCapabilityFor } from '../../core/providers/registry';
import { exportAll, importAll } from '../../core/storage/backup';
import { localDataSummary, resetDefaultCards, resetSettings, wipeAllLocalData } from '../../core/storage/reset';
import { downloadBytes, readFileBytes } from '../cards/fileUtils';
import { newRegexScript } from '../cards/draft';
import { resetSettingCache, useSetting, useSettingFlag } from '../../state/useSetting';
import { useData } from '../../state/useData';
import { useSession } from '../../state/useSession';
import { useNav } from '../../state/useNav';
import { useClassicDialog } from '../components/ClassicDialog';
import AccountSection from './AccountSection';
import { resetSyncMemory, useSync } from '../../state/useSync';
import { useComposer } from '../../state/useComposer';
import ModSection from './ModSection';
import { useTheme, type ThemeMode } from '../../state/useTheme';

const THEME_CHOICES: { value: ThemeMode; label: string }[] = [
  { value: 'system', label: '跟随系统' }, { value: 'light', label: '浅色' }, { value: 'dark', label: '深色' },
];

const inputClass = 'w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-[13px] outline-none focus:border-[#0072E3]';

/** 上下文条数的合法范围。填错只在「保存」时挡，不要在使用者打字当下把值抢走。 */
const CONTEXT_LIMIT_MIN = 1;
const CONTEXT_LIMIT_MAX = 100;
const DEFAULT_CONTEXT_LIMIT_TEXT = String(DEFAULT_CONTEXT_LIMIT);

/** 本机 / 内网地址：这些服务商（Ollama、LM Studio、局域网中转）本来就不需要 API Key */
const LOCAL_BASE_URL_RE =
  /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?::\d+)?(\/|$)/i;

interface ProviderForm {
  id?: string;
  label: string;
  protocol: 'openai' | 'anthropic';
  baseUrl: string;
  apiKey: string;
  headers: string;
}

const emptyProviderForm: ProviderForm = {
  label: '', protocol: 'openai', baseUrl: 'https://api.deepseek.com', apiKey: '', headers: '{}',
};

export default function SettingsScreen() {
  const [providers, setProviders] = useState<ProviderRecord[]>([]);
  const [presets, setPresets] = useState<ModelPresetRecord[]>([]);
  const [activeProviderId, setActiveProviderId] = useState<string | null>(null);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [form, setForm] = useState<ProviderForm | null>(null);
  const [testMsg, setTestMsg] = useState<string | null>(null);
  const [presetOpen, setPresetOpen] = useState(false);
  const [editingPresetId, setEditingPresetId] = useState<string | null>(null);
  const [presetProvider, setPresetProvider] = useState('');
  const [presetModel, setPresetModel] = useState('');
  const [params, setParams] = useState<ModelParams>({ ...DEFAULT_PARAMS });
  const [capabilities, setCapabilities] = useState<ModelCapability>({ ...DEFAULT_CAPABILITY });
  // 思考強度檔位：每個模型自己一張表（Agnes 有 xhigh、DeepSeek 有 max）；預設不啟用
  const [thinking, setThinking] = useState<ThinkingConfig>(() => ({
    ...EMPTY_THINKING, levels: EMPTY_THINKING.levels.map((l) => ({ ...l })),
  }));
  /**
   * 上下文条数刻意用**字串**存：用 number 的話，使用者把欄位清空會變成 `Number('') = 0`，
   * 受控 input 立刻被塞回一個 0，變成「打都打不了字」。改成存字串、按保存時才驗證。
   */
  const [globalConfig, setGlobalConfig] = useState({
    contextLimit: DEFAULT_CONTEXT_LIMIT_TEXT, prePrompt: '', postPrompt: '', prompt: '',
  });
  const [contextMode, setContextMode] = useState<ContextMode>('recent');
  const [contextLimitError, setContextLimitError] = useState<string | null>(null);
  /**
   * 使用者在這一頁動過的欄位，refresh() 不可以再拿資料庫的值蓋回去。
   * 為什麼需要：refresh() 是异步的（要读 4~5 张表），使用者可能在它 resolve 之前
   * 就点了「全部带」——那一下会被随后落地的 refresh() 悄悄改回旧值。
   */
  const formTouchedRef = useRef(false);
  const [summaryOn, setSummaryOn] = useSettingFlag('summaryEnabled', true);
  const [summaryBatch, setSummaryBatch] = useState('1');
  const [summaryTrigger, setSummaryTrigger] = useState(String(DEFAULT_SUMMARY_TRIGGER));
  const showToast = useNav((s) => s.showToast);
  const { confirm, dialog } = useClassicDialog();
  const reloadCard = useSession((s) => s.reloadCard);
  const reloadSession = useSession((s) => s.reload);
  const refreshModelLabel = useSession((s) => s.refreshModelLabel);
  const [fontScale, setFontScale] = useSetting('fontScale', '16');
  const { mode: themeMode, setMode: setThemeMode } = useTheme();
  const [globalRules, setGlobalRules] = useState<RegexScriptRecord[]>([]);
  const backupRef = useRef<HTMLInputElement>(null);
  const [chatsCount, setChatsCount] = useState(0);
  const dataVersion = useData((s) => s.version);

  const refresh = useCallback(async () => {
    const [ps, ms, active] = await Promise.all([listProviders(), listPresets(), getActive()]);
    setProviders(ps);
    setPresets(ms);
    setActiveProviderId(active?.provider.id ?? null);
    setActivePresetId(active?.preset.id ?? null);
    const cfg = await db.configs.where('scope').equals('global').first();
    const [modeRow, limitRow, batchRow, triggerRow] = await Promise.all([
      db.settings.get(SETTING_CONTEXT_MODE).catch(() => undefined),
      db.settings.get(SETTING_CONTEXT_LIMIT).catch(() => undefined),
      db.settings.get('summaryBatchPairs').catch(() => undefined),
      db.settings.get(SETTING_SUMMARY_TRIGGER).catch(() => undefined),
    ]);
    if (!formTouchedRef.current) {
      setContextMode(modeRow?.value === 'all' ? 'all' : 'recent');
      setSummaryBatch(String(batchRow?.value ?? '1'));
      setSummaryTrigger(String(triggerRow?.value ?? DEFAULT_SUMMARY_TRIGGER));
      setGlobalConfig({
        // 沒有設定列時顯示預設值，而不是 0——那個 0 就是使用者抱怨「刪掉又自己彈回來」的元凶
        contextLimit: String(limitRow?.value ?? DEFAULT_CONTEXT_LIMIT_TEXT),
        prePrompt: cfg?.prePrompt ?? '',
        postPrompt: cfg?.postPrompt ?? '',
        prompt: cfg?.prompt ?? '',
      });
    }
    const rules = await db.regexScripts.where('scope').equals('global').toArray();
    setGlobalRules(rules.sort((a, b) => a.order - b.order));
    setChatsCount(await db.chats.count());
  }, []);

  useEffect(() => {
    void refresh().catch(() => undefined); // 清空本機資料／換庫瞬間連線可能正好被關掉，不要變成未處理的 rejection
  }, [refresh]);

  // 登入 / 登出 / 同步之後，這一頁也要跟著換一份資料
  useEffect(() => {
    if (dataVersion > 0) void refresh().catch(() => undefined); // 清空本機資料／換庫瞬間連線可能正好被關掉，不要變成未處理的 rejection
  }, [dataVersion, refresh]);

  const onSaveProvider = async () => {
    if (!form) return;
    let extraHeaders: Record<string, string> = {};
    try {
      extraHeaders = form.headers.trim() ? (JSON.parse(form.headers) as Record<string, string>) : {};
    } catch {
      showToast('额外请求头必须是合法 JSON');
      return;
    }
    // API Key 必填；但本机/内网服务商（Ollama、LM Studio、局域网中转）本来就不需要密钥，放行
    if (!form.apiKey.trim() && !LOCAL_BASE_URL_RE.test(form.baseUrl.trim())) {
      showToast('API Key 不能为空（本机/内网地址可留空）');
      return;
    }
    await saveProvider({
      id: form.id, label: form.label || '未命名服务商', protocol: form.protocol,
      baseUrl: form.baseUrl, apiKey: form.apiKey, extraHeaders,
    });
    setForm(null);
    setTestMsg(null);
    await refresh();
    showToast('服务商已保存');
  };

  const onTest = async (provider: ProviderRecord) => {
    setTestMsg('测试中…');
    try {
      await testConnection(provider);
      setTestMsg('连接成功');
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      setTestMsg('连接失败：' + raw + '（若为 Failed to fetch，多为该站不允许浏览器直连 CORS）');
    }
  };

  const onSaveGlobal = async () => {
    // 只在保存時驗證：欄位是空的（或不是整數、超出範圍）就不給存，並指出問題
    const raw = globalConfig.contextLimit.trim();
    const limit = Number(raw);
    if (contextMode === 'recent' && (!raw || !Number.isInteger(limit) || limit < CONTEXT_LIMIT_MIN || limit > CONTEXT_LIMIT_MAX)) {
      setContextLimitError(`上下文条数要填 ${CONTEXT_LIMIT_MIN}–${CONTEXT_LIMIT_MAX} 之间的整数`);
      showToast('上下文条数不合法，没有保存');
      return;
    }
    setContextLimitError(null);
    const batchNum = Number(summaryBatch.trim());
    const batch = Number.isInteger(batchNum) && batchNum >= 1 && batchNum <= 5 ? batchNum : 1;
    const triggerNum = Number(summaryTrigger.trim());
    const trigger = Number.isInteger(triggerNum) && triggerNum >= SUMMARY_TRIGGER_MIN && triggerNum <= SUMMARY_TRIGGER_MAX
      ? triggerNum
      : DEFAULT_SUMMARY_TRIGGER;
    await db.settings.put({ key: SETTING_CONTEXT_MODE, value: contextMode });
    await db.settings.put({ key: SETTING_CONTEXT_LIMIT, value: String(Number.isFinite(limit) && limit >= 1 ? limit : DEFAULT_CONTEXT_LIMIT) });
    await db.settings.put({ key: 'summaryBatchPairs', value: String(batch) });
    await db.settings.put({ key: SETTING_SUMMARY_TRIGGER, value: String(trigger) });
    setSummaryBatch(String(batch));
    setSummaryTrigger(String(trigger));
    const existing = await db.configs.where('scope').equals('global').first();
    await db.configs.put({
      id: existing?.id ?? 'global-config',
      scope: 'global',
      refId: null,
      memoryLimit: existing?.memoryLimit ?? 6,
      prePrompt: globalConfig.prePrompt,
      postPrompt: globalConfig.postPrompt,
      prompt: globalConfig.prompt,
    });
    showToast('全局配置已保存');
    // 存完了：之後的 refresh() 可以再拿資料庫的值（例如同步拉進別台裝置的設定）
    formTouchedRef.current = false;
  };

  const addGlobalRule = async () => {
    const rule = newRegexScript(globalRules.length);
    await db.regexScripts.put({
      id: rule.id, scope: 'global', chatId: null, name: rule.name, pattern: rule.pattern,
      flags: rule.flags, replacement: rule.replacement, enabled: rule.enabled,
      order: rule.order, target: 'display',
    });
    await refresh();
  };

  const patchGlobalRule = async (id: string, patch: Partial<RegexScriptRecord>) => {
    const row = await db.regexScripts.get(id);
    if (!row) return;
    await db.regexScripts.put({ ...row, ...patch });
    setGlobalRules((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const removeGlobalRule = async (id: string) => {
    await db.regexScripts.delete(id);
    await refresh();
  };

  const onExportBackup = async () => {
    const bytes = await exportAll();
    downloadBytes(bytes, 'dsh-backup-' + new Date().toISOString().slice(0, 10) + '.json', 'application/json');
    showToast('备份已导出（不包含 API 密钥）');
  };

  const onImportBackup = async (file: File) => {
    try {
      const bytes = await readFileBytes(file);
      await importAll(bytes);
      await refresh();
      await reloadCard();
      showToast('备份已导入');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const onSavePreset = async () => {
    if (!presetProvider || !presetModel.trim()) {
      showToast('请选择服务商并填写模型名');
      return;
    }
    if (maxOutputTooLarge) showToast('提醒：最大回复长度大于上下文大小，请求可能被服务商拒绝');
    const presetId = await savePreset({
      id: editingPresetId ?? undefined,
      providerId: presetProvider,
      model: presetModel.trim(),
      params,
      capabilities,
      thinking,
    });
    setPresetOpen(false);
    setPresetModel('');
    const wasEditing = Boolean(editingPresetId);
    setEditingPresetId(null);
    // 還沒有任何「使用中」的模型 → 保存後直接設為當前，不必再手動點一次
    const autoSwitched = !wasEditing && (await getActive()) === null;
    if (autoSwitched) await setActive(presetProvider, presetId);
    await refresh();
    await refreshModelLabel();
    if (wasEditing) showToast('模型配置已更新');
    else showToast(autoSwitched ? '模型配置已保存，并设为当前模型' : '模型配置已保存');
  };

  /** 编辑已有模型配置：把型号、参数与能力勾选载回表单 */
  const openPresetEditor = (preset: ModelPresetRecord) => {
    setEditingPresetId(preset.id);
    setPresetProvider(preset.providerId);
    setPresetModel(preset.model);
    setParams({ ...DEFAULT_PARAMS, ...preset.params });
    setCapabilities({ ...defaultCapabilityFor('openai'), ...preset.capabilities });
    setThinking(preset.thinking
      ? { ...preset.thinking, levels: preset.thinking.levels.map((l) => ({ ...l })) }
      : { ...EMPTY_THINKING, levels: EMPTY_THINKING.levels.map((l) => ({ ...l })) });
    setPresetOpen(true);
  };

  /** 恢復預設設定：保留服務商與模型配置，其餘設定回到出廠值 */
  const onResetSettings = async () => {
    const target = db;
    const okToReset = await confirm('恢复默认设置？',
      '会清掉：记忆条数、全局提示词 / 前置词 / 后置词、字号、记忆托管开关。\n会保留：服务商与模型配置（含 API Key）、卡片、对话、记忆库、正则脚本。',
      '恢复设置',
    );
    if (!okToReset || target !== db) return;
    await resetSettings();
    resetSettingCache();
    await refresh();
    await reloadSession();
    showToast('已恢复默认设置（服务商与模型配置保留）');
  };

  /** 恢復預設卡片：無條件用內置卡片包覆蓋內置示範卡 */
  const onResetCards = async () => {
    const target = db;
    const okToReset = await confirm('恢复默认卡片？',
      '「性癖大图鉴 · 寻找新XP」这一张内置卡会被还原成出厂状态（提示词、互动页、空世界书）。\n你自己导入或新建的卡片不受影响。',
      '恢复卡片',
    );
    if (!okToReset || target !== db) return;
    await resetDefaultCards();
    await reloadCard();
    await reloadSession();
    showToast('内置卡片已恢复默认');
  };

  const onClearLocal = async () => {
    const target = db;
    let summary: Awaited<ReturnType<typeof localDataSummary>> | null = null;
    try {
      summary = await localDataSummary();
    } catch {
      summary = null;
    }
    const lines = [
      '会删除这台装置上：',
      '· 本程式「所有帐号」的本地数据库（含以前登录过的帐号）',
      '· 登录状态（会退出登录，并撤销云端的这台装置 session）',
      '· 界面设置与输入框草稿',
    ];
    if (summary) lines.push('', `当前这台：${summary.cards} 张卡 / ${summary.chats} 个对话 / ${summary.messages} 条讯息。`);
    lines.push(
      '',
      '云端资料不受影响；之后重新登录会从云端同步回来。',
      '内置示范卡会在下次进入「游玩」时自动重建（看到 1 张内置卡是正常的，不是没清干净）。',
    );
    if (target !== db || !await confirm('清空本机所有数据？', lines.join('\n'), '确认清空') || target !== db) return;

    // 先盡量撤掉雲端 session，再清本機：否則「已登入的裝置」清單會一直留著這台
    try {
      if (useSync.getState().username) await useSync.getState().logout();
    } catch {
      // 離線也能清本機
    }

    let report: Awaited<ReturnType<typeof wipeAllLocalData>>;
    try {
      report = await wipeAllLocalData();
    } catch (err) {
      showToast('清空失败：' + (err instanceof Error ? err.message : String(err)));
      return;
    }
    // 重新開一個乾淨的預設庫：清完到 reload 之間畫面還掛著，不能讓它拿著已刪除的連線
    await switchDatabase(DEFAULT_DB_NAME);

    // 記憶體裡的 DEK / 同步狀態 / 會話 / 草稿都要清——模組層狀態不會因為資料庫被刪就消失
    resetSyncMemory();
    resetSettingCache();
    useSession.getState().reset();
    useComposer.setState({ texts: {}, images: {} });
    useSync.getState().refresh();
    useData.getState().bump('cleared');

    if (report.failed.length > 0) {
      /*
       * 有資料庫被其它分頁/視窗占用，deleteDatabase 被 blocked。
       * **不能**報成功：登入狀態還在、舊資料也還在，使用者下次登入同一帳號又會看到它們。
       */
      showToast(`有 ${report.failed.length} 个本地数据库被其它页面占用，未能清除；请关闭其它标签页/窗口后再试一次`);
      return;
    }

    showToast('本机数据已清空，正在重新载入…');
    // 瀏覽器裡直接重新載入最乾淨；測試環境（jsdom 沒實作 navigation）只重畫
    const env = (import.meta as unknown as { env?: { MODE?: string } }).env;
    if (env?.MODE === 'test') return;
    setTimeout(() => {
      try {
        window.location.reload();
      } catch {
        // 某些 WebView 不支援 reload：至少已經清乾淨、UI 已重畫
      }
    }, 200);
  };

  // 使用者要求：上下文計算不做減法，只在模型設定裡提醒「最大回覆長度 > 上下文大小」
  const maxOutputTooLarge = params.maxTokens > params.contextLength;
  const supportedFields: { key: keyof ModelParams; label: string; supported: boolean; step: number; min: number; max: number }[] = [
    { key: 'contextLength', label: '上下文大小（模型能吃多少 token；占用与压缩阈值都按这个算）', supported: true, step: 4096, min: 4096, max: 2000000 },
    { key: 'temperature', label: '温度', supported: capabilities.temperature, step: 0.05, min: 0, max: 2 },
    { key: 'topP', label: 'top_p', supported: capabilities.topP, step: 0.05, min: 0, max: 1 },
    { key: 'presencePenalty', label: '存在惩罚', supported: capabilities.presencePenalty, step: 0.1, min: -2, max: 2 },
    { key: 'frequencyPenalty', label: '频率惩罚', supported: capabilities.frequencyPenalty, step: 0.1, min: -2, max: 2 },
    { key: 'maxTokens', label: '最大回复长度', supported: capabilities.maxTokens, step: 256, min: 256, max: 128000 },
    { key: 'thinkingBudget', label: '思考预算', supported: capabilities.thinkingBudget, step: 512, min: 0, max: 32000 },
  ];

  return (
    <div className="flex h-full flex-col">
      <header className="dsh-header sticky top-0 z-10 px-4 pb-2.5 pt-3.5">
        <div className="text-[15px] font-semibold text-slate-800">设置</div>
        <div className="text-[11px] text-slate-400">模型由你自己接入；数据默认留在本机，登录后可加密同步</div>
      </header>

      <main className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
        <section aria-labelledby="settings-model-heading">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h2 id="settings-model-heading" className="text-[15px] font-semibold text-slate-800">模型接入</h2>
            <button type="button" className="dsh-chip dsh-chip-active min-h-11 shrink-0"
              onClick={() => { setForm({ ...emptyProviderForm }); setTestMsg(null); }}>
              + 添加服务商
            </button>
          </div>

          {providers.length === 0 && !form && (
            <div className="dsh-card mb-2 p-3.5">
              <p className="text-[13px] font-medium text-[var(--dsh-ink)]">还没有配置模型服务</p>
              <p className="mt-1 text-[12px] leading-relaxed text-[var(--dsh-ink-2)]">
                先添加服务商，再新增模型配置并设为当前。不需要注册云同步账号。
              </p>
            </div>
          )}

          {providers.map((p) => (
            <div key={p.id} className="dsh-card mb-2 p-3.5">
              <div className="flex items-center justify-between">
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-medium text-slate-700">
                    {p.label}
                    {activeProviderId === p.id && <span className="ml-2 text-[11px] text-[#0072E3]">使用中</span>}
                  </div>
                  <div className="truncate text-[11px] text-slate-400">{p.protocol} · {p.baseUrl}</div>
                </div>
                <div className="flex shrink-0 gap-2 text-[12px]">
                  <button type="button" className="text-slate-500" onClick={() => void onTest(p)}>测试</button>
                  <button type="button" className="text-slate-500"
                    onClick={() => { setForm({ id: p.id, label: p.label, protocol: p.protocol, baseUrl: p.baseUrl, apiKey: p.apiKey, headers: JSON.stringify(p.extraHeaders ?? {}, null, 2) }); setTestMsg(null); }}>
                    编辑
                  </button>
                  <button type="button" className="text-red-500"
                    onClick={() => void deleteProvider(p.id).then(async () => { await refresh(); await refreshModelLabel(); })}>删除</button>
                </div>
              </div>
            </div>
          ))}

          {testMsg && <div className="mb-2 rounded-xl bg-black/5 px-3 py-2 text-[12px] text-slate-600">{testMsg}</div>}

          {form && (
            <div data-motion="popover" className="dsh-card mb-2 space-y-2.5 p-3.5">
              <input className={inputClass} placeholder="服务商名称" value={form.label}
                onChange={(e) => setForm({ ...form, label: e.target.value })} />
              <select className={inputClass} value={form.protocol}
                onChange={(e) => setForm({ ...form, protocol: e.target.value === 'anthropic' ? 'anthropic' : 'openai' })}>
                <option value="openai">OpenAI 兼容（DeepSeek / OpenRouter / 中转站 / Ollama）</option>
                <option value="anthropic">Anthropic 原生（Claude）</option>
              </select>
              <input className={inputClass} placeholder="Base URL，例如 https://api.deepseek.com" value={form.baseUrl}
                onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} />
              <input className={inputClass} placeholder="API Key" value={form.apiKey}
                onChange={(e) => setForm({ ...form, apiKey: e.target.value })} />
              <textarea className={inputClass + ' font-mono text-[11px]'} rows={3} placeholder='额外请求头 JSON，例如 {"X-Token":"..."}'
                value={form.headers} onChange={(e) => setForm({ ...form, headers: e.target.value })} />
              <div className="flex gap-2">
                <button type="button" onClick={() => void onSaveProvider()}
                  className="dsh-btn flex-1 py-2.5 text-[13px]">保存服务商</button>
                <button type="button" onClick={() => setForm(null)}
                  className="rounded-xl border border-black/10 px-4 py-2 text-[13px] text-slate-500">取消</button>
              </div>
            </div>
          )}

          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-[12px] font-medium text-slate-500">模型配置</h3>
            <button type="button" className="text-[12px] text-[#0072E3]"
              onClick={() => {
                const pid = providers[0]?.id ?? '';
                setPresetProvider(pid);
                setCapabilities({ ...defaultCapabilityFor(providers[0]?.protocol ?? 'openai') });
                setParams({ ...DEFAULT_PARAMS });
                setThinking({ ...EMPTY_THINKING, levels: EMPTY_THINKING.levels.map((l) => ({ ...l })) });
                setPresetOpen(true);
              }}>
              + 新增模型配置
            </button>
          </div>

          {presets.map((m) => {
            const provider = providers.find((p) => p.id === m.providerId);
            return (
              <div key={m.id} className="dsh-card mb-2 flex items-center justify-between px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="truncate text-[13px] text-slate-700">
                    {m.model}
                    {activePresetId === m.id && <span className="ml-2 text-[11px] text-[#0072E3]">使用中</span>}
                  </div>
                  <div className="truncate text-[11px] text-slate-400">{provider?.label ?? '（服务商已删除）'}</div>
                </div>
                <div className="flex shrink-0 gap-2 text-[12px]">
                  <button type="button" className="text-[#0072E3]"
                    onClick={() => void setActive(m.providerId, m.id).then(async () => { await refresh(); await refreshModelLabel(); })}>设为当前</button>
                  <button type="button" className="text-slate-500"
                    onClick={() => openPresetEditor(m)}>编辑</button>
                  <button type="button" className="text-red-500"
                    onClick={() => void deletePreset(m.id).then(async () => { await refresh(); await refreshModelLabel(); })}>删除</button>
                </div>
              </div>
            );
          })}

          {presetOpen && (
            <div data-motion="popover" className="dsh-card mt-2 space-y-2.5 p-3.5">
              <select className={inputClass} value={presetProvider}
                onChange={(e) => {
                  setPresetProvider(e.target.value);
                  const p = providers.find((x) => x.id === e.target.value);
                  setCapabilities({ ...defaultCapabilityFor(p?.protocol ?? 'openai') });
                }}>
                <option value="">选择服务商</option>
                {providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
              </select>
              <input className={inputClass} placeholder="模型名，例如 deepseek-chat" value={presetModel}
                onChange={(e) => setPresetModel(e.target.value)} />

              {supportedFields.map((f) => (
                <div key={f.key} className={f.supported ? '' : 'opacity-40'}>
                  <div className="flex items-center justify-between text-[12px] text-slate-500">
                    <span>{f.label}{!f.supported && '（该协议不支持）'}</span>
                    <span>{String(params[f.key])}</span>
                  </div>
                  <input type="range" className="w-full" disabled={!f.supported} min={f.min} max={f.max} step={f.step}
                    value={params[f.key]}
                    onChange={(e) => setParams({ ...params, [f.key]: Number(e.target.value) })} />
                </div>
              ))}

              {maxOutputTooLarge && (
                <div className="rounded-xl bg-red-50 px-3 py-2 text-[11px] leading-relaxed text-red-600">
                  最大回复长度（{params.maxTokens}）大于上下文大小（{params.contextLength}）。
                  大多数服务商会直接拒绝这种请求，请把「最大回复长度」调小，或把「上下文大小」调大。
                </div>
              )}

              <div className="rounded-xl border border-black/10 p-2.5">
                <label className="flex items-center justify-between gap-2 text-[12px] text-slate-600">
                  <span className="font-medium">思考强度档位（OpenAI 兼容：reasoning_effort）</span>
                  <input
                    type="checkbox"
                    aria-label="启用思考强度档位"
                    checked={thinking.enabled}
                    onChange={(e) => setThinking((t) => ({ ...t, enabled: e.target.checked }))}
                  />
                </label>
                {thinking.enabled && (
                  <>
                    <div className="mt-1 text-[11px] leading-relaxed text-slate-400">
                      只填这个模型真的支持的档位；「显示名」和「发送值」可以不同
                      （例如显示「最高」、发送 high，就代表这个模型的 high 就是 max）。
                    </div>
                    {thinking.levels.map((lv, i) => (
                      <div key={i} className="mt-1.5 flex items-center gap-1.5">
                        <input
                          aria-label={"档位显示名 " + (i + 1)}
                          className={inputClass + " !py-1.5 text-[12px]"}
                          placeholder="显示名，如超高"
                          value={lv.label}
                          onChange={(e) => setThinking((t) => {
                            const levels = t.levels.map((x, xi) => (xi === i ? { ...x, label: e.target.value } : x));
                            return { ...t, levels };
                          })}
                        />
                        <input
                          aria-label={"档位发送值 " + (i + 1)}
                          className={inputClass + " !py-1.5 font-mono text-[12px]"}
                          placeholder="发送值，如 xhigh"
                          value={lv.value}
                          onChange={(e) => setThinking((t) => {
                            const oldValue = t.levels[i]?.value;
                            const levels = t.levels.map((x, xi) => (xi === i ? { ...x, value: e.target.value } : x));
                            const defaultLevel = t.defaultLevel === oldValue ? (e.target.value || null) : t.defaultLevel;
                            return { ...t, levels, defaultLevel };
                          })}
                        />
                        <button
                          type="button"
                          aria-label={"删除档位 " + (i + 1)}
                          className="shrink-0 px-1 text-[12px] text-red-500"
                          onClick={() => setThinking((t) => {
                            const removed = t.levels[i];
                            const levels = t.levels.filter((_, xi) => xi !== i);
                            return {
                              ...t,
                              levels,
                              defaultLevel: t.defaultLevel === removed?.value ? null : t.defaultLevel,
                            };
                          })}
                        >
                          删
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      className="mt-1.5 text-[12px] text-[#0072E3]"
                      onClick={() => setThinking((t) => ({ ...t, levels: [...t.levels, { label: "", value: "" }] }))}
                    >
                      + 添加档位
                    </button>
                    <label className="mt-1.5 block text-[11px] text-slate-500">
                      默认档位：
                      <select
                        aria-label="默认思考档位"
                        className={inputClass + " mt-1 !py-1.5 text-[12px]"}
                        value={thinking.defaultLevel ?? ""}
                        onChange={(e) => setThinking((t) => ({ ...t, defaultLevel: e.target.value || null }))}
                      >
                        <option value="">不传（用服务商默认）</option>
                        {thinking.levels.filter((l) => l.value.trim()).map((l, i) => (
                          <option key={i} value={l.value}>{l.label || l.value} ({l.value})</option>
                        ))}
                      </select>
                    </label>
                  </>
                )}
              </div>

              <div className="flex flex-wrap gap-3 text-[12px] text-slate-500">
                {(['temperature', 'topP', 'presencePenalty', 'frequencyPenalty', 'maxTokens', 'thinkingBudget'] as const).map((key) => (
                  <label key={key} className="flex items-center gap-1">
                    <input type="checkbox" checked={capabilities[key] as boolean}
                      onChange={(e) => setCapabilities({ ...capabilities, [key]: e.target.checked })} />
                    {key} 支持
                  </label>
                ))}
                <label className="flex items-center gap-1">
                  <input type="checkbox" checked={Boolean(capabilities.imageInput)}
                    onChange={(e) => setCapabilities({ ...capabilities, imageInput: e.target.checked })} />
                  支持图片输入
                </label>
              </div>

              <div className="flex gap-2">
                <button type="button" onClick={() => void onSavePreset()}
                  className="dsh-btn flex-1 py-2.5 text-[13px]">保存模型配置</button>
                <button type="button" onClick={() => setPresetOpen(false)}
                  className="rounded-xl border border-black/10 px-4 py-2 text-[13px] text-slate-500">取消</button>
              </div>
            </div>
          )}
        </section>

        <section aria-labelledby="settings-appearance-heading">
          <h2 id="settings-appearance-heading" className="mb-2 text-[15px] font-semibold text-slate-800">外观</h2>
          <div className="dsh-card p-3.5">
            <div role="group" aria-label="配色主题" className="mb-4 border-b border-[var(--dsh-line)] pb-3.5">
              <div className="mb-2 text-[12px] font-medium text-[var(--dsh-ink)]">配色主题</div>
              <div className="grid grid-cols-3 gap-2">
                {THEME_CHOICES.map(({ value, label }) => (
                  <button key={value} type="button" aria-pressed={themeMode === value}
                    className={'dsh-chip min-h-11 justify-center whitespace-nowrap px-2 ' + (themeMode === value ? 'dsh-chip-active' : '')}
                    onClick={() => setThemeMode(value)}>{label}</button>
                ))}
              </div>
            </div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[12px] text-slate-500">正文字号</span>
              <span className="text-[11px] text-slate-400">{fontScale}px</span>
            </div>
            <div className="flex items-center justify-center gap-2">
              {[['14', '小'], ['16', '中'], ['18', '大'], ['20', '特大']].map(([v, label]) => {
                const active = fontScale === v;
                return (
                  <button
                    key={v}
                    type="button"
                    onClick={() => setFontScale(v)}
                    style={{ fontSize: active ? '15px' : '11px' }}
                    className={
                      'transition-all duration-150 ' +
                      (active ? 'dsh-btn px-5 py-2.5 font-semibold' : 'dsh-chip px-3 py-1.5 opacity-70')
                    }
                  >
                    {label}
                  </button>
                );
              })}
            </div>
            <div className="mt-3 rounded-xl bg-black/[0.03] px-3 py-2 text-slate-600" style={{ fontSize: (Number(fontScale) || 16) + 'px' }}>
              预览：她抬头看了你一眼，走廊尽头的风吹得窗户轻轻响了一声。
            </div>
          </div>
        </section>

        <AccountSection />

        <ModSection />

        <section>
          <h2 className="mb-2 text-[13px] font-semibold text-slate-600">上下文与记忆（对所有卡片生效）</h2>
          <div className="space-y-2 rounded-2xl border border-black/10 bg-white p-3">
            <div>
              <div className="mb-1.5 text-[12px] text-slate-500">上下文模式</div>
              <div className="flex gap-2">
                {([['recent', '只带最近 N 条'], ['all', '全部带']] as const).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => { formTouchedRef.current = true; setContextMode(value); }}
                    className={(contextMode === value ? 'dsh-chip dsh-chip-active' : 'dsh-chip') + ' flex-1 justify-center py-2'}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="mt-1.5 text-[11px] leading-relaxed text-slate-400">
                「只带最近 N 条」省钱，但更早的内容要靠下面的摘要记住；
                「全部带」记得最全（窗口内全部都带，受上下文预算裁剪与自动摘要保护），
                但每一轮都要送更多内容，越聊越贵。
              </div>
            </div>
            {contextMode === 'recent' && (
              <label className="block">
                <div className="mb-1 text-[12px] text-slate-500">最近 N 条消息</div>
                <input
                  type="text"
                  inputMode="numeric"
                  aria-label="上下文条数"
                  className={inputClass}
                  value={globalConfig.contextLimit}
                  placeholder={DEFAULT_CONTEXT_LIMIT_TEXT}
                  onChange={(e) => {
                    // 直接存使用者打的字，不要在這裡 Number()——那會把空字串變成 0 而打不了字
                    formTouchedRef.current = true;
                    setGlobalConfig({ ...globalConfig, contextLimit: e.target.value });
                    setContextLimitError(null);
                  }}
                />
                <div className={'mt-1 text-[11px] ' + (contextLimitError ? 'text-red-500' : 'text-slate-400')}>
                  {contextLimitError ?? `默认 ${DEFAULT_CONTEXT_LIMIT_TEXT} 条（用户与 AI 各算一条，不含本轮输入）`}
                </div>
              </label>
            )}
            <div className="rounded-xl bg-black/[0.03] px-3 py-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-medium text-slate-600">记忆库（自动摘要）</span>
                <button
                  type="button"
                  aria-label="记忆托管开关"
                  aria-pressed={summaryOn}
                  onClick={() => setSummaryOn(!summaryOn)}
                  className={'relative h-6 w-11 shrink-0 rounded-full transition ' + (summaryOn ? 'bg-[#0072E3]' : 'bg-black/15')}
                >
                  <span className={'absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ' + (summaryOn ? 'left-[22px]' : 'left-0.5')} />
                </button>
              </div>
              <div className="mt-1.5 text-[11px] leading-relaxed text-slate-500">
                开启后：掉出上下文的对话会按「对」（一条你的输入 + 一条 AI 回复）交给模型压成摘要，
                存进记忆库，并在下一轮提示词里以「更早的对话摘要」回注 —— 让 AI 记得窗口外面发生过什么。
                摘要分「用户 / 叙事」两段，AI 不会把你的选择当成自己写的。
                关掉后：窗口外的内容不再记录（长对话会失忆）。
              </div>
              {summaryOn && (
                <>
                  <label className="mt-2 block">
                    <div className="mb-1 text-[11px] text-slate-500">
                      上下文占用达到多少 % 就自动压缩旧对话（默认 {DEFAULT_SUMMARY_TRIGGER}，最高 {SUMMARY_TRIGGER_MAX}）
                    </div>
                    <input
                      type="text"
                      inputMode="numeric"
                      aria-label="压缩触发阈值"
                      className={inputClass}
                      value={summaryTrigger}
                      placeholder={String(DEFAULT_SUMMARY_TRIGGER)}
                      onChange={(e) => { formTouchedRef.current = true; setSummaryTrigger(e.target.value); }}
                    />
                    <div className="mt-1 text-[11px] leading-relaxed text-slate-400">
                      达到阈值就从最老的对话开始压，压到大约{' '}
                      {Math.max(10, Math.min(SUMMARY_TARGET_PERCENT, (Number(summaryTrigger) || DEFAULT_SUMMARY_TRIGGER) - 15))}% 就停手
                      （默认 {DEFAULT_SUMMARY_TRIGGER}% 触发、压到 {SUMMARY_TARGET_PERCENT}%）；
                      一次最多 {SUMMARY_MAX_PAIRS_PER_RUN} 对，不够下一轮继续。
                      「只带最近 N 条」模式另有规则：掉出窗口的对话一定会被压（否则直接丢失）。
                      已经压成摘要的原文不会再送进提示词（避免原文与摘要双份、越压越大）；
                      摘要如果并不比原文短，会直接保留原文，绝不「越压越长」。
                    </div>
                  </label>
                  <label className="mt-2 block">
                    <div className="mb-1 text-[11px] text-slate-500">攒够几对再压缩（N 对合成 1 条摘要；1 = 一掉出就压，调大更省钱）</div>
                    <input
                      type="text"
                      inputMode="numeric"
                      aria-label="攒够几对再压缩"
                      className={inputClass}
                      value={summaryBatch}
                      placeholder="1"
                      onChange={(e) => { formTouchedRef.current = true; setSummaryBatch(e.target.value); }}
                    />
                  </label>
                </>
              )}
            </div>
            <label className="block">
              <div className="mb-1 text-[12px] text-slate-500">全局前置词（排在全局提示词之前）</div>
              <textarea aria-label="全局前置词" className={inputClass} rows={3} value={globalConfig.prePrompt}
                onChange={(e) => setGlobalConfig({ ...globalConfig, prePrompt: e.target.value })} />
            </label>
            <label className="block">
              <div className="mb-1 text-[12px] text-slate-500">全局提示词</div>
              <textarea aria-label="全局提示词" className={inputClass} rows={4} value={globalConfig.prompt}
                onChange={(e) => setGlobalConfig({ ...globalConfig, prompt: e.target.value })} />
            </label>
            <label className="block">
              <div className="mb-1 text-[12px] text-slate-500">后置词</div>
              <textarea aria-label="全局后置词" className={inputClass} rows={3} value={globalConfig.postPrompt}
                onChange={(e) => setGlobalConfig({ ...globalConfig, postPrompt: e.target.value })} />
            </label>
            <button type="button" onClick={() => void onSaveGlobal()}
              className="dsh-btn w-full py-2.5 text-[13px]">保存全局配置</button>
          </div>
        </section>

        <section>
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-[13px] font-semibold text-slate-600">全局正则脚本</h2>
            <button type="button" className="text-[12px] text-[#0072E3]" onClick={() => void addGlobalRule()}>
              + 新增规则
            </button>
          </div>
          {globalRules.map((r) => (
            <div key={r.id} className="dsh-card mb-2 p-3.5">
              <div className="mb-2 flex items-center justify-between">
                <input
                  className="text-[12px] font-medium text-slate-600 outline-none"
                  value={r.name}
                  onChange={(e) => void patchGlobalRule(r.id, { name: e.target.value })}
                />
                <button type="button" className="text-[12px] text-red-500" onClick={() => void removeGlobalRule(r.id)}>
                  删除
                </button>
              </div>
              <input
                className={inputClass}
                placeholder="匹配规则（正则内容本身，不写 /.../g）"
                value={r.pattern}
                onChange={(e) => void patchGlobalRule(r.id, { pattern: e.target.value })}
              />
              <input
                className={inputClass + ' mt-2'}
                placeholder="替换文本（支持 $1 $2 与 HTML，留空为删除）"
                value={r.replacement}
                onChange={(e) => void patchGlobalRule(r.id, { replacement: e.target.value })}
              />
              <div className="mt-2 flex items-center gap-3 text-[12px] text-slate-500">
                <label className="flex items-center gap-1">
                  修饰符
                  <input
                    className="w-16 rounded-lg border border-black/10 px-1 py-0.5"
                    value={r.flags}
                    onChange={(e) => void patchGlobalRule(r.id, { flags: e.target.value })}
                  />
                </label>
                <label className="flex items-center gap-1">
                  <input type="checkbox" checked={r.enabled} onChange={(e) => void patchGlobalRule(r.id, { enabled: e.target.checked })} />
                  启用
                </label>
              </div>
            </div>
          ))}
          {globalRules.length === 0 && (
            <div className="rounded-2xl border border-dashed border-black/15 py-4 text-center text-[12px] text-slate-400">
              还没有全局正则规则
            </div>
          )}
        </section>

        <section>
          <h2 className="mb-2 text-[13px] font-semibold text-slate-600">数据管理</h2>
          <div className="space-y-2 rounded-2xl border border-black/10 bg-white p-3">
            <div className="text-[12px] text-slate-500">
              数据全部存在本机浏览器里。换设备或清理浏览器前，请先导出备份。备份文件未加密，包含对话和素材；为保护密钥，API Key 和额外请求头不会导出，换设备后需重新填写。
            </div>
            <button type="button" onClick={() => void onExportBackup()}
              className="dsh-btn w-full py-2.5 text-[13px]">
              导出全部数据
            </button>
            <button type="button" onClick={() => backupRef.current?.click()}
              className="dsh-btn-ghost w-full py-2.5 text-[13px]">
              导入备份
            </button>
            <input
              ref={backupRef}
              type="file"
              accept=".json,.dshbackup"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void onImportBackup(file);
              }}
            />
            <div className="text-[11px] text-slate-400">
              当前共 {chatsCount} 个会话 · 卡片与设置一并导出
            </div>
          </div>
        </section>

        <section>
          <h2 className="mb-2 text-[13px] font-semibold text-slate-600">恢复与重置</h2>
          <div className="space-y-2 rounded-2xl border border-black/10 bg-white p-3">
            <div className="text-[12px] text-slate-500">
              下面三个按钮都会先弹确认框，按了才真的执行。
            </div>
            <button type="button" onClick={() => void onResetSettings()}
              className="dsh-btn-ghost w-full py-2.5 text-[13px]">
              恢复默认设置
            </button>
            <div className="text-[11px] text-slate-400">
              清掉记忆条数、全局提示词 / 前置词 / 后置词、字号、记忆托管开关；
              <span className="text-slate-500">服务商与模型配置（含 API Key）会保留</span>，
              卡片、对话、记忆库、正则脚本也不动。
            </div>
            <button type="button" onClick={() => void onResetCards()}
              className="dsh-btn-ghost w-full py-2.5 text-[13px]">
              恢复默认卡片
            </button>
            <div className="text-[11px] text-slate-400">
              把内置那张「性癖大图鉴 · 寻找新XP」还原成出厂状态（自带互动页 + 空世界书）。
              你自己导入或新建的卡片不受影响。
            </div>
            <button type="button" onClick={() => void onClearLocal()}
              className="w-full rounded-full border py-2.5 text-[13px]"
              style={{ borderColor: 'var(--dsh-danger-border)', color: 'var(--dsh-danger)' }}>
              清空本机所有数据
            </button>
            <div className="text-[11px] text-slate-400">
              所有账号的本机数据库、登录状态、设置与草稿都会删掉（云端不动），并会退出登录。
              要删云端那份，请到上面「账号」里用「删除账号与云端数据」。
            </div>
          </div>
        </section>
      </main>
      {dialog}
    </div>
  );
}
