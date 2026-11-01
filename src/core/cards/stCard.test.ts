import { describe, it, expect, vi } from 'vitest';
import { crc32, decodeCardText, encodeCardText, exportDshPng, exportStPng, importAnyPng, importStPng, readPngTextChunks, writePngTextChunks } from './stCard';
import { packCard, type CardPackage } from './package';
import { strToU8, zipSync } from 'fflate';

function buildBlankPng(): Uint8Array {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrData = new Uint8Array(13);
  const view = new DataView(ihdrData.buffer);
  view.setUint32(0, 2);
  view.setUint32(4, 2);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  const makeChunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = makeChunk('IHDR', ihdrData);
  const iend = makeChunk('IEND', new Uint8Array(0));
  const out = new Uint8Array(sig.length + ihdr.length + iend.length);
  out.set(sig, 0);
  out.set(ihdr, sig.length);
  out.set(iend, sig.length + ihdr.length);
  return out;
}

const ST_CARD = {
  spec: 'chara_card_v2',
  spec_version: '2.0',
  name: '测试角色',
  description: '角色设定正文',
  personality: '外冷内热',
  scenario: '雨夜的便利店',
  first_mes: '她抬头看了你一眼。',
  mes_example: '<START>你好',
  system_prompt: '你是测试角色',
  post_history_instructions: '保持人设',
  tags: ['测试'],
  character_book: {
    entries: [
      { keys: ['便利店'], content: '二十四小时营业', insertion_order: 3, position: 'before_char', extensions: { depth: 2 } },
    ],
  },
};

describe('酒馆 PNG 卡', () => {
  it('base64 往返支持中文', () => {
    expect(decodeCardText(encodeCardText('中文测试'))).toBe('中文测试');
  });

  it('tEXt 块写入与读取', () => {
    const png = writePngTextChunks(buildBlankPng(), { chara: 'abc' }, ['chara']);
    expect(readPngTextChunks(png).chara).toBe('abc');
    const rewritten = writePngTextChunks(png, { chara: 'xyz' }, ['chara']);
    const all = readPngTextChunks(rewritten);
    expect(all.chara).toBe('xyz');
    expect(Object.keys(all)).toHaveLength(1);
  });

  it('导入酒馆卡把字段映射到自有结构', () => {
    const png = writePngTextChunks(buildBlankPng(), { chara: encodeCardText(JSON.stringify(ST_CARD)) }, ['chara']);
    const pkg = importStPng(png);
    expect(pkg.json.name).toBe('测试角色');
    expect(pkg.json.prompts.prompt).toBe('你是测试角色');
    expect(pkg.json.prompts.post).toBe('保持人设');
    expect(pkg.json.persona.intro).toBe('外冷内热');
    expect(pkg.json.firstMessage).toBe('她抬头看了你一眼。');
    const wb = JSON.parse(pkg.texts[0].text).entries;
    expect(wb[0].keys).toEqual(['便利店']);
    expect(wb[0].depth).toBe(2);
    expect(pkg.assets[0].mime).toBe('image/png');
    expect(pkg.json.cover).toBe('assets/cover.png');
    expect(readPngTextChunks(pkg.assets[0].bytes).chara).toBeUndefined();
  });

  it('导出后再导入字段保留', () => {
    const png = writePngTextChunks(buildBlankPng(), { chara: encodeCardText(JSON.stringify(ST_CARD)) }, ['chara']);
    const pkg: CardPackage = importStPng(png);
    const out = exportStPng(pkg);
    const back = importStPng(out);
    expect(back.json.name).toBe('测试角色');
    expect(back.json.scenario).toBe('雨夜的便利店');
  });

  it('本应用完整 PNG：同一张图既有酒馆 chara、又有私有 dsh_card（互动页也能还原）', async () => {
    const pkg: CardPackage = {
      json: {
        ...importStPng(writePngTextChunks(buildBlankPng(), { chara: encodeCardText(JSON.stringify(ST_CARD)) }, ['chara'])).json,
        id: 'card-png',
      },
      texts: [
        { path: 'ui/index.html', text: '<html>互动页</html>' },
        { path: 'worldbook.json', text: JSON.stringify({ version: 1, entries: [{ id: 'w1', keys: ['k'], content: '条目' }] }) },
      ],
      assets: [
        // 没有指定封面时可用透明底图，但包内其他素材仍需保留。
        { path: 'assets/cover.svg', mime: 'image/svg+xml', bytes: new TextEncoder().encode('<svg/>') },
      ],
    };
    delete pkg.json.cover;

    const png = await exportDshPng(pkg);
    const chunks = readPngTextChunks(png);
    expect(chunks.chara).toBeTruthy();   // 外部工具看得到
    expect(chunks.dsh_card).toBeTruthy(); // 本應用完整資料

    const back = importAnyPng(png);
    expect(back.json.name).toBe('测试角色');
    expect(back.texts.find((x) => x.path === 'ui/index.html')?.text).toContain('互动页');
    expect(back.assets.some((a) => a.path === 'assets/cover.svg')).toBe(true);
  });

  it('JPEG 封面导出时使用封面转出的 PNG，而不是包内其他 PNG 或透明图', async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]);
    const otherPng = buildBlankPng();
    const coverPng = buildBlankPng();
    // 宽度可辨认，确保结果来自转换的封面。
    new DataView(coverPng.buffer).setUint32(16, 19);
    new DataView(coverPng.buffer).setUint32(29, crc32(coverPng.subarray(12, 29)));
    const json = importStPng(writePngTextChunks(buildBlankPng(), { chara: encodeCardText(JSON.stringify(ST_CARD)) }, ['chara'])).json;
    json.cover = 'assets/cover.jpg';
    const pkg: CardPackage = {
      json,
      texts: [],
      assets: [
        { path: 'assets/avatar.png', mime: 'image/png', bytes: otherPng },
        { path: 'assets/cover.jpg', mime: 'image/jpeg', bytes: jpeg },
      ],
    };
    const convertImageToPng = vi.fn(async (_asset: CardPackage['assets'][number]) => coverPng);
    const result = await exportDshPng(pkg, { convertImageToPng });
    expect(convertImageToPng).toHaveBeenCalledOnce();
    expect(convertImageToPng.mock.calls[0][0]).toEqual(pkg.assets[1]);
    expect(new DataView(result.buffer, result.byteOffset).getUint32(16)).toBe(19);
    expect(importAnyPng(result).assets.find((a) => a.path === 'assets/cover.jpg')?.bytes).toEqual(jpeg);
  });

  it('指定的封面无法解码时提示失败，不导出空白图片', async () => {
    const json = importStPng(writePngTextChunks(buildBlankPng(), { chara: encodeCardText(JSON.stringify(ST_CARD)) }, ['chara'])).json;
    json.cover = 'assets/cover.jpg';
    const pkg: CardPackage = { json, texts: [], assets: [{ path: json.cover, mime: 'image/jpeg', bytes: new Uint8Array([1]) }] };
    const convertImageToPng = async () => { throw new Error('封面解码失败'); };
    await expect(exportDshPng(pkg, { convertImageToPng })).rejects.toThrow('封面解码失败');
  });

  it('素材超过导入上限时拒绝导出无法重新导入的 PNG', async () => {
    const json = importStPng(writePngTextChunks(buildBlankPng(), { chara: encodeCardText(JSON.stringify(ST_CARD)) }, ['chara'])).json;
    delete json.cover;
    const pkg: CardPackage = { json, texts: [], assets: [{ path: 'assets/large.png', mime: 'image/png', bytes: new Uint8Array(16 * 1024 * 1024 + 1) }] };
    await expect(exportDshPng(pkg)).rejects.toThrow(/过大|上限/);
  });

  it('完整 PNG 的私有数据被截断时拒绝导入，不能静默丢掉互动页', async () => {
    const json = importStPng(writePngTextChunks(buildBlankPng(), { chara: encodeCardText(JSON.stringify(ST_CARD)) }, ['chara'])).json;
    delete json.cover;
    const png = await exportDshPng({ json, texts: [{ path: 'ui/index.html', text: '<h1>互动页</h1>' }], assets: [] });
    const marker = new TextEncoder().encode('dsh_card');
    let at = -1;
    for (let i = 0; i <= png.length - marker.length; i += 1) {
      if (marker.every((b, n) => png[i + n] === b)) { at = i; break; }
    }
    expect(at).toBeGreaterThan(0);
    expect(() => importAnyPng(png.slice(0, at + 20))).toThrow(/损坏|不完整/);
  });

  it('兼容旧版导出的透明底图 PNG，仍可恢复完整互动页', () => {
    const legacyBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e7WQAAAABJRU5ErkJggg==';
    const legacy = Uint8Array.from(atob(legacyBase64), (c) => c.charCodeAt(0));
    const json = importStPng(writePngTextChunks(buildBlankPng(), { chara: encodeCardText(JSON.stringify(ST_CARD)) }, ['chara'])).json;
    delete json.cover;
    const zip = packCard({ json, texts: [{ path: 'ui/index.html', text: '旧版互动页' }], assets: [] });
    const payload = btoa(Array.from(zip, (b) => String.fromCharCode(b)).join(''));
    const png = writePngTextChunks(legacy, { chara: encodeCardText(JSON.stringify(ST_CARD)), dsh_card: payload }, ['chara', 'dsh_card']);
    expect(importAnyPng(png).texts[0].text).toBe('旧版互动页');
  });

  it('私有数据字段为空时不能退回成不完整酒馆卡', () => {
    const png = writePngTextChunks(buildBlankPng(), { chara: encodeCardText(JSON.stringify(ST_CARD)), dsh_card: '' }, ['chara', 'dsh_card']);
    expect(() => importAnyPng(png)).toThrow(/完整卡片数据|损坏/);
  });

  it('酒馆数据超过导入上限时拒绝导出无法回导的 PNG', async () => {
    const json = importStPng(writePngTextChunks(buildBlankPng(), { chara: encodeCardText(JSON.stringify(ST_CARD)) }, ['chara'])).json;
    delete json.cover;
    json.worldbook = 'worldbook.json';
    const text = JSON.stringify({ entries: [{ content: 'x'.repeat(3_200_000), keys: [] }] });
    await expect(exportDshPng({ json, texts: [{ path: 'worldbook.json', text }], assets: [] })).rejects.toThrow(/过大|ZIP/);
  });

  it('PNG 私有卡包解压超限时不能静默退回酒馆数据', () => {
    const zip = zipSync({ 'card.json': strToU8('{}'), 'huge.txt': new Uint8Array(16 * 1024 * 1024 + 1) });
    const b64 = btoa(Array.from(zip, (b) => String.fromCharCode(b)).join(''));
    const png = writePngTextChunks(buildBlankPng(), { chara: encodeCardText(JSON.stringify(ST_CARD)), dsh_card: b64 }, ['chara', 'dsh_card']);
    expect(() => importAnyPng(png)).toThrow(/过大|上限|超出/);
  });

  it('没有角色数据的 PNG 给出明确错误', () => {
    expect(() => importStPng(buildBlankPng())).toThrow(/角色卡数据/);
  });

  it('过大的 PNG 卡在解析前被拒绝', () => {
    const png = new Uint8Array(48 * 1024 * 1024 + 1);
    png.set([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(() => importAnyPng(png)).toThrow(/过大|上限/);
  });

  it('PNG 私有数据超过压缩包上限时在 base64 解码前拒绝', () => {
    const png = writePngTextChunks(buildBlankPng(), { dsh_card: 'A'.repeat(24 * 1024 * 1024) }, ['dsh_card']);
    const decode = vi.spyOn(globalThis, 'atob');
    try {
      expect(() => importAnyPng(png)).toThrow(/过大|上限/);
      expect(decode).not.toHaveBeenCalled();
    } finally {
      decode.mockRestore();
    }
  });
});
