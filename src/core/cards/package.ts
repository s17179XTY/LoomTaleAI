import { strToU8, strFromU8, Inflate, zipSync } from 'fflate';
import { parseCardJson, serializeCardJson, type DshCardJson } from './spec';
import { sniffImageMime } from '../storage/imageHeader';
import { crc32 } from './crc32';

export interface PackageTextFile { path: string; text: string; }
export interface PackageAsset { path: string; mime: string; bytes: Uint8Array; }

export interface CardPackage {
  json: DshCardJson;
  texts: PackageTextFile[];
  assets: PackageAsset[];
}

export const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
export const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 256;
const ZIP_CHUNK = 1024;

class CardPackageValidationError extends Error {}

function assertSafePath(path: string): void {
  const parts = path.replace(/\/$/, '').split('/');
  if (!path || path.startsWith('/') || path.includes('\\') || /^[a-z]:/i.test(path)
    || path.includes('\0') || parts.some((part) => !part || part === '.' || part === '..')) {
    throw new CardPackageValidationError('卡片包含不安全的文件路径');
  }
}

/** 检查中央目录与本地文件头，防止伪造大小导致静默导入截断内容。 */
interface ZipEntry { size: number; crc: number; method: number; dataStart: number; compressed: number }

function readDirectory(bytes: Uint8Array): Map<string, ZipEntry> {
  const invalid = () => { throw new CardPackageValidationError('卡片包损坏：文件目录不符'); };
  if (bytes.length < 22) return invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 65557); at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50 && at + 22 + view.getUint16(at + 20, true) === bytes.length) { end = at; break; }
  }
  if (end < 0) return invalid();
  const count = view.getUint16(end + 10, true);
  const directorySize = view.getUint32(end + 12, true);
  const directoryStart = view.getUint32(end + 16, true);
  if (view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0
    || view.getUint16(end + 8, true) !== count || count === 0xffff
    || directoryStart + directorySize > end) return invalid();
  if (count > MAX_FILES) throw new CardPackageValidationError('卡片文件数量超出上限');
  const expected = new Map<string, ZipEntry>();
  let offset = directoryStart;
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50) return invalid();
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const crc = view.getUint32(offset + 16, true);
    const compressed = view.getUint32(offset + 20, true);
    const size = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const local = view.getUint32(offset + 42, true);
    const next = offset + 46 + nameLength + extraLength + commentLength;
    if (next > directoryStart + directorySize || local + 30 > directoryStart
      || view.getUint32(local, true) !== 0x04034b50 || (flags & 1) !== 0
      || ![0, 8].includes(method) || compressed === 0xffffffff || size === 0xffffffff) return invalid();
    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLength);
    const name = strFromU8(nameBytes, (flags & 2048) === 0);
    const localNameLength = view.getUint16(local + 26, true);
    const localExtraLength = view.getUint16(local + 28, true);
    const localName = bytes.subarray(local + 30, local + 30 + localNameLength);
    if (expected.has(name) || localNameLength !== nameLength || localName.some((v, j) => v !== nameBytes[j])
      || view.getUint16(local + 6, true) !== flags || view.getUint16(local + 8, true) !== method
      || local + 30 + localNameLength + localExtraLength + compressed > directoryStart) return invalid();
    if ((flags & 8) === 0 && (view.getUint32(local + 14, true) !== crc
      || view.getUint32(local + 18, true) !== compressed || view.getUint32(local + 22, true) !== size)) return invalid();
    if (size > MAX_ENTRY_BYTES) throw new CardPackageValidationError('卡片内单个文件过大，超过 16 MB 上限');
    total += size;
    if (total > MAX_TOTAL_BYTES) throw new CardPackageValidationError('卡片解压后过大，超过大小上限');
    expected.set(name, { size, crc, method, compressed, dataStart: local + 30 + localNameLength + localExtraLength });
    offset = next;
  }
  if (offset !== directoryStart + directorySize) return invalid();
  return expected;
}

/** 小块流式解压，既限制声明大小，也限制真正解出的字节。 */
function unpackBounded(bytes: Uint8Array): Record<string, Uint8Array> {
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) throw new CardPackageValidationError('卡片包过大，压缩包上限为 16 MB');
  const expected = readDirectory(bytes);
  const entries: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
  let total = 0;
  for (const [path, file] of expected) {
    assertSafePath(path);
    const chunks: Uint8Array[] = [];
    let size = 0;
    const accept = (chunk: Uint8Array) => {
      size += chunk.length;
      total += chunk.length;
      if (size > MAX_ENTRY_BYTES || total > MAX_TOTAL_BYTES || size > file.size) {
        throw new CardPackageValidationError('卡片解压后过大或大小不符');
      }
      chunks.push(chunk);
    };
    const source = bytes.subarray(file.dataStart, file.dataStart + file.compressed);
    if (file.method === 0) {
      for (let offset = 0; offset < source.length; offset += ZIP_CHUNK) accept(source.subarray(offset, offset + ZIP_CHUNK));
    } else {
      const inflater = new Inflate((chunk) => accept(chunk));
      if (source.length === 0) inflater.push(source, true);
      for (let offset = 0; offset < source.length; offset += ZIP_CHUNK) {
        const end = Math.min(offset + ZIP_CHUNK, source.length);
        inflater.push(source.subarray(offset, end), end === source.length);
      }
    }
    const out = new Uint8Array(size);
    let offset = 0;
    for (const part of chunks) { out.set(part, offset); offset += part.length; }
    if (file.size !== size || file.crc !== crc32(out)) {
      throw new CardPackageValidationError('卡片文件内容不符，文件可能已损坏');
    }
    entries[path] = out;
  }
  return entries;
}

export function guessMime(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return 'application/octet-stream';
}

/**
 * 打成 zip。
 * `includeAssets: false` 时不写入 assets/*（导出卡片默认不含图片：避免夹带文件，
 * 也避免把整个卡片包撑大）；全量备份走的是另一条路（backup.ts，一定会带图）。
 */
export function packCard(pkg: CardPackage, opts: { includeAssets?: boolean } = {}): Uint8Array {
  const includeAssets = opts.includeAssets !== false;
  const files: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
  let total = 0;
  let count = 0;
  const add = (path: string, data: Uint8Array) => {
    assertSafePath(path);
    if (Object.prototype.hasOwnProperty.call(files, path)) throw new CardPackageValidationError('卡片包含重复的文件路径');
    count += 1;
    total += data.length;
    if (count > MAX_FILES || data.length > MAX_ENTRY_BYTES || total > MAX_TOTAL_BYTES) {
      throw new CardPackageValidationError('卡片内容过大或文件数量超出上限，无法导出');
    }
    files[path] = data;
  };
  add('card.json', strToU8(serializeCardJson(pkg.json)));
  for (const f of pkg.texts) add(f.path, strToU8(f.text));
  if (includeAssets) for (const a of pkg.assets) add(a.path, a.bytes);
  const result = zipSync(files, { level: 6 });
  if (result.length > MAX_ARCHIVE_BYTES) throw new CardPackageValidationError('卡片压缩后过大，无法导出');
  return result;
}

export function unpackCard(bytes: Uint8Array): CardPackage {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unpackBounded(bytes);
  } catch (err) {
    if (err instanceof CardPackageValidationError) throw err;
    throw new Error('卡片包损坏：不是有效的 zip 文件');
  }
  const cardEntry = entries['card.json'];
  if (!cardEntry) throw new Error('卡片包缺少 card.json');
  const json = parseCardJson(strFromU8(cardEntry));

  const texts: PackageTextFile[] = [];
  const assets: PackageAsset[] = [];
  for (const [path, data] of Object.entries(entries)) {
    if (path === 'card.json' || path.endsWith('/')) continue;
    const guessed = guessMime(path);
    const mime = guessed.startsWith('image/') ? (sniffImageMime(data) ?? guessed) : guessed;
    if (mime === 'application/octet-stream') texts.push({ path, text: strFromU8(data) });
    else assets.push({ path, mime, bytes: data });
  }
  return { json, texts, assets };
}

export function findText(pkg: CardPackage, path: string | undefined): string | undefined {
  if (!path) return undefined;
  return pkg.texts.find((f) => f.path === path)?.text;
}
