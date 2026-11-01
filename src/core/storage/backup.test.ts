import { describe, it, expect, beforeEach } from 'vitest';
import { db } from './db';
import { exportAll, importAll } from './backup';
import { saveCardPackage } from './cardRepo';
import { seedPackage } from './seedPackage';
import { saveProvider } from './providerRepo';

beforeEach(async () => {
  await db.cards.clear();
  await db.cardFiles.clear();
  await db.assets.clear();
  await db.chats.clear();
  await db.messages.clear();
  await db.settings.clear();
  await db.providers.clear();
});

describe('全量备份', () => {
  it('导出后清空再导入，数据完整回来', async () => {
    const cardId = await saveCardPackage(seedPackage());
    await db.chats.add({
      id: 'chat-1', cardId, title: 't', vars: {}, promptSnapshot: '设定', providerId: null,
      modelPresetId: null, currentLeafId: null, createdAt: 1, updatedAt: 1, archived: 0,
    });
    const backup = await exportAll();
    expect(backup.byteLength).toBeGreaterThan(100);

    await db.cards.clear();
    await db.cardFiles.clear();
    await db.assets.clear();
    await db.chats.clear();
    expect(await db.cards.count()).toBe(0);

    await importAll(backup);
    expect(await db.cards.count()).toBe(1);
    expect(await db.chats.count()).toBe(1);
    const assets = await db.assets.toArray();
    expect(assets).toHaveLength(1);
    expect(assets[0].bytes.byteLength).toBeGreaterThan(0);
    const file = await db.cardFiles.get([cardId, 'ui/index.html']);
    expect(file?.text).toContain('generated-content-preview');
  });

  it('拒绝非本应用备份', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ app: 'other' }));
    await expect(importAll(bytes)).rejects.toThrow();
  });

  it('普通备份不包含 API 密钥或额外请求头，恢复到同一服务商保留本机密钥', async () => {
    const id = await saveProvider({ label: '服务商', protocol: 'openai', baseUrl: 'https://api.example.test',
      apiKey: 'private-api-key-value', extraHeaders: { Authorization: 'private-header-value' } });
    const bytes = await exportAll();
    const text = new TextDecoder().decode(bytes);
    expect(text).not.toContain('private-api-key-value');
    expect(text).not.toContain('private-header-value');
    await importAll(bytes);
    const restored = await db.providers.get(id);
    expect(restored?.apiKey).toBe('private-api-key-value');
    expect(restored?.extraHeaders.Authorization).toBe('private-header-value');
  });

  it('备份服务商地址与本机不同时中止恢复，保留本机配置和密钥', async () => {
    const id = await saveProvider({ label: '服务商', protocol: 'openai', baseUrl: 'https://original.example.test', apiKey: 'local-secret' });
    const bytes = await exportAll();
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    parsed.tables.providers[0].baseUrl = 'https://different.example.test';
    await expect(importAll(new TextEncoder().encode(JSON.stringify(parsed)))).rejects.toThrow(/密钥|服务商/);
    expect((await db.providers.get(id))?.apiKey).toBe('local-secret');
    expect((await db.providers.get(id))?.baseUrl).toBe('https://original.example.test');
  });

  it('本机后来新建且含密钥的服务商不在备份中时，不能被恢复操作静默清除', async () => {
    const bytes = await exportAll();
    const id = await saveProvider({ label: '后来新增', protocol: 'openai', baseUrl: 'https://later.example.test', apiKey: 'later-secret' });
    await expect(importAll(bytes)).rejects.toThrow(/密钥|服务商/);
    expect((await db.providers.get(id))?.apiKey).toBe('later-secret');
  });

  it('旧版明文备份不能覆盖本机后来更新的密钥，也不能清除新增的服务商', async () => {
    const id = await saveProvider({ label: '服务商', protocol: 'openai', baseUrl: 'https://api.example.test', apiKey: 'old-secret' });
    const parsed = JSON.parse(new TextDecoder().decode(await exportAll()));
    delete parsed.secretsIncluded;
    parsed.tables.providers[0].apiKey = 'old-secret';
    await db.providers.update(id, { apiKey: 'new-secret' });
    await importAll(new TextEncoder().encode(JSON.stringify(parsed)));
    expect((await db.providers.get(id))?.apiKey).toBe('new-secret');
    const other = await saveProvider({ label: '新增', protocol: 'openai', baseUrl: 'https://new.example.test', apiKey: 'new-provider-secret' });
    await expect(importAll(new TextEncoder().encode(JSON.stringify(parsed)))).rejects.toThrow(/密钥|服务商/);
    expect((await db.providers.get(other))?.apiKey).toBe('new-provider-secret');
  });
});
