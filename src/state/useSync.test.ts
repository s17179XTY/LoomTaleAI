/// <reference types="node" />
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { __resetSyncMemoryForTest, useSync } from './useSync';
import { useData } from './useData';
import { makeFakeServer, makeWorkerEnv, seedInvite } from '../test/fake-server';
import { loadTokens, loadUsername, saveKdf, saveTokens, saveUsername } from '../core/sync/session';
import { currentDbName, db, DEFAULT_DB_NAME, switchDatabase } from '../core/storage/db';
import { TEST_KDF } from '../core/sync/kdf';
import { clearLocalData } from '../core/storage/reset';

const INVITE = 'INV-UI';
const BASE = 'https://api.test';
let server: typeof fetch;
let env: ReturnType<typeof makeWorkerEnv>;

beforeEach(async () => {
  env = makeWorkerEnv();
  await seedInvite(env, INVITE);
  server = makeFakeServer(env);
  saveTokens(null);
  saveUsername(null);
  __resetSyncMemoryForTest();
  await switchDatabase('dsh-roleplay@alice');
  await clearLocalData();
  await switchDatabase(DEFAULT_DB_NAME);
  await clearLocalData();
  useSync.setState({
    username: null, status: 'signed-out', unlocked: false, pending: 0, conflicts: 0, quota: null, lastSyncAt: null, message: null,
  });
  useData.setState({ version: 0, reason: '' });
});

const seams = () => ({ fetchImpl: server, baseUrl: BASE, kdf: TEST_KDF });

describe('useSync', () => {
  it('refresh：沒有 token 時是未登入', () => {
    useSync.getState().refresh();
    expect(useSync.getState().status).toBe('signed-out');
    expect(useSync.getState().username).toBeNull();
  });

  it('register：回傳恢復碼、切到帳號專屬的庫、狀態變 idle', async () => {
    const out = await useSync.getState().register({ username: 'Alice', inviteCode: INVITE, password: 'pw-123', ...seams() });

    expect(out.recoveryCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{52}$/);
    expect(useSync.getState().username).toBe('alice');
    expect(useSync.getState().status).toBe('idle');
    expect(useSync.getState().unlocked).toBe(true);
    expect(currentDbName()).toBe('dsh-roleplay@alice');
    expect(loadTokens()?.accessToken).toBeTruthy();
  });

  it('register：未登入期間的本地資料會被帶進新帳號庫（匿名庫認領）', async () => {
    await db.settings.put({ key: 'before', value: '1' });
    await db.localDrafts.put({ chatId: 'draft-test', part: 'text', text: '未发出的开场' });
    await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
    expect((await db.settings.get('before'))?.value).toBe('1');
    expect(await db.localDrafts.get(['draft-test', 'text'])).toMatchObject({ text: '未发出的开场' });
    expect(await db.syncOutbox.count()).toBe(0);
  });

  it('register：帳號名重複時狀態變 error 並給人話', async () => {
    const env = makeWorkerEnv();
    await seedInvite(env, 'INV-1');
    await seedInvite(env, 'INV-2');
    server = makeFakeServer(env);

    await useSync.getState().register({ username: 'alice', inviteCode: 'INV-1', password: 'pw-1', ...seams() });
    await useSync.getState().logout();

    await expect(
      useSync.getState().register({ username: 'alice', inviteCode: 'INV-2', password: 'pw-2', ...seams() }),
    ).rejects.toThrow();
    expect(useSync.getState().status).toBe('error');
    expect(useSync.getState().message).toContain('帳號名');
  });

  it('runSync：pending 歸零、quota 與 lastSyncAt 有值', async () => {
    await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
    await db.settings.put({ key: 'k', value: 'v' });
    expect(await useSync.getState().pending).toBe(0); // 剛 register 完已經同步過
    await useSync.getState().runSync(seams());
    expect(useSync.getState().pending).toBe(0);
    expect(useSync.getState().quota?.limit).toBeGreaterThan(0);
    expect(useSync.getState().lastSyncAt).toBeGreaterThan(0);
    expect(useSync.getState().status).toBe('idle');
  });

  it('点击后立即进入准备状态，随后报告上传、拉取、素材阶段并给出明确回执', async () => {
    await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
    await db.settings.put({ key: 'sync-progress', value: '1' });
    const steps: string[] = [];
    const unsubscribe = useSync.subscribe((state) => { if (state.message) steps.push(state.message); });
    try {
      const task = useSync.getState().runSync(seams());
      expect(useSync.getState()).toMatchObject({ status: 'syncing', message: expect.stringMatching(/准备|上传/) });
      await task;
      expect(steps.join('|')).toMatch(/准备.*上传.*拉取.*素材/);
      expect(useSync.getState().message).toContain('已上传 1 笔');
      await useSync.getState().runSync(seams());
      expect(useSync.getState().message).toContain('没有需要同步的新改动');
    } finally {
      unsubscribe();
    }
  });

  it('本轮超时不再一直转圈；已确认的提交和未发送的资料分别保留', async () => {
    await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
    await db.settings.put({ key: 'sent-before-timeout', value: '1' });
    const fetchImpl: typeof fetch = (req, init) => String(req).includes('/api/sync/pull')
      ? new Promise(() => {})
      : server(req, init);
    const task = useSync.getState().runSync({ ...seams(), fetchImpl, syncDeadlineMs: 150 });
    await vi.waitFor(() => expect(useSync.getState().message).toContain('拉取'), { timeout: 130, interval: 5 });
    await db.settings.put({ key: 'changed-during-sync', value: 'still-local' });
    await task;
    expect(useSync.getState()).toMatchObject({ status: 'partial', pending: 1 });
    expect(useSync.getState().message).toContain('已上传 1 笔');
    expect(useSync.getState().message).toContain('时限');
    expect(await db.syncOutbox.get(['setting', 'sent-before-timeout'])).toBeUndefined();
    expect(await db.syncOutbox.get(['setting', 'changed-during-sync'])).toBeTruthy();
  }, 600);

  it('普通 503 不是容量超限或免费额度用完；不能伪报成功', async () => {
    await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
    const fetchImpl: typeof fetch = async () => new Response('{"code":"unavailable"}', { status: 503 });
    await useSync.getState().runSync({ ...seams(), fetchImpl });
    expect(useSync.getState()).toMatchObject({ status: 'error', message: expect.stringContaining('同步未完成') });
    expect(useSync.getState().message).not.toContain('额度用完');
    expect(useSync.getState().message).not.toContain('額度用完');
  });

  it('已经同步过的装置手动同步只推增量，不再选整库或请求 /api/me', async () => {
    await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
    await db.settings.put({ key: 'already-in-cloud', value: '1' });
    await useSync.getState().runSync(seams());
    await db.settings.put({ key: 'dirty-only', value: '2' });

    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push(new URL(String(input)).pathname);
      if (new URL(String(input)).pathname === '/api/sync/push') {
        expect(JSON.parse(String(init?.body)).records.map((row: { id: string }) => row.id)).toEqual(['dirty-only']);
      }
      return server(input, init);
    };
    await useSync.getState().runSync({ ...seams(), fetchImpl }, { askIfBothSides: true });
    expect(calls).toEqual(['/api/sync/push', '/api/sync/pull']);
    expect(useSync.getState().status).toBe('idle');
  });

  it('logout：清 token、切回預設庫、帳號庫留在裝置上', async () => {
    await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
    await db.settings.put({ key: 'keep', value: '1' });

    await useSync.getState().logout();

    expect(useSync.getState().status).toBe('signed-out');
    expect(useSync.getState().username).toBeNull();
    expect(useSync.getState().unlocked).toBe(false);
    expect(loadTokens()).toBeNull();
    expect(currentDbName()).toBe(DEFAULT_DB_NAME);

    await switchDatabase('dsh-roleplay@alice');
    expect((await db.settings.get('keep'))?.value).toBe('1');
  });

  it('重新載入頁面後（有 token 但沒有 DEK）是 locked，輸入密碼可解鎖', async () => {
    await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
    // 模擬重新載入：模組記憶體裡的 DEK 沒了
    const moduleState = useSync.getState();
    useSync.setState({ ...moduleState, status: 'signed-out' });
    const { __resetSyncMemoryForTest } = await import('./useSync');
    __resetSyncMemoryForTest();

    useSync.getState().refresh();
    expect(useSync.getState().status).toBe('locked');
    expect(useSync.getState().username).toBe('alice');
    expect(useSync.getState().unlocked).toBe(false);

    await useSync.getState().unlock('pw-123', seams());
    expect(useSync.getState().status).toBe('idle');
    expect(useSync.getState().unlocked).toBe(true);
    expect(currentDbName()).toBe('dsh-roleplay@alice');
  });

  it('解鎖時密碼錯誤：status 回到 locked、unlocked=false，不會變成已登入', async () => {
    await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
    // 模擬重新載入頁面：DEK 只在記憶體裡，所以要先解鎖
    const { __resetSyncMemoryForTest } = await import('./useSync');
    __resetSyncMemoryForTest();
    useSync.getState().refresh();
    expect(useSync.getState().status).toBe('locked');
    expect(useSync.getState().unlocked).toBe(false);

    await expect(useSync.getState().unlock('wrong-pass', seams())).rejects.toThrow();

    // 被投訴的 bug：密碼錯卻看起來「登入成功」（畫面切到帳號面板）
    expect(useSync.getState().status).toBe('locked');
    expect(useSync.getState().unlocked).toBe(false);
    expect(useSync.getState().message).toContain('帳號名或密碼');
    expect(useSync.getState().username).toBe('alice');
    expect(loadUsername()).toBe('alice');
  });

  it('login：換一台裝置（新庫）能用同一組密碼登入並解出同一把 DEK', async () => {
    const first = await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
    expect(first.recoveryCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{52}$/);
    await db.settings.put({ key: 'fromA', value: 'A' });
    await useSync.getState().runSync(seams());
    await useSync.getState().logout();

    // 新裝置：資料庫是空的
    await switchDatabase(`dsh-roleplay@alice-fresh-${Math.random().toString(36).slice(2)}`);

    await useSync.getState().login({ username: 'alice', password: 'pw-123', ...seams() });
    expect(useSync.getState().status).toBe('idle');
    expect(useSync.getState().unlocked).toBe(true);
    expect(currentDbName()).toBe('dsh-roleplay@alice');
    expect((await db.settings.get('fromA'))?.value).toBe('A'); // 拉回來了
  });

  it('login：本機沒有殘留 session 時密碼錯 → 未登入、unlocked=false、訊息保留', async () => {
    await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
    await useSync.getState().logout();
    saveKdf('alice', TEST_KDF);
    await expect(useSync.getState().login({ username: 'alice', password: 'wrong', ...seams() })).rejects.toThrow();
    expect(useSync.getState().status).toBe('signed-out');
    expect(useSync.getState().unlocked).toBe(false);
    expect(useSync.getState().message).toContain('帳號名或密碼');
  });

  it('register 部分失敗（帳號已建好、第一次推送失敗）：unlocked 保持 true、狀態是 error', async () => {
    await db.settings.put({ key: 'seed', value: '1' }); // 有東西要推，才會走到 push
    const failingPush: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.includes('/api/sync/push')) {
        return new Response('{"code":"boom","message":"推送炸了"}', { status: 500 });
      }
      return server(input, init);
    };

    await expect(
      useSync.getState().register({
        username: 'alice', inviteCode: INVITE, password: 'pw-123', fetchImpl: failingPush, baseUrl: BASE, kdf: TEST_KDF,
      }),
    ).rejects.toThrow();

    // 帳號確實建好了：不能退回註冊表單，要讓使用者按「立即同步」重試
    expect(useSync.getState().username).toBe('alice');
    expect(useSync.getState().unlocked).toBe(true);
    expect(useSync.getState().status).toBe('error');
    expect(useSync.getState().message).toBeTruthy();
    expect(loadTokens()?.accessToken).toBeTruthy();
  });

  it('沒有設定後端位址時給出明確訊息（不是靜靜失敗）', async () => {
    await expect(
      useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', fetchImpl: server, kdf: TEST_KDF, baseUrl: '' }),
    ).rejects.toThrow('VITE_SYNC_API');
    expect(useSync.getState().message).toContain('沒有設定同步後端');
  });

  it('換庫與拉取到新資料時都會發 bumpData：畫面才知道要重讀（回歸：同步完 UI 沒更新）', async () => {
    expect(useData.getState().version).toBe(0);

    await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
    const afterRegister = useData.getState().version;
    expect(afterRegister).toBeGreaterThan(0);

    await useSync.getState().logout();
    expect(useData.getState().version).toBeGreaterThan(afterRegister);
  });

  it('refresh：有 token 但重載頁面後連的是預設庫時，會切回帳號專屬的庫', async () => {
    await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
    await db.settings.put({ key: 'mine', value: '1' });

    // 模擬重新載入頁面：DEK 沒了，而且連線回到預設庫
    const { __resetSyncMemoryForTest } = await import('./useSync');
    __resetSyncMemoryForTest();
    await switchDatabase(DEFAULT_DB_NAME);
    const before = useData.getState().version;

    useSync.getState().refresh();
    expect(useSync.getState().status).toBe('locked');

    // refresh 的換庫是非同步的（不能擋住 render），等一下再看
    await new Promise((r) => setTimeout(r, 30));
    expect(currentDbName()).toBe('dsh-roleplay@alice');
    expect(useData.getState().version).toBeGreaterThan(before);
    expect((await db.settings.get('mine'))?.value).toBe('1'); // 看到的是帳號庫的資料
  });

  it('deleteAccount：先刪雲端再清本機、切回預設庫、token 失效', async () => {
    await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
    await db.settings.put({ key: 'doomed', value: '1' });

    await useSync.getState().deleteAccount(seams());

    expect(useSync.getState().status).toBe('signed-out');
    expect(useSync.getState().username).toBeNull();
    expect(loadTokens()).toBeNull();
    expect(currentDbName()).toBe(DEFAULT_DB_NAME);

    // 帳號真的沒了：同一個名字再登入會被拒
    await expect(useSync.getState().login({ username: 'alice', password: 'pw-123', ...seams() })).rejects.toThrow();
  });

  it('deleteAccount：伺服器刪失敗時不清本機（不能讓使用者以為刪乾淨了）', async () => {
    await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
    await db.settings.put({ key: 'safe', value: '1' });

    const failing: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.includes('/api/account')) return new Response('{"code":"boom","message":"炸了"}', { status: 500 });
      return server(input, init);
    };

    await expect(useSync.getState().deleteAccount({ fetchImpl: failing, baseUrl: BASE, kdf: TEST_KDF })).rejects.toThrow();
    expect(currentDbName()).toBe('dsh-roleplay@alice'); // 還在帳號庫
    expect((await db.settings.get('safe'))?.value).toBe('1'); // 本機資料沒被清掉
  });

  describe('两边都有资料时的取舍', () => {
    /** 造出「alice 的库里有资料、但没有任何同步游标」＝从没同步过的本地资料 */
    async function seedUnsyncedLocal() {
      await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
      await db.settings.put({ key: 'fromA', value: 'A' });
      await useSync.getState().runSync(seams());
      await useSync.getState().logout();

      await switchDatabase('dsh-roleplay@alice');
      await db.settings.put({ key: 'fromB', value: 'B' });
      await db.syncState.clear();     // 没有游标 = 这台装置没同步过
    }

    it('本地从没同步过、而且云端已有资料 → 先问，不自动 pull', async () => {
      await seedUnsyncedLocal();

      await useSync.getState().login({ username: 'alice', password: 'pw-123', ...seams() });

      expect(useSync.getState().status).toBe('needs-choice');
      expect(useSync.getState().pendingChoice?.localRows).toBeGreaterThan(0);
      expect(useSync.getState().pendingChoice?.cloudBytes).toBeGreaterThan(0);
      // 还没 pull，本地那份完好
      expect((await db.settings.get('fromB'))?.value).toBe('B');
    });

    it('选先拉取云端不会将本机待同步资料上传，保留本机与云端', async () => {
      await seedUnsyncedLocal();
      await useSync.getState().login({ username: 'alice', password: 'pw-123', ...seams() });
      expect(useSync.getState().status).toBe('needs-choice');

      await useSync.getState().resolveConflictChoice('cloud', seams());

      expect(useSync.getState().status).toBe('partial');
      expect(useSync.getState().pendingChoice).toBeNull();
      expect(useSync.getState().message).toContain('未上传');
      expect((await db.settings.get('fromA'))?.value).toBe('A');
      expect((await db.settings.get('fromB'))?.value).toBe('B');
      expect(await db.syncOutbox.get(['setting', 'fromB'])).toBeTruthy();
      expect(await env.DB.prepare("SELECT id FROM records WHERE kind = 'setting' AND id = 'fromB'").first()).toBeNull();
    });

    it('先上传本机：本机资料出现在云端，不删除仅在云端的记录', async () => {
      await seedUnsyncedLocal();
      await useSync.getState().login({ username: 'alice', password: 'pw-123', ...seams() });
      expect(useSync.getState().status).toBe('needs-choice');

      await useSync.getState().resolveConflictChoice('local', seams());

      // 本机那份还在
      expect((await db.settings.get('fromB'))?.value).toBe('B');
      // 而且真的推上云了（云端点是假的 D1，直接查）
      const pushed = await env.DB.prepare("SELECT id FROM records WHERE kind = 'setting' AND id = 'fromB'")
        .first<{ id: string }>();
      expect(pushed?.id).toBe('fromB');
      expect(await env.DB.prepare("SELECT id FROM records WHERE kind = 'setting' AND id = 'fromA'").first('id')).toBe('fromA');
    });

    it('同一台装置重新登入（有游标）不会被问第二次', async () => {
      await useSync.getState().register({ username: 'alice', inviteCode: INVITE, password: 'pw-123', ...seams() });
      await db.settings.put({ key: 'fromA', value: 'A' });
      await useSync.getState().runSync(seams());
      await useSync.getState().logout();

      await useSync.getState().login({ username: 'alice', password: 'pw-123', ...seams() });

      expect(useSync.getState().status).toBe('idle');
      expect((await db.settings.get('fromA'))?.value).toBe('A');
    });
  });

  it('Cloudflare 429/額度限流：訊息翻成「等額度恢復」而不是原始錯誤', async () => {
    const fetchImpl = (async () => new Response(
      JSON.stringify({ ok: false, code: 'rate_limited', message: 'too many requests' }),
      { status: 429, headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch;
    await expect(useSync.getState().login({
      username: 'alice', password: 'pw', fetchImpl, baseUrl: 'https://api.test', kdf: TEST_KDF,
    })).rejects.toBeTruthy();
    expect(useSync.getState().message ?? '').toContain('限流');
  });

  it('503 backend_quota（Cloudflare 額度/資源）：翻成「等額度恢復」而不是原始錯誤', async () => {
    const fetchImpl = (async () => new Response(
      JSON.stringify({ ok: false, code: 'backend_quota', message: '雲端額度/資源暫時用盡，請稍後再試' }),
      { status: 503, headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch;
    await expect(useSync.getState().login({
      username: 'alice', password: 'pw', fetchImpl, baseUrl: 'https://api.test', kdf: TEST_KDF,
    })).rejects.toBeTruthy();
    expect(useSync.getState().message ?? '').toContain('額度');
  });

  it('真 500 internal：保留「伺服器內部錯誤」但明說不是密碼/資料問題（不誤導成額度）', async () => {
    const fetchImpl = (async () => new Response(
      JSON.stringify({ ok: false, code: 'internal', message: '伺服器內部錯誤（不是你的帳號或資料問題）' }),
      { status: 500, headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch;
    await expect(useSync.getState().login({
      username: 'alice', password: 'pw', fetchImpl, baseUrl: 'https://api.test', kdf: TEST_KDF,
    })).rejects.toBeTruthy();
    expect(useSync.getState().message ?? '').toContain('不是你的密碼或資料問題');
  });
});
