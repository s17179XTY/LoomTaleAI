import { db } from './db';
import type { ProviderRecord } from './types';

export const BACKUP_VERSION = 1;

interface BackupFile {
  app: 'dsh-roleplay';
  version: number;
  exportedAt: number;
  /** false 表示服务商凭据刻意排除，旧版备份没有此字段。 */
  secretsIncluded?: boolean;
  tables: Record<string, unknown[]>;
  assets: { id: string; mime: string; size: number; data: string }[];
}

function abToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function base64ToAb(text: string): ArrayBuffer {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export async function exportAll(): Promise<Uint8Array> {
  const tables: Record<string, unknown[]> = {
    cards: await db.cards.toArray(),
    cardFiles: await db.cardFiles.toArray(),
    chats: await db.chats.toArray(),
    messages: await db.messages.toArray(),
    memories: await db.memories.toArray(),
    worldbooks: await db.worldbooks.toArray(),
    worldbookEntries: await db.worldbookEntries.toArray(),
    regexScripts: await db.regexScripts.toArray(),
    providers: (await db.providers.toArray()).map((p) => ({ ...p, apiKey: '', extraHeaders: {} })),
    modelPresets: await db.modelPresets.toArray(),
    configs: await db.configs.toArray(),
    cardUiState: await db.cardUiState.toArray(),
    settings: await db.settings.toArray(),
    mods: await db.mods.toArray(),
  };
  const assetRows = await db.assets.toArray();
  const file: BackupFile = {
    app: 'dsh-roleplay',
    version: BACKUP_VERSION,
    exportedAt: Date.now(),
    secretsIncluded: false,
    tables,
    assets: assetRows.map((a) => ({ id: a.id, mime: a.mime, size: a.size, data: abToBase64(a.bytes) })),
  };
  return new TextEncoder().encode(JSON.stringify(file));
}

export async function importAll(bytes: Uint8Array): Promise<void> {
  let parsed: BackupFile;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes)) as BackupFile;
  } catch {
    throw new Error('备份文件不是合法 JSON');
  }
  if (parsed.app !== 'dsh-roleplay') throw new Error('这不是本应用的备份文件');
  if (typeof parsed.version !== 'number' || parsed.version > BACKUP_VERSION) {
    throw new Error('备份版本不受支持（文件版本 ' + String(parsed.version) + '）');
  }

  await db.transaction(
    'rw',
    [db.cards, db.cardFiles, db.chats, db.messages, db.memories, db.worldbooks,
      db.worldbookEntries, db.regexScripts, db.providers, db.modelPresets, db.configs,
      db.cardUiState, db.settings, db.assets, db.mods],
    async () => {
      const localProviders = await db.providers.toArray();
      const localsById = new Map(localProviders.map((p) => [p.id, p]));
      const incomingProviders = (parsed.tables.providers ?? []) as ProviderRecord[];
      if (localProviders.some((local) => {
        const hasSecrets = Boolean(local.apiKey) || Object.keys(local.extraHeaders ?? {}).length > 0;
        const incoming = incomingProviders.find((p) => p.id === local.id);
        return hasSecrets && (!incoming || incoming.baseUrl !== local.baseUrl || incoming.protocol !== local.protocol);
      })) {
        throw new Error('本机有服务商密钥无法对应这份备份。为避免丢失，请先另行保存密钥并调整服务商后再导入。');
      }
      const providers = incomingProviders.map((row) => {
        const local = localsById.get(row.id);
        const sameEndpoint = local?.baseUrl === row.baseUrl && local?.protocol === row.protocol;
        const legacyKey = parsed.secretsIncluded === false ? '' : row.apiKey;
        const legacyHeaders = parsed.secretsIncluded === false ? {} : row.extraHeaders;
        return {
          ...row,
          apiKey: sameEndpoint && local.apiKey ? local.apiKey : (legacyKey ?? ''),
          extraHeaders: sameEndpoint && Object.keys(local.extraHeaders ?? {}).length > 0
            ? local.extraHeaders : (legacyHeaders ?? {}),
        };
      });
      await Promise.all([
        db.cards.clear(), db.cardFiles.clear(), db.chats.clear(), db.messages.clear(),
        db.memories.clear(), db.worldbooks.clear(), db.worldbookEntries.clear(),
        db.regexScripts.clear(), db.providers.clear(), db.modelPresets.clear(),
        db.configs.clear(), db.cardUiState.clear(), db.settings.clear(), db.assets.clear(),
        db.mods.clear(),
      ]);
      const t = parsed.tables;
      await db.cards.bulkPut((t.cards ?? []) as never[]);
      await db.cardFiles.bulkPut((t.cardFiles ?? []) as never[]);
      await db.chats.bulkPut((t.chats ?? []) as never[]);
      await db.messages.bulkPut((t.messages ?? []) as never[]);
      await db.memories.bulkPut((t.memories ?? []) as never[]);
      await db.worldbooks.bulkPut((t.worldbooks ?? []) as never[]);
      await db.worldbookEntries.bulkPut((t.worldbookEntries ?? []) as never[]);
      await db.regexScripts.bulkPut((t.regexScripts ?? []) as never[]);
      await db.providers.bulkPut(providers);
      await db.modelPresets.bulkPut((t.modelPresets ?? []) as never[]);
      await db.configs.bulkPut((t.configs ?? []) as never[]);
      await db.cardUiState.bulkPut((t.cardUiState ?? []) as never[]);
      await db.settings.bulkPut((t.settings ?? []) as never[]);
      await db.mods.bulkPut((t.mods ?? []) as never[]);
      await db.assets.bulkPut(
        (parsed.assets ?? []).map((a) => ({ id: a.id, mime: a.mime, size: a.size, bytes: base64ToAb(a.data) })),
      );
    },
  );
}
