import { create } from 'zustand';
import { createSyncClient, SyncApiError, type DeviceInfo, type SyncClient } from '../core/sync/client';
import {
  loadKdf, loadTokens, loadUsername, removeKdf, saveKdf, saveTokens, saveUsername, syncApiBaseUrl,
} from '../core/sync/session';
import {
  deriveAuthKey, deriveMasterKey, deriveRecoveryAuthKey, deriveRecoveryKey,
  generateRecoveryCode, PROD_KDF, type KdfParams,
} from '../core/sync/kdf';
import { generateDek, unwrapDek, wrapDek } from '../core/sync/envelope';
import { canonicalInviteCode } from '../core/sync/invite';
import {
  contentRowCount, queueInitialPush, syncNow, type EngineContext, type SyncProgress,
} from '../core/sync/engine';
import { pendingCount } from '../core/sync/outbox';
import { LOCAL_ONLY_TABLES } from '../core/sync/kinds';
import { db, switchDatabase, currentDbName, dbNameFor, DEFAULT_DB_NAME, type DshDB } from '../core/storage/db';
import { clearLocalData, deleteLocalDatabase } from '../core/storage/reset';
import { resetSettingCache } from './useSetting';
import { bumpData } from './useData';
import { useSession } from './useSession';
import { useComposer } from './useComposer';

export type SyncStatus = 'signed-out' | 'locked' | 'needs-choice' | 'idle' | 'syncing' | 'partial' | 'error';

export interface SyncUiState {
  username: string | null;
  status: SyncStatus;
  /**
   * 本次打開頁面後，是否已經用密碼成功解出 DEK。
   * DEK 只存在記憶體裡，所以重新載入頁面後一定是 false（要求重新解鎖）。
   * "已登入面板" 只認這個欄位，不能只看 username：密碼錯時 username 還在，
   * 光看 username 就會出現「密碼錯也看起來登入成功」的假象。
   */
  unlocked: boolean;
  pending: number;
  conflicts: number;
  quota: { used: number; limit: number } | null;
  lastSyncAt: number | null;
  message: string | null;
  devices: DeviceInfo[];
  /** status === 'needs-choice' 时，两边的资料量（给使用者判断） */
  pendingChoice: { localRows: number; cloudBytes: number } | null;
}

/** 測試用的接縫：讓測試注入假伺服器、假 baseUrl 與低成本 KDF */
export interface SyncSeams {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  kdf?: KdfParams;
  syncDeadlineMs?: number;
}

interface SyncRunOptions {
  askIfBothSides?: boolean;
  pullOnly?: boolean;
  queueAll?: boolean;
  throwOnFailure?: boolean;
}

export interface SyncActions {
  /** App 啟動時呼叫：有 token 但沒有 DEK（重新載入頁面）→ locked，要求輸入密碼解鎖 */
  refresh(): void | Promise<void>;
  register(input: { username: string; inviteCode: string; password: string } & SyncSeams): Promise<{ recoveryCode: string }>;
  login(input: { username: string; password: string } & SyncSeams): Promise<void>;
  unlock(password: string, seams?: SyncSeams): Promise<void>;
  logout(): Promise<void>;
  runSync(seams?: SyncSeams, opts?: SyncRunOptions): Promise<void>;
  cancelSync(): void;
  /** 內部：runSync 的互斥/冷卻包裝真正呼叫的單輪同步 */
  _runSyncOnce(seams?: SyncSeams, opts?: SyncRunOptions, signal?: AbortSignal): Promise<void>;
  loadDevices(seams?: SyncSeams): Promise<void>;
  revokeDevice(id: string, seams?: SyncSeams): Promise<void>;
  dismissConflicts(): Promise<void>;
  /** 改密碼：重新包一份 DEK 與恢復碼（舊恢復碼即刻失效），回傳新的恢復碼供 UI 顯示 */
  changePassword(currentPassword: string, nextPassword: string, seams?: SyncSeams): Promise<{ recoveryCode: string }>;
  /** 忘記密碼：用恢復碼解出 DEK、換上新密碼並直接登入 */
  recoverAccount(
    input: { username: string; recoveryCode: string; newPassword: string } & SyncSeams,
  ): Promise<{ recoveryCode: string }>;
  /** 刪除帳號：雲端與本機一起清掉（不可復原） */
  deleteAccount(seams?: SyncSeams): Promise<void>;
  /** 兩邊都有資料時的选择（login 之後 status === 'needs-choice'） */
  resolveConflictChoice(choice: 'cloud' | 'local', seams?: SyncSeams): Promise<void>;
  /** 给冲突面板解密用：拿当前解锁后的 DEK（没解锁就是 null） */
  currentDek(): CryptoKey | null;
}

const INITIAL: SyncUiState = {
  username: null,
  status: 'signed-out',
  unlocked: false,
  pending: 0,
  conflicts: 0,
  quota: null,
  lastSyncAt: null,
  message: null,
  devices: [],
  pendingChoice: null,
};

/** DEK 只存在記憶體：重新載入頁面後必須重新輸入密碼解鎖（spec §9） */
let currentDek: CryptoKey | null = null;
let deviceId: string | null = null;

function currentDeviceId(): string {
  if (!deviceId) deviceId = `dev_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  return deviceId;
}

function deviceLabel(): string {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  return ua ? ua.slice(0, 60) : 'device';
}

function makeClient(seams: SyncSeams = {}, signal?: AbortSignal): SyncClient {
  const baseUrl = seams.baseUrl ?? syncApiBaseUrl();
  if (!baseUrl) throw new Error('這個版本沒有設定同步後端（VITE_SYNC_API）');
  return createSyncClient({
    baseUrl,
    fetchImpl: seams.fetchImpl,
    signal,
    getTokens: loadTokens,
    onTokens: saveTokens,
  });
}

function context(client: SyncClient, database: DshDB, signal?: AbortSignal): EngineContext {
  if (!currentDek) throw new Error('尚未解鎖，請輸入密碼');
  return { db: database, client, dek: currentDek, deviceId: currentDeviceId(), signal };
}

/**
 * 首次註冊：把未登入期間累積的本地資料整批帶進帳號專屬的庫（單向認領）。
 * 一定要**先讀完再換庫**——switchDatabase 會把舊連線關掉，關掉之後就讀不到了。
 */
async function snapshotAnonymousData(source: DshDB): Promise<Array<{ name: string; rows: unknown[] }>> {
  const snapshot: Array<{ name: string; rows: unknown[] }> = [];
  for (const table of source.tables) {
    // 首次注册会清空匿名库；只随本机对话迁移草稿，不将草稿注册为同步种类。
    if (LOCAL_ONLY_TABLES.includes(table.name) && table.name !== 'localDrafts') continue;
    const rows = await source.table(table.name).toArray();
    if (rows.length > 0) snapshot.push({ name: table.name, rows });
  }
  return snapshot;
}

async function writeSnapshot(target: DshDB, snapshot: Array<{ name: string; rows: unknown[] }>): Promise<void> {
  for (const { name, rows } of snapshot) {
    await target.table(name).bulkPut(rows as never);
  }
}

/**
 * 錯誤訊息一律「按 code/status 判斷」，不要用訊息文字猜。
 *
 * 為什麼：Cloudflare 的額度錯誤頁沒有 CORS 標頭，瀏覽器只會丟 TypeError（看起來像斷網），
 * 原文根本到不了 JS；而 worker 現在會把額度/資源問題分成 503 + code backend_quota，
 * 所以 client 端只認 status / code，才不會把「真 500」誤判成額度、或把額度誤判成帳號壞掉。
 */
function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const status = (err as { status?: number } | null)?.status;
  const code = (err as { code?: string } | null)?.code;
  if (raw.includes('VITE_SYNC_API')) return '這個版本沒有設定同步後端';
  if (code === 'sync_timeout' || code === 'sync_deadline' || code === 'sync_cancelled'
    || code === 'missing_receipt' || code === 'bad_response') return raw;
  if (code === 'blob_too_large') return '单个素材超过同步服务的单档大小上限，原件已保留。';
  if (code === 'row_too_large') return '单笔记录超过 256 KiB 的加密大小上限，原件已保留。';
  if (code === 'quota_exceeded') return '本账号的云端空间不足，未上传的资料仍保留在本机。';

  if (code === 'rate_limited' || (status === 429 && code !== 'backend_quota')) {
    return '嘗試太頻繁／請求次數達到雲端限流，請過 1 分鐘再試；本機資料不受影響。';
  }
  if (code === 'backend_quota') {
    return '雲端服務暫時達到額度或資源上限，請稍後再試；本機資料已保留。';
  }
  if (status === 503) return '同步服务暂时不可用，请稍后再试；本机资料已保留。';
  if (raw.includes('Failed to fetch') || raw.includes('NetworkError') || raw.includes('Load failed')) {
    return '无法连接同步服务，请检查网络后重试；本机资料已保留。';
  }
  // WebCrypto 的 DOMException 對使用者完全看不懂，翻成「資料對不上」並給可行的下一步。
  // 注意：單一素材解不開已經在同步引擎裡被接住（跳過 + 提示），走到這裡代表是更根本的金鑰問題。
  if (raw.includes('operation-specific') || raw.includes('OperationError') || raw.includes('解密失敗')) {
    return '解密失敗：本機與雲端的加密資料對不上。請先「退出登入 → 重新登入」再試；'
      + '如果仍然失敗，多半是這個帳號的雲端金鑰來自舊版本、已經損壞，可以試「忘記密碼 → 用恢復碼救回」重建金鑰（本機資料不受影響）。';
  }
  if ((typeof status === 'number' && status >= 500) || raw.includes('伺服器內部錯誤')) {
    return '伺服器內部錯誤（不是你的密碼或資料問題），請稍後再試；一直失敗請截圖回報。';
  }
  return raw;
}

function progressMessage(progress: SyncProgress): string {
  const { phase, pushed, applied, fetched } = progress;
  if (phase === 'uploadBlob') return '正在加密并上传素材（已确认上传 ' + pushed + ' 笔记录）…';
  if (phase === 'upload') return '正在上传本机改动（已确认 ' + pushed + ' 笔）…';
  if (phase === 'pull') return '正在拉取云端记录（已应用 ' + applied + ' 笔）…';
  return '正在补取云端素材（已取回 ' + fetched + ' 个）…';
}

function progressSummary(progress: SyncProgress): string {
  const counters = [
    '已上传 ' + progress.pushed + ' 笔',
    '已拉取 ' + progress.applied + ' 笔',
    '已取回 ' + progress.fetched + ' 个素材',
  ];
  if (progress.repaired) counters.push('已修复 ' + progress.repaired + ' 个旧素材');
  return counters.join('，') + '。';
}

function madeProgress(progress: SyncProgress): boolean {
  return Boolean(progress.pushed || progress.applied || progress.fetched || progress.repaired);
}

// 即使一批接一批有响应，单轮也有时限，并且可以主动停止；未获回执的写入不算成功。
const DEFAULT_SYNC_DEADLINE_MS = 120_000;
let syncInFlight: AbortController | null = null;
let lastManualSyncAt = 0;

function cancelActiveSync(): void {
  syncInFlight?.abort(new SyncApiError(408, 'sync_cancelled', '已停止同步；未确认的本机改动已保留。'));
}

/** 清掉記憶體裡的登入金鑰/裝置 id（清空本機資料、模擬重新載入時用） */
export function resetSyncMemory(): void {
  cancelActiveSync();
  currentDek = null;
  deviceId = null;
}

/** 換庫前先停掉正在跑的生成／摘要，避免串流收尾把訊息寫進「換庫後」的新庫（orphan） */
async function stopActiveGeneration(): Promise<void> {
  const state = useSession.getState();
  if (!state.streaming && !state.summarizing) return;
  state.stop();
  const started = Date.now();
  while (Date.now() - started < 3000) {
    const now = useSession.getState();
    if (!now.streaming && !now.summarizing) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * 換庫 / 登出 / 刪帳號之後把「畫面狀態」也歸零。
 *
 * 只換資料庫不夠：PlayScreen 卸載時 useSession / useComposer 是模組層的，
 * 再切回「遊玩」會看到上一個帳號的卡片、對話與輸入框草稿（init 的冪等守衛會讓它不重讀）。
 */
function resetUiForAccountSwitch(): void {
  useSession.getState().reset();
  useComposer.setState({ texts: {}, images: {} });
}

/** 測試用：模擬「頁面重新載入」——模組記憶體裡的 DEK 與 deviceId 都會消失 */
export function __resetSyncMemoryForTest(): void {
  resetSyncMemory();
  lastManualSyncAt = 0;
}

export const useSync = create<SyncUiState & SyncActions>((set, get) => ({
  ...INITIAL,

  refresh() {
    const tokens = loadTokens();
    const username = loadUsername();
    if (!tokens || !username) {
      set({ ...INITIAL });
      return;
    }
    // token 還在但 DEK 只在記憶體裡 → 需要解鎖。
    // unlocked 直接綁定「記憶體裡有沒有 DEK」：重新載入頁面後 DEK 沒了 → false。
    set({ username, status: currentDek ? get().status : 'locked', message: currentDek ? get().message : null, unlocked: currentDek !== null });

    // 重新載入頁面後連的是**預設庫**（未登入那一份）。不切回帳號專屬的庫，
    // 使用者看到的就是「同步過去的資料不見了」——所以要主動切回來並通知畫面重讀。
    // （DEK 仍然只在記憶體裡：不需解鎖也能看本機資料，但要雲端同步仍得輸入密碼。）
    const target = dbNameFor(username);
    if (currentDbName() === target) return;
    return (async () => {
      await stopActiveGeneration();
      await switchDatabase(target);
      resetSettingCache();
      resetUiForAccountSwitch();
      bumpData('reopen');
    })().catch(() => undefined); // 換庫失敗不該變成未處理 rejection
  },

  async register({ username, inviteCode, password, ...seams }) {
    const name = username.trim().toLowerCase();
    const kdf = seams.kdf ?? PROD_KDF;
    let dekReady = false;
    try {
      const client = makeClient(seams);
      const authKey = await deriveAuthKey(password, name, kdf);
      const masterKey = await deriveMasterKey(password, name, kdf);
      const dek = await generateDek();
      const wrappedDek = await wrapDek(dek, masterKey);
      const recoveryCode = generateRecoveryCode();

      const anonymous = db;
      await client.register({
        username: name,
        // 手抄容易出錯：大小寫、漏破折號、夾帶空白或全角字元都在這裡收斂成正規形式
        inviteCode: canonicalInviteCode(inviteCode),
        authKey,
        kdf: JSON.stringify(kdf),
        wrappedDek,
        recoveryAuthKey: await deriveRecoveryAuthKey(recoveryCode, name),
        recoveryWrappedDek: await wrapDek(dek, await deriveRecoveryKey(recoveryCode, name)),
        label: deviceLabel(),
      });

      saveUsername(name);
      saveKdf(name, kdf);
      currentDek = dek;
      dekReady = true;   // 帳號已經真的建好了：之後再失敗也不能退回註冊表單

      await stopActiveGeneration();
      const snapshot = await snapshotAnonymousData(anonymous);
      const account = await switchDatabase(dbNameFor(name));
      // 先把資料完整寫進帳號庫，成功之後才清匿名庫：
      // 這樣「寫帳號庫失敗（額度/斷網）」時，使用者註冊前的卡片與對話不會兩邊都沒有。
      await writeSnapshot(account, snapshot);
      try {
        await anonymous.open();
        await clearLocalData(anonymous);
      } catch {
        // 匿名庫清不掉不影響註冊（資料已在帳號庫）；之後「清空本機所有資料」會再處理
      }
      set({ username: name, status: 'idle', message: null, unlocked: true });
      // 換庫了：設定快取是舊庫的值，畫面也還停在舊庫的資料
      resetSettingCache();
      resetUiForAccountSwitch();
      bumpData('register');
      await get().runSync(seams, { queueAll: true, throwOnFailure: true });
      return { recoveryCode };
    } catch (err) {
      /*
       * 帳號已經建好（token 與 DEK 都有了）之後才失敗，例如第一次推送失敗：
       * 這時不能退回註冊表單 —— 帳號真的存在，要讓使用者看到帳號面板並按「立即同步」重試。
       */
      set({
        username: dekReady ? name : get().username,
        status: 'error',
        unlocked: dekReady,
        message: errorMessage(err),
      });
      throw err;
    }
  },

  async login({ username, password, ...seams }) {
    const name = username.trim().toLowerCase();
    // 先試本機記住的 KDF 參數，沒記錄就用目前的預設值
    const kdf = seams.kdf ?? loadKdf(name) ?? PROD_KDF;
    try {
      const client = makeClient(seams);
      // 從 A 帳號切到 B：先把 A 的雲端 session 撤掉（本機 token 會被覆蓋，不然 A 永遠掛在裝置清單）
      const previousUser = loadUsername();
      if (previousUser && previousUser !== name && loadTokens()) {
        try {
          await client.logout();
        } catch {
          // 舊 session 撤不掉不影響登入新帳號
        }
      }
      await client.login({ username: name, authKey: await deriveAuthKey(password, name, kdf), label: deviceLabel() });

      const me = await client.me();
      const serverKdf = JSON.parse(me.kdf) as KdfParams;
      const masterKey = await deriveMasterKey(password, name, serverKdf);
      try {
        currentDek = await unwrapDek(me.wrappedDek, masterKey);
      } catch {
        // 登入 API 都過了（密碼正確），卻解不開包好的 DEK：幾乎只可能是雲端金鑰資料壞掉。
        throw new Error('密碼正確，但無法解開這個帳號的加密金鑰（雲端金鑰資料可能已損壞）。可以試「忘記密碼 → 用恢復碼救回」重建金鑰。');
      }

      saveUsername(name);
      saveKdf(name, serverKdf);
      await stopActiveGeneration();
      await switchDatabase(dbNameFor(name));
      resetSettingCache();
      resetUiForAccountSwitch();
      bumpData('login');

      /*
       * 兩邊都有資料時先問使用者要哪一邊（spec §6）。
       * 一定要在 pull 之前問 —— pull 一跑，本地那份就被蓋掉了，選擇也就沒有意義。
       *
       * 但「同一台裝置重新登入」不算：那种情况本机与云端本来就是同一批资料。
       * 判据是 **这个库里有没有同步游标** —— 有游标 = 这台装置同步过，直接拉就好；
       * 没有游标 + 本地非空 + 云端非空 = 真的是「两个来源第一次碰面」，才需要问。
       */
      const localRows = await contentRowCount(db);
      const everSynced = Boolean(await db.syncState.get('cursor').catch(() => undefined));
      if (!everSynced && localRows > 0 && me.quota.used > 0) {
        set({
          username: name,
          status: 'needs-choice',
          unlocked: true,
          pendingChoice: { localRows, cloudBytes: me.quota.used },
          message: '这台装置和云端都有资料，请选择先拉取或先上传。',
        });
        return;
      }

      set({ username: name, status: 'idle', message: null, pendingChoice: null, unlocked: true });
      await get().runSync(seams);
    } catch (err) {
      /*
       * 任何失敗都代表「這個頁面還沒解出 DEK」，所以 unlocked 一定回到 false ——
       * 否則密碼打錯（401）時 username 還在、狀態變 error，畫面就會切到「已登入面板」，
       * 看起來像「密碼錯也能登入」（這是使用者投訴的 bug）。
       * 本機還留著 token 與帳號名 = 使用者本來就登入著、只是重新打開頁面或解鎖時打錯 →
       * 回到 locked 要求正確密碼；否則就是未登入。
       */
      currentDek = null;
      const stillSignedIn = Boolean(loadTokens() && loadUsername());
      set({
        status: stillSignedIn ? 'locked' : 'signed-out',
        unlocked: false,
        message: errorMessage(err),
      });
      throw err;
    }
  },

  currentDek() {
    return currentDek;
  },

  /** 选择先拉取时只读云端，保留本机未发送改动；选择先上传时保留冲突副本。 */
  async resolveConflictChoice(choice, seams = {}) {
    if (get().status !== 'needs-choice') return;
    await get().runSync(seams, { pullOnly: choice === 'cloud', queueAll: choice === 'local' });
  },

  async unlock(password, seams = {}) {
    const name = get().username ?? loadUsername();
    if (!name) {
      set({ ...INITIAL });
      return;
    }
    await get().login({ username: name, password, ...seams });
  },

  async logout() {
    cancelActiveSync();
    try {
      const client = makeClient({});
      await client.logout();
    } catch {
      // 連不上、或這個版本根本沒設後端：一樣要把本地登入狀態清掉（否則等於登出失敗）
      saveTokens(null);
    }
    currentDek = null;
    saveUsername(null);
      await stopActiveGeneration();
    await switchDatabase(DEFAULT_DB_NAME);
    set({ ...INITIAL });
    // 回到未登入的預設庫：設定快取與畫面都必須跟著換，否則看起來像資料消失了
    resetSettingCache();
    resetUiForAccountSwitch();
    bumpData('logout');
  },

  async deleteAccount(seams = {}) {
    cancelActiveSync();
    try {
      const client = makeClient(seams);
      await client.deleteAccount();
    } catch (err) {
      // 伺服器沒刪成功就**不能**清本地：否則使用者以為刪乾淨了，雲端其實還留著一份
      set({ status: 'error', message: errorMessage(err) });
      throw err;
    }
    // 帳號庫清掉後，切回預設庫，**預設庫也要清**：註冊前累積的匿名資料
    // 雖然已搬進帳號庫，但舊版沒清，留著會讓「刪除帳號後本機還有東西」。
    await clearLocalData();
    const deletedName = get().username;
    currentDek = null;
    saveTokens(null);
    saveUsername(null);
    await stopActiveGeneration();
    await switchDatabase(DEFAULT_DB_NAME);
    await clearLocalData();
    if (deletedName) {
      // 「這台裝置用過哪個帳號」的 KDF 與空的帳號庫也要一起清掉，不然刪完帳號本機還有殘留
      removeKdf(deletedName);
      await deleteLocalDatabase(dbNameFor(deletedName));
    }
    set({ ...INITIAL });
    resetSettingCache();
    resetUiForAccountSwitch();
    bumpData('account-deleted');
  },

  async runSync(seams = {}, opts = {}) {
    const username = get().username;
    if (!username || !currentDek) return;
    // 連點「立即同步」：同一時間只允許一輪，避免兩批推送互撞出衝突副本
    if (syncInFlight) return;
    if (opts.askIfBothSides) {
      const now = Date.now();
      if (now - lastManualSyncAt < 4000) {
        set({ message: '同步太頻繁，請稍等幾秒再試（本機資料不受影響）' });
        return;
      }
      lastManualSyncAt = now;
    }
    const control = new AbortController();
    syncInFlight = control;
    const timeout = setTimeout(() => control.abort(new SyncApiError(
      408, 'sync_deadline', '本轮同步已达到时限，可再次同步继续。',
    )), seams.syncDeadlineMs ?? DEFAULT_SYNC_DEADLINE_MS);
    try {
      await get()._runSyncOnce(seams, opts, control.signal);
    } finally {
      clearTimeout(timeout);
      if (syncInFlight === control) syncInFlight = null;
    }
  },

  cancelSync: cancelActiveSync,

  async _runSyncOnce(seams = {}, opts = {}, signal) {
    const target = db;
    const username = get().username;
    const isCurrent = () => target === db && username === get().username;
    let progress: SyncProgress = { phase: 'upload', pushed: 0, applied: 0, fetched: 0, repaired: 0 };
    set({ status: 'syncing', message: '正在准备同步…' });
    try {
      const client = makeClient(seams, signal);
      const ctx = context(client, target, signal);
      // 仅在两个资料来源第一次碰面时询问。检查失败不猜测云端是空的。
      if (opts.askIfBothSides && !(await target.syncState.get('cursor'))) {
        const pending = await pendingCount(target);
        if (pending > 0) {
          const me = await client.me();
          if (me.quota.used > 0) {
            if (isCurrent()) set({
              status: 'needs-choice',
              pendingChoice: { localRows: pending, cloudBytes: me.quota.used },
              message: '本机有还没上传的改动，云端也有资料。请选择先拉取或先上传。',
            });
            return;
          }
        }
      }

      if (opts.queueAll) await queueInitialPush(ctx);
      const result = await syncNow(ctx, {
        pullOnly: opts.pullOnly,
        onProgress(next) {
          progress = next;
          if (isCurrent()) set({ message: progressMessage(next) });
        },
      });
      const [conflicts, quotaUsed, quotaLimit, pending] = await Promise.all([
        target.syncConflicts.count(), target.syncState.get('quotaUsed'), target.syncState.get('quotaLimit'),
        pendingCount(target),
      ]);
      if (!isCurrent()) return;
      signal?.throwIfAborted();
      const notes: string[] = [];
      const { blob_too_large: bigBlobs, row_too_large: bigRows } = result.blocked;
      if (bigBlobs) notes.push(bigBlobs + ' 个素材超过单档同步上限，原件已保留。');
      if (bigRows) notes.push(bigRows + ' 笔记录超过 256 KiB 的加密大小上限，原文已保留。');
      if (pending) notes.push(pending + ' 笔本机改动未上传，已留在本机。');
      if (result.blobsBroken) notes.push(result.blobsBroken + ' 个云端素材无法解密，引用已保留。');
      if (result.blobsPending) notes.push(result.blobsPending + ' 个云端素材尚未取回，下次同步会继续。');
      if (result.hasMore) notes.push('还有云端记录未拉取，下次同步会从这里继续。');
      if (result.conflicts) notes.push('已保留 ' + result.conflicts + ' 笔新的冲突副本，可到下方查看。');
      if (result.issue) notes.push(errorMessage(result.issue));
      const incomplete = pending || result.blobsBroken || result.blobsPending || result.hasMore || result.issue || bigBlobs || bigRows;
      const didWork = madeProgress(progress);
      const status: SyncStatus = incomplete
        ? (!didWork && (result.issue || bigBlobs || bigRows) ? 'error' : 'partial')
        : 'idle';
      const message = status === 'idle' && !didWork
        ? '没有需要同步的新改动。'
        : (status === 'partial' ? '部分同步完成：' : status === 'error' ? '同步未完成：' : '同步完成：')
          + progressSummary(progress) + (notes.length ? ' ' + notes.join(' ') : '');
      let lastSyncAt = get().lastSyncAt;
      if (status === 'idle') {
        lastSyncAt = Date.now();
        await target.syncState.put({ key: 'lastSyncAt', value: String(lastSyncAt) });
      }
      if (!isCurrent()) return;
      const quota = result.issue instanceof SyncApiError ? result.issue.quota : undefined;
      set({
        status, pending, conflicts, pendingChoice: null, message, lastSyncAt,
        quota: quota ?? (quotaLimit ? { used: Number(quotaUsed?.value ?? 0), limit: Number(quotaLimit.value) } : get().quota),
      });
      if (progress.applied || progress.fetched) bumpData('sync');
    } catch (err) {
      const [pending, conflicts] = await Promise.all([
        pendingCount(target).catch(() => get().pending),
        target.syncConflicts.count().catch(() => get().conflicts),
      ]);
      const didWork = madeProgress(progress);
      if (isCurrent()) {
        const notes = pending ? ' ' + pending + ' 笔本机改动未上传，已留在本机。' : '';
        const message = (didWork ? '部分同步完成：' + progressSummary(progress) + ' ' : '同步未完成：')
          + errorMessage(err) + notes;
        const quota = err instanceof SyncApiError ? err.quota : undefined;
        set({ status: didWork ? 'partial' : 'error', pending, conflicts, message, quota: quota ?? get().quota });
        if (progress.applied || progress.fetched) bumpData('sync');
      }
      if (opts.throwOnFailure && !didWork && !(err instanceof SyncApiError && err.code === 'sync_cancelled')) throw err;
    }
  },

  async loadDevices(seams = {}) {
    if (!get().username) return;
    try {
      const client = makeClient(seams);
      set({ devices: await client.devices() });
    } catch (err) {
      set({ message: errorMessage(err) });
    }
  },

  async revokeDevice(id, seams = {}) {
    try {
      const client = makeClient(seams);
      await client.revokeDevice(id);
      set({ devices: (await client.devices()).filter((d) => d.id !== id) });
    } catch (err) {
      set({ message: errorMessage(err) });
    }
  },

  async dismissConflicts() {
    await db.syncConflicts.clear();
    set({ conflicts: 0, message: null });
  },

  async changePassword(currentPassword, nextPassword, seams = {}) {
    const name = get().username;
    if (!name || !currentDek) throw new Error('尚未解鎖，請輸入密碼');
    const currentKdf = seams.kdf ?? loadKdf(name) ?? PROD_KDF;
    const nextKdf = seams.kdf ?? PROD_KDF;
    try {
      const client = makeClient(seams);
      const masterKey = await deriveMasterKey(nextPassword, name, nextKdf);
      const recoveryCode = generateRecoveryCode();
      await client.changePassword({
        oldAuthKey: await deriveAuthKey(currentPassword, name, currentKdf),
        newAuthKey: await deriveAuthKey(nextPassword, name, nextKdf),
        newKdf: JSON.stringify(nextKdf),
        newWrappedDek: await wrapDek(currentDek, masterKey),
        newRecoveryAuthKey: await deriveRecoveryAuthKey(recoveryCode, name),
        newRecoveryWrappedDek: await wrapDek(currentDek, await deriveRecoveryKey(recoveryCode, name)),
      });
      // 本地記住的 KDF 參數要換成新的，否則下次登入會用舊參數算出對不上的 authKey
      saveKdf(name, nextKdf);
      set({ status: 'idle', message: '密码已更新，请抄下新的恢复码（旧的已失效）' });
      return { recoveryCode };
    } catch (err) {
      set({ status: 'error', message: errorMessage(err) });
      throw err;
    }
  },

  async recoverAccount({ username, recoveryCode, newPassword, ...seams }) {
    const name = username.trim().toLowerCase();
    const newKdf = seams.kdf ?? PROD_KDF;
    try {
      const client = makeClient(seams);
      const recoveryKey = await deriveRecoveryKey(recoveryCode, name);
      const start = await client.recoverStart({
        username: name,
        recoveryAuthKey: await deriveRecoveryAuthKey(recoveryCode, name),
      });

      // 用恢復碼解出 DEK，再用新密碼重新包一份
      const dek = await unwrapDek(start.recoveryWrappedDek, recoveryKey);
      const newAuthKey = await deriveAuthKey(newPassword, name, newKdf);
      const nextRecoveryCode = generateRecoveryCode();
      await client.recoverFinish({
        resetToken: start.resetToken,
        newAuthKey,
        newKdf: JSON.stringify(newKdf),
        newWrappedDek: await wrapDek(dek, await deriveMasterKey(newPassword, name, newKdf)),
        newRecoveryAuthKey: await deriveRecoveryAuthKey(nextRecoveryCode, name),
        newRecoveryWrappedDek: await wrapDek(dek, await deriveRecoveryKey(nextRecoveryCode, name)),
      });

      // 救援完成後所有舊 session 都被撤銷了，直接用新密碼登入
      currentDek = dek;
      saveUsername(name);
      saveKdf(name, newKdf);
      await client.login({ username: name, authKey: newAuthKey, label: deviceLabel() });
      await stopActiveGeneration();
      await switchDatabase(dbNameFor(name));
      set({ username: name, status: 'idle', message: null, unlocked: true });
      await get().runSync(seams);
      return { recoveryCode: nextRecoveryCode };
    } catch (err) {
      // 救回失敗：DEK 沒有留在記憶體裡 → unlocked=false（不能出現「沒解鎖卻顯示帳號面板」）
      currentDek = null;
      set({ status: 'error', message: errorMessage(err), unlocked: false });
      throw err;
    }
  },
}));
