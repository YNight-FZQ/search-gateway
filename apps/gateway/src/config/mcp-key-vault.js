import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';

const IV_LENGTH = 12;
const TAG_LENGTH = 16;

export function createMcpKeyVault(adminKey) {
  const wrappingKey = scryptSync(adminKey, 'search-gateway/mcp-copy/v1', 32);
  const version = createHash('sha256').update(wrappingKey).digest('base64url').slice(0, 16);
  const available = (entry) => entry?.mcpExport?.version === version;

  function seal(entry, secret) {
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv('aes-256-gcm', wrappingKey, iv);
    cipher.setAAD(Buffer.from(entry.id));
    const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return { version, data: Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url') };
  }

  function open(entry) {
    if (!available(entry)) return undefined;
    try {
      const bytes = Buffer.from(entry.mcpExport.data, 'base64url');
      const iv = bytes.subarray(0, IV_LENGTH);
      const tag = bytes.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
      const decipher = createDecipheriv('aes-256-gcm', wrappingKey, iv);
      decipher.setAAD(Buffer.from(entry.id));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(bytes.subarray(IV_LENGTH + TAG_LENGTH)), decipher.final()]).toString('utf8');
    } catch { return undefined; }
  }

  return { available, seal, open };
}
