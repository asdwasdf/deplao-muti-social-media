import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

export interface SecretBox {
  seal(plain: string): string;
  /** Returns null on any tamper or format error. */
  open(sealed: string): string | null;
}

const VERSION = 'v1';

/** AES-256-GCM box. Format: v1:<iv b64>:<tag b64>:<ciphertext b64>. */
export function createSecretBox(key: Buffer): SecretBox {
  if (key.length !== 32) throw new Error('SecretBox key must be 32 bytes');
  return {
    seal(plain: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      return [VERSION, iv.toString('base64'), cipher.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
    },
    open(sealed: string): string | null {
      try {
        const parts = String(sealed).split(':');
        if (parts.length !== 4 || parts[0] !== VERSION) return null;
        const iv = Buffer.from(parts[1], 'base64');
        const tag = Buffer.from(parts[2], 'base64');
        if (iv.length !== 12 || tag.length !== 16) return null;
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64')), decipher.final()]).toString('utf8');
      } catch {
        return null;
      }
    },
  };
}
