/** Classic 卡包允许单个素材 16 MiB，另留固定空间给版本头、IV 和 AES-GCM 验证标签。 */
export const MAX_SYNC_BLOB_PLAIN_BYTES = 16 * 1024 * 1024;
export const MAX_SYNC_BLOB_BYTES = MAX_SYNC_BLOB_PLAIN_BYTES + 64;

/** 计量实际 base64 密文，而非明文大小。 */
export const MAX_SYNC_ROW_BYTES = 256 * 1024;
