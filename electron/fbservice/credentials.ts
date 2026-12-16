import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import Logger from '../../src/utils/Logger';

export interface Crypt {
  available(): boolean;
  encrypt(s: string): Buffer;
  decrypt(b: Buffer): string;
}

export interface ControlCredentials {
  key: Buffer;
  token: string;
}

const FILE = 'control.bin';

function parse(json: string): ControlCredentials {
  const o = JSON.parse(json);
  const key = Buffer.from(String(o.key), 'base64');
  if (key.length !== 32 || typeof o.token !== 'string' || !o.token) throw new Error('invalid control credentials');
  return { key, token: o.token };
}

/**
 * Key (encrypts the service DB) + token (authenticates RPC) shared by Deplao and the FB Service.
 * Stored safeStorage-encrypted in `dir/control.bin`; plaintext (with a warning) when safeStorage is unavailable,
 * the same fallback as SecureSettingsService.secureSet. An existing but unreadable file throws: silently
 * generating a new key would orphan the service's encrypted data.
 */
export function loadOrCreateCredentials(dir: string, crypt: Crypt): ControlCredentials {
  const file = path.join(dir, FILE);
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file);
    if (raw.length && raw[0] === 0x7b /* '{' = plaintext fallback */) return parse(raw.toString('utf8'));
    if (!crypt.available()) throw new Error('FB Service credentials are encrypted but safeStorage is unavailable');
    return parse(crypt.decrypt(raw));
  }
  const creds: ControlCredentials = { key: randomBytes(32), token: randomBytes(32).toString('hex') };
  const json = JSON.stringify({ key: creds.key.toString('base64'), token: creds.token });
  fs.mkdirSync(dir, { recursive: true });
  let data: Buffer;
  if (crypt.available()) {
    data = crypt.encrypt(json);
  } else {
    Logger.warn('[FbService] safeStorage unavailable - storing control credentials as plaintext');
    data = Buffer.from(json, 'utf8');
  }
  fs.writeFileSync(file, data, { mode: 0o600 });
  return creds;
}
