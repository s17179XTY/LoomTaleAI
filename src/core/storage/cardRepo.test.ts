import { describe, it, expect, beforeEach } from 'vitest';
import { db } from './db';
import { deleteCard, ensureSeedCard, listCards, loadCardPackage, saveCardPackage, worldbookOf } from './cardRepo';
import { DEMO_CARD_ID } from './seed';
import { parseCardJson, serializeCardJson, CARD_SPEC, emptyCardJson } from '../cards/spec';
import { packCard, unpackCard } from '../cards/package';
import { strToU8, Zip, ZipDeflate, ZipPassThrough, zipSync } from 'fflate';

const mkPkg = () => {
  const json = emptyCardJson('测试卡');
  json.id = 'card-test-1';
  json.prompts.prompt = '系统提示词';
  json.worldbook = 'worldbook.json';
  json.ui = { entry: 'ui/index.html', autoOpen: true };
  return {
    json,
    texts: [
      { path: 'worldbook.json', text: JSON.stringify({ version: 1, entries: [{ id: 'w1', keys: ['甲'], content: '世界书内容' }] }) },
      { path: 'ui/index.html', text: '<h1>界面</h1>' },
    ],
    assets: [{ path: 'assets/cover.png', mime: 'image/png', bytes: new Uint8Array([137, 80, 78, 71]) }],
  };
};

beforeEach(async () => {
  await db.cardFiles.clear();
  await db.cards.clear();
  await db.assets.clear();
});

describe('卡片清单', () => {
  it('spec 校验与默认值补齐', () => {
    const json = parseCardJson(JSON.stringify({ spec: CARD_SPEC, name: '甲' }));
    expect(json.memory.recentLimit).toBe(6);
    expect(json.prompts.prompt).toBe('');
    expect(() => parseCardJson('{"spec":"other/9"}')).toThrow();
    expect(() => parseCardJson('not json')).toThrow();
  });

  it('序列化后仍可解析', () => {
    const j = emptyCardJson('乙');
    expect(parseCardJson(serializeCardJson(j)).name).toBe('乙');
  });
});

describe('卡片包 zip', () => {
  it('打包再解包内容一致', () => {
    const pkg = mkPkg();
    const bytes = packCard(pkg);
    const back = unpackCard(bytes);
    expect(back.json.name).toBe('测试卡');
    expect(back.texts.find((t) => t.path === 'ui/index.html')?.text).toBe('<h1>界面</h1>');
    expect(back.assets.find((a) => a.path === 'assets/cover.png')?.bytes.length).toBe(4);
  });

  it('图片路径是 .png 但实际内容为 JPEG 时，导入按真实格式识别', () => {
    const pkg = mkPkg();
    pkg.assets[0] = { path: 'assets/cover.png', mime: 'image/jpeg', bytes: new Uint8Array([0xff, 0xd8, 0xff, 1]) };
    const back = unpackCard(packCard(pkg));
    expect(back.assets[0].mime).toBe('image/jpeg');
  });

  it('缺少 card.json 时给出明确错误', () => {
    expect(() => unpackCard(new Uint8Array([1, 2, 3]))).toThrow();
  });

  it('拒绝解压后单文件过大的卡包', () => {
    const pkg = mkPkg();
    const zip = zipSync({ 'card.json': strToU8(JSON.stringify(pkg.json)), 'huge.txt': new Uint8Array(16 * 1024 * 1024 + 1) });
    expect(() => unpackCard(zip)).toThrow(/过大|上限|超出/);
  });

  it('伪造较小的 ZIP 文件头也不能绕过解压大小限制', () => {
    const zip = zipSync({ 'card.json': strToU8(JSON.stringify(mkPkg().json)), 'huge.txt': new Uint8Array(16 * 1024 * 1024 + 1) });
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    for (let offset = 0; offset + 30 < zip.length; offset += 1) {
      if (view.getUint32(offset, true) !== 0x04034b50) continue;
      const length = view.getUint16(offset + 26, true);
      if (new TextDecoder().decode(zip.subarray(offset + 30, offset + 30 + length)) === 'huge.txt') {
        view.setUint32(offset + 22, 1, true);
        break;
      }
    }
    expect(() => unpackCard(zip)).toThrow(/过大|上限|超出|损坏/);
  });

  it('本地文件头和中央目录大小不一致时拒绝部分导入', () => {
    const zip = zipSync({ 'card.json': strToU8(JSON.stringify(mkPkg().json)), 'ui/index.html': strToU8('真实互动页面') });
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    for (let offset = 0; offset + 30 < zip.length; offset += 1) {
      if (view.getUint32(offset, true) !== 0x04034b50) continue;
      const length = view.getUint16(offset + 26, true);
      if (new TextDecoder().decode(zip.subarray(offset + 30, offset + 30 + length)) === 'ui/index.html') {
        view.setUint32(offset + 18, 0, true);
        view.setUint32(offset + 22, 0, true);
        break;
      }
    }
    expect(() => unpackCard(zip)).toThrow(/损坏|不符/);
  });

  it('正常的流式 ZIP（使用数据描述符）仍能导入', () => {
    const chunks: Uint8Array[] = [];
    const zip = new Zip((err, data) => { if (err) throw err; if (data) chunks.push(data); });
    const file = new ZipDeflate('card.json');
    zip.add(file);
    file.push(strToU8(JSON.stringify(mkPkg().json)), true);
    zip.end();
    const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    expect(unpackCard(bytes).json.name).toBe('测试卡');
  });

  it('流式 ZIP 的原始数据包含描述符字节时不能误判为文件结尾', () => {
    const chunks: Uint8Array[] = [];
    const zip = new Zip((err, data) => { if (err) throw err; if (data) chunks.push(data); });
    const metadata = new ZipPassThrough('card.json');
    zip.add(metadata);
    metadata.push(strToU8(JSON.stringify(mkPkg().json)), true);
    const asset = new ZipPassThrough('assets/cover.png');
    zip.add(asset);
    const contents = new Uint8Array([65, 66, 80, 75, 7, 8, 67, 68]);
    asset.push(contents, true);
    zip.end();
    const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    expect(unpackCard(bytes).assets[0].bytes).toEqual(contents);
  });

  it('解压内容与目录校验值不符时拒绝导入', () => {
    const zip = zipSync({ 'card.json': strToU8(JSON.stringify(mkPkg().json)), 'ui/index.html': strToU8('页面内容') }, { level: 0 });
    const data = strToU8('页面内容');
    let found = -1;
    for (let i = 0; i <= zip.length - data.length; i += 1) {
      if (data.every((b, n) => zip[i + n] === b)) { found = i; break; }
    }
    expect(found).toBeGreaterThanOrEqual(0);
    zip[found] ^= 1;
    expect(() => unpackCard(zip)).toThrow(/损坏|不符/);
  });

  it('拒绝包含路径穿越的卡包', () => {
    const zip = zipSync({ 'card.json': strToU8(JSON.stringify(mkPkg().json)), '../outside.txt': strToU8('x') });
    expect(() => unpackCard(zip)).toThrow(/路径/);
  });
});

describe('卡片仓库', () => {
  it('保存后可读回，世界书可解析', async () => {
    const id = await saveCardPackage(mkPkg());
    const loaded = await loadCardPackage(id);
    expect(loaded).not.toBeNull();
    expect(loaded!.json.prompts.prompt).toBe('系统提示词');
    expect(worldbookOf(loaded!)[0].content).toBe('世界书内容');
    expect(loaded!.assets[0].mime).toBe('image/png');
    expect((await listCards()).length).toBe(1);
  });

  it('旧版本遗留的坏卡片（只有卡片行没有 card.json）会被自动修复', async () => {
    await db.cards.add({
      id: DEMO_CARD_ID, name: '坏卡', author: '内置示例', version: '1.0.0', description: '',
      tags: [], source: 'local', spec: CARD_SPEC, createdAt: 1, updatedAt: 1,
    });
    expect(await loadCardPackage(DEMO_CARD_ID)).toBeNull();
    const id = await ensureSeedCard();
    expect(id).toBe(DEMO_CARD_ID);
    const repaired = await loadCardPackage(id);
    expect(repaired).not.toBeNull();
    expect(repaired!.texts.find((t) => t.path === 'ui/index.html')?.text).toContain('generated-content-preview');
  });

  it('删除卡片会清掉文件与素材', async () => {
    const id = await saveCardPackage(mkPkg());
    await deleteCard(id);
    expect(await db.cardFiles.where('cardId').equals(id).count()).toBe(0);
    expect(await db.cards.count()).toBe(0);
  });
});

describe('卡片头像与封面引用', () => {
  const AVATAR = 'assets/avatar.png';
  const COVER = 'assets/cover.png';

  /** 一张带头像 + 封面的卡 */
  const withImages = () => {
    const pkg = mkPkg();
    pkg.json.cover = COVER;
    pkg.json.avatar = AVATAR;
    pkg.assets.push({ path: AVATAR, mime: 'image/png', bytes: new Uint8Array([137, 80, 78, 71, 1, 2, 3]) });
    return pkg;
  };

  /** 模拟「card.json 里的图片字段被清掉」（旧编辑器 / 别的装置写回来的卡） */
  const clearImageFields = async (id: string) => {
    const row = await db.cardFiles.get([id, 'card.json']);
    const json = JSON.parse(row!.text!) as Record<string, unknown>;
    delete json.cover;
    delete json.avatar;
    await db.cardFiles.put({ ...row!, text: JSON.stringify(json) });
  };

  it('保存时会记下头像：json.avatar、assets、record.avatarAssetId 都对得上', async () => {
    const id = await saveCardPackage(withImages());

    const record = await db.cards.get(id);
    expect(record!.avatarAssetId).toBe(id + ':' + AVATAR);
    expect(record!.coverAssetId).toBe(id + ':' + COVER);

    const loaded = await loadCardPackage(id);
    expect(loaded!.json.avatar).toBe(AVATAR);
    expect(loaded!.assets.find((a) => a.path === AVATAR)?.bytes.byteLength).toBe(7);
  });

  it('record 有 avatarAssetId 但 card.json 的字段被清掉 → load 用 record 回填', async () => {
    const id = await saveCardPackage(withImages());
    await clearImageFields(id);

    const loaded = await loadCardPackage(id);
    expect(loaded!.json.avatar).toBe(AVATAR);
    expect(loaded!.json.cover).toBe(COVER);
    // 回填只给界面解析用，不该把数据库里的 card.json 改掉
    const row = await db.cardFiles.get([id, 'card.json']);
    expect((JSON.parse(row!.text!) as Record<string, unknown>).avatar).toBeUndefined();
  });

  it('重存一份不含图片字节的包（导出后再导入）不会把头像引用弄丢', async () => {
    const pkg = withImages();
    const id = await saveCardPackage(pkg);

    const noAssets = unpackCard(packCard(pkg, { includeAssets: false }));
    expect(noAssets.assets).toHaveLength(0);
    noAssets.json.id = id;
    await saveCardPackage(noAssets);

    const record = await db.cards.get(id);
    expect(record!.avatarAssetId).toBe(id + ':' + AVATAR);
    expect(record!.coverAssetId).toBe(id + ':' + COVER);
  });

  it('文件索引缺失但卡片记录仍引用图片时，读取卡包恢复封面和头像', async () => {
    const id = await saveCardPackage(withImages());
    await db.cardFiles.delete([id, COVER]);
    await db.cardFiles.delete([id, AVATAR]);

    const loaded = await loadCardPackage(id);
    expect(loaded!.json.cover).toBe(COVER);
    expect(loaded!.json.avatar).toBe(AVATAR);
    expect(loaded!.assets.find((a) => a.path === COVER)?.bytes).toEqual(new Uint8Array([137, 80, 78, 71]));
    expect(loaded!.assets.find((a) => a.path === AVATAR)?.bytes.byteLength).toBe(7);
    expect(await db.cardFiles.get([id, COVER])).toBeUndefined();
  });

  it('内置演示卡：版本没变但内建档案被弄丢（旧版 blob 解不开）→ ensureSeedCard 自动补回来，不覆盖使用者改过的提示词', async () => {
    const { seedPackage } = await import('./seedPackage');
    const seed = seedPackage();
    await saveCardPackage(seed);
    // 使用者改过提示词
    const edited = await loadCardPackage(DEMO_CARD_ID);
    edited!.json.prompts.prompt = '我改过的提示词';
    await saveCardPackage(edited!);
    // 模拟旧版同步把互动页弄丢（卡片还引用着它，但本地文件不见了）
    await db.cardFiles.delete([DEMO_CARD_ID, 'ui/index.html']);

    const id = await ensureSeedCard();
    const healed = await loadCardPackage(id);
    expect(healed!.texts.some((t) => t.path === 'ui/index.html')).toBe(true);
    expect(healed!.texts.find((t) => t.path === 'ui/index.html')!.text.length).toBeGreaterThan(100);
    expect(healed!.json.prompts.prompt).toBe('我改过的提示词');
  });
});
