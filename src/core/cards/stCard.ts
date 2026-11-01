import { emptyCardJson, CARD_SPEC, type DshCardJson } from './spec';
import { MAX_ARCHIVE_BYTES, MAX_ENTRY_BYTES, packCard, unpackCard, type CardPackage, type PackageAsset } from './package';
import { coverImageToPng } from './coverImage';
import { crc32 } from './crc32';
export { crc32 } from './crc32';
import type { WbEntryInput } from '../assembler/types';

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const LEGACY_FALLBACK_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e7WQAAAABJRU5ErkJggg==';
export const MAX_PNG_CARD_BYTES = 48 * 1024 * 1024;
const MAX_PRIVATE_TEXT_BYTES = Math.ceil(MAX_ARCHIVE_BYTES / 3) * 4;
const MAX_STANDARD_TEXT_BYTES = 4 * 1024 * 1024;
const CARD_TEXT_KEYS = new Set(['chara', 'ccv3', 'dsh_card']);

interface Chunk { type: string; data: Uint8Array; start: number; end: number; }

function readChunks(bytes: Uint8Array): Chunk[] {
  if (!isPng(bytes)) throw new Error('PNG 图片损坏或不完整');
  const chunks: Chunk[] = [];
  let offset = 8;
  let ended = false;
  while (offset + 12 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
    const length = view.getUint32(0);
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const end = dataEnd + 4;
    if (end > bytes.length) throw new Error('PNG 图片损坏或不完整');
    const expectedCrc = new DataView(bytes.buffer, bytes.byteOffset + dataEnd, 4).getUint32(0);
    if (crc32(bytes.subarray(offset + 4, dataEnd)) !== expectedCrc) {
      // 旧版本内置的 1×1 透明底图 IDAT 校验值写错；只放行完全相同的旧底图。
      const legacy = base64ToBytes(LEGACY_FALLBACK_PNG_B64);
      const legacyEnd = legacy.length - 12;
      const isLegacy = type === 'IDAT' && offset === 33 && end === legacyEnd
        && legacy.subarray(0, legacyEnd).every((b, i) => bytes[i] === b);
      if (!isLegacy) throw new Error('PNG 图片损坏或不完整');
    }
    chunks.push({ type, data: bytes.subarray(dataStart, dataEnd), start: offset, end });
    offset = end;
    if (type === 'IEND') { ended = length === 0; break; }
  }
  if (!ended || chunks[0]?.type !== 'IHDR') throw new Error('PNG 图片损坏或不完整');
  return chunks;
}

export function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  return PNG_SIG.every((b, i) => bytes[i] === b);
}

export function readPngTextChunks(bytes: Uint8Array, keys?: ReadonlySet<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const chunk of readChunks(bytes)) {
    if (chunk.type !== 'tEXt') continue;
    const sep = chunk.data.indexOf(0);
    if (sep < 0) continue;
    const keyword = latin1(chunk.data.subarray(0, sep));
    if (keys && !keys.has(keyword)) continue;
    const limit = keyword === 'dsh_card' ? MAX_PRIVATE_TEXT_BYTES
      : keyword === 'chara' || keyword === 'ccv3' ? MAX_STANDARD_TEXT_BYTES : Infinity;
    if (chunk.data.length - sep - 1 > limit) throw new Error('PNG 卡片数据过大，超过大小上限');
    const text = latin1(chunk.data.subarray(sep + 1));
    out[keyword] = text;
  }
  return out;
}

function latin1(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return s;
}

/** 酒馆卡的正文已解析进卡包，不再把文本区块重复存进封面图片。 */
function stripPngTextChunks(bytes: Uint8Array): Uint8Array {
  const parts = [bytes.subarray(0, 8), ...readChunks(bytes)
    .filter((chunk) => !['tEXt', 'zTXt', 'iTXt'].includes(chunk.type))
    .map((chunk) => bytes.subarray(chunk.start, chunk.end))];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  if (total > MAX_ENTRY_BYTES) throw new Error('PNG 封面过大，卡片素材上限为 16 MB');
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

function buildChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcInput = out.subarray(4, 8 + data.length);
  view.setUint32(8 + data.length, crc32(crcInput));
  return out;
}

function textChunk(keyword: string, text: string): Uint8Array {
  const kw = latin1ToBytes(keyword);
  const value = latin1ToBytes(text);
  const data = new Uint8Array(kw.length + 1 + value.length);
  data.set(kw, 0);
  data[kw.length] = 0;
  data.set(value, kw.length + 1);
  return buildChunk('tEXt', data);
}

function latin1ToBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i += 1) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

export function writePngTextChunks(bytes: Uint8Array, kv: Record<string, string>, replaceKeys: string[]): Uint8Array {
  const chunks = readChunks(bytes);
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  const drop = new Set(replaceKeys);
  for (const chunk of chunks) {
    if (chunk.type === 'tEXt') {
      const sep = chunk.data.indexOf(0);
      const keyword = sep > 0 ? latin1(chunk.data.subarray(0, sep)) : '';
      if (drop.has(keyword)) continue;
    }
    if (chunk.type === 'IEND') {
      for (const [keyword, text] of Object.entries(kv)) parts.push(textChunk(keyword, text));
    }
    parts.push(bytes.subarray(chunk.start, chunk.end));
  }
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function encodeCardText(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

export function decodeCardText(b64: string): string {
  return new TextDecoder().decode(base64ToBytes(b64));
}

interface StEntry {
  keys?: string[];
  secondary_keys?: string[];
  content?: string;
  enabled?: boolean;
  constant?: boolean;
  selective?: boolean;
  insertion_order?: number;
  position?: string;
  extensions?: { depth?: number; recursive?: boolean };
}

interface StCard {
  spec?: string;
  spec_version?: string;
  name?: string;
  description?: string;
  personality?: string;
  scenario?: string;
  first_mes?: string;
  mes_example?: string;
  system_prompt?: string;
  post_history_instructions?: string;
  creator_notes?: string;
  tags?: string[];
  character_book?: { entries?: StEntry[] };
  data?: StCard;
}

export function importStPng(bytes: Uint8Array): CardPackage {
  if (bytes.byteLength > MAX_PNG_CARD_BYTES) throw new Error('PNG 卡片过大，文件上限为 48 MB');
  if (!isPng(bytes)) throw new Error('不是 PNG 文件');
  const chunks = readPngTextChunks(bytes, CARD_TEXT_KEYS);
  const payload = chunks.ccv3 ?? chunks.chara;
  if (!payload) throw new Error('这张图里没有找到角色卡数据（可能图片被压缩或转码过，请用原始文件）');
  let parsed: StCard;
  try {
    parsed = JSON.parse(decodeCardText(payload)) as StCard;
  } catch {
    throw new Error('角色卡数据解析失败');
  }
  const st: StCard = parsed.data ?? parsed;

  const json: DshCardJson = emptyCardJson(st.name ?? '未命名角色卡');
  json.author = '';
  json.version = '1.0.0';
  json.description = st.description ?? '';
  json.tags = st.tags ?? [];
  json.prompts.pre = '';
  json.prompts.prompt = st.system_prompt ?? '';
  json.prompts.post = st.post_history_instructions ?? '';
  json.persona.intro = st.personality ?? '';
  json.scenario = st.scenario ?? '';
  json.firstMessage = st.first_mes ?? '';
  json.mesExample = st.mes_example ?? '';
  json.cover = 'assets/cover.png';
  if (st.creator_notes) json.tags = [...json.tags, '酒馆导入'];

  const texts: CardPackage['texts'] = [];
  const entries = st.character_book?.entries ?? [];
  if (entries.length > 0) {
    const wbEntries: WbEntryInput[] = entries.map((e, i) => ({
      id: 'wb-' + i,
      keys: e.keys ?? [],
      secondaryKeys: e.secondary_keys ?? [],
      content: e.content ?? '',
      constant: Boolean(e.constant),
      selective: Boolean(e.selective),
      position: e.position === 'after_char' ? 'after-char' : 'before-char',
      order: typeof e.insertion_order === 'number' ? e.insertion_order : i,
      depth: e.extensions?.depth ?? 4,
      recursive: Boolean(e.extensions?.recursive),
      enabled: e.enabled === undefined ? true : Boolean(e.enabled),
    }));
    json.worldbook = 'worldbook.json';
    texts.push({ path: 'worldbook.json', text: JSON.stringify({ version: 1, entries: wbEntries }, null, 2) });
  }

  return { json, texts, assets: [{ path: 'assets/cover.png', mime: 'image/png', bytes: stripPngTextChunks(bytes) }] };
}

/** 沒有 PNG 封面時用的 1×1 透明 PNG（真正封面會存進私有 dsh_card 區塊，導回本應用可完整還原） */
const FALLBACK_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';
const DSH_PNG_KEY = 'dsh_card';

function fallbackPng(): Uint8Array {
  return base64ToBytes(FALLBACK_PNG_B64);
}

function pickCoverPng(pkg: CardPackage): Uint8Array | null {
  const cover = pkg.assets.find((a) => a.path === pkg.json.cover);
  if (cover?.mime === 'image/png' && isPng(cover.bytes)) return cover.bytes;
  const anyPng = pkg.assets.find((a) => a.mime === 'image/png' && isPng(a.bytes));
  return anyPng ? anyPng.bytes : null;
}

/** 卡片 → 酒館標準欄位（外部工具只讀這份） */
function stCardJsonOf(pkg: CardPackage): Record<string, unknown> {
  const entries = pkg.json.worldbook
    ? JSON.parse(pkg.texts.find((t) => t.path === pkg.json.worldbook)?.text ?? '{"entries":[]}').entries ?? []
    : [];
  return {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    name: pkg.json.name,
    description: pkg.json.description,
    personality: pkg.json.persona.intro,
    scenario: pkg.json.scenario,
    first_mes: pkg.json.firstMessage,
    mes_example: pkg.json.mesExample,
    system_prompt: pkg.json.prompts.prompt,
    post_history_instructions: pkg.json.prompts.post,
    creator_notes: '由本地应用导出',
    tags: pkg.json.tags,
    character_book: {
      entries: entries.map((e: WbEntryInput, i: number) => ({
        keys: e.keys,
        secondary_keys: e.secondaryKeys,
        content: e.content,
        enabled: e.enabled,
        constant: e.constant,
        selective: e.selective,
        insertion_order: e.order ?? i,
        position: e.position === 'after-char' ? 'after_char' : 'before_char',
        extensions: { depth: e.depth, recursive: e.recursive },
      })),
    },
  };
}

function encodeStandardCard(pkg: CardPackage): string {
  const bytes = new TextEncoder().encode(JSON.stringify(stCardJsonOf(pkg)));
  if (Math.ceil(bytes.length / 3) * 4 > MAX_STANDARD_TEXT_BYTES) {
    throw new Error('酒馆角色数据过大，无法导出可重新导入的 PNG；请使用 ZIP 导出');
  }
  return bytesToBase64(bytes);
}

/**
 * 匯出「本應用完整 PNG 卡」：
 * 同一張 PNG 寫兩份資料 —— ① chara：酒館標準格式；② dsh_card：整包 zip 的 base64（含互動頁、封面等所有檔案）。
 * 匯回本應用優先讀 dsh_card（完整還原），外部工具讀 chara。非 PNG 封面先轉成 PNG。
 */
export async function exportDshPng(
  pkg: CardPackage,
  opts: { convertImageToPng?: (asset: PackageAsset) => Promise<Uint8Array> } = {},
): Promise<Uint8Array> {
  let base = fallbackPng();
  if (pkg.json.cover) {
    const path = pkg.json.cover;
    const name = path.split(/[\\/]/).pop()?.toLowerCase();
    const cover = pkg.assets.find((asset) => asset.path === path)
      ?? pkg.assets.find((asset) => asset.path.split(/[\\/]/).pop()?.toLowerCase() === name);
    if (!cover) throw new Error('找不到卡片封面，请重新上传后导出');
    base = isPng(cover.bytes) ? cover.bytes : await (opts.convertImageToPng ?? coverImageToPng)(cover);
    if (!isPng(base)) throw new Error('封面转换失败，请重新上传');
  }
  const standard = encodeStandardCard(pkg);
  const zip = packCard(pkg, { includeAssets: true });
  return writePngTextChunks(base, {
    chara: standard,
    [DSH_PNG_KEY]: bytesToBase64(zip),
  }, ['chara', 'ccv3', DSH_PNG_KEY]);
}

/** 匯入 PNG：優先讀本應用私有區塊（完整還原），沒有才退回酒館卡解析 */
export function importAnyPng(bytes: Uint8Array): CardPackage {
  if (bytes.byteLength > MAX_PNG_CARD_BYTES) throw new Error('PNG 卡片过大，文件上限为 48 MB');
  if (!isPng(bytes)) throw new Error('不是 PNG 文件');
  const chunks = readPngTextChunks(bytes, CARD_TEXT_KEYS);
  const ours = chunks[DSH_PNG_KEY];
  if (Object.prototype.hasOwnProperty.call(chunks, DSH_PNG_KEY)) {
    try {
      return unpackCard(base64ToBytes(ours));
    } catch (err) {
      // 私有资料存在但不可读取时，不能悄悄只导入不完整的酒馆字段。
      throw new Error('完整卡片数据无法导入：' + (err instanceof Error ? err.message : String(err)));
    }
  }
  return importStPng(bytes);
}

export function exportStPng(pkg: CardPackage): Uint8Array {
  const coverBytes = pickCoverPng(pkg);
  if (!coverBytes) throw new Error('导出酒馆卡需要一张 PNG 封面（请在卡片里放一张封面图）');
  return writePngTextChunks(coverBytes, { chara: encodeStandardCard(pkg) }, ['chara', 'ccv3']);
}

export { CARD_SPEC };
