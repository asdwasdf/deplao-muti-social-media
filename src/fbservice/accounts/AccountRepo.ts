import { randomUUID } from 'crypto';
import type { SqlStore } from '../db/ServiceDatabase';
import type { SecretBox } from '../core/SecretBox';
import type { AccountSessionState } from '../../models/autoComment';

export type AccountHealth = AccountSessionState;

export interface SeedingAccount {
  id: string;
  facebookId: string;
  name: string;
  avatarUrl: string;
  proxyId: number | null;
  health: AccountHealth;
  healthReason?: string;
  checkedAt?: number;
  createdAt: number;
}

interface Row {
  id: string; facebook_id: string; name: string | null; avatar_url: string | null; proxy_id: number | null;
  health: AccountHealth; health_reason: string | null; checked_at: number | null; created_at: number;
}

const COLS = 'id, facebook_id, name, avatar_url, proxy_id, health, health_reason, checked_at, created_at';

function toAccount(r: Row): SeedingAccount {
  return {
    id: r.id,
    facebookId: r.facebook_id,
    name: r.name ?? '',
    avatarUrl: r.avatar_url ?? '',
    proxyId: r.proxy_id ?? null,
    health: r.health,
    ...(r.health_reason ? { healthReason: r.health_reason } : {}),
    ...(r.checked_at != null ? { checkedAt: r.checked_at } : {}),
    createdAt: r.created_at,
  };
}

export class AccountRepo {
  constructor(private db: SqlStore, private box: SecretBox) {}

  list(): SeedingAccount[] {
    return this.db.query<Row>(`SELECT ${COLS} FROM seeding_accounts ORDER BY created_at, id`).map(toAccount);
  }

  get(id: string): SeedingAccount | null {
    const r = this.db.queryOne<Row>(`SELECT ${COLS} FROM seeding_accounts WHERE id = ?`, [id]);
    return r ? toAccount(r) : null;
  }

  getByFacebookId(facebookId: string): SeedingAccount | null {
    const r = this.db.queryOne<Row>(`SELECT ${COLS} FROM seeding_accounts WHERE facebook_id = ?`, [facebookId]);
    return r ? toAccount(r) : null;
  }

  saveLogin(i: { facebookId: string; name: string; avatarUrl: string; cookie: string; proxyId: number | null }): SeedingAccount {
    const sealed = i.cookie ? this.box.seal(i.cookie) : '';
    const existing = this.getByFacebookId(i.facebookId);
    if (existing) {
      this.db.run(
        `UPDATE seeding_accounts SET name = ?, avatar_url = ?, cookie_sealed = ?, proxy_id = ?, health = 'unknown', health_reason = NULL, checked_at = NULL WHERE id = ?`,
        [i.name, i.avatarUrl, sealed, i.proxyId, existing.id],
      );
      return this.get(existing.id)!;
    }
    const id = randomUUID();
    this.db.run(
      `INSERT INTO seeding_accounts (id, facebook_id, name, avatar_url, proxy_id, cookie_sealed, health, created_at) VALUES (?, ?, ?, ?, ?, ?, 'unknown', ?)`,
      [id, i.facebookId, i.name, i.avatarUrl, i.proxyId, sealed, Date.now()],
    );
    return this.get(id)!;
  }

  setProxy(id: string, proxyId: number | null): void {
    this.db.run('UPDATE seeding_accounts SET proxy_id = ? WHERE id = ?', [proxyId, id]);
  }

  getCookie(id: string): string | null {
    const r = this.db.queryOne<{ cookie_sealed: string | null }>('SELECT cookie_sealed FROM seeding_accounts WHERE id = ?', [id]);
    if (!r?.cookie_sealed) return null;
    return this.box.open(r.cookie_sealed);
  }

  setHealth(id: string, health: AccountHealth, reason?: string, checkedAt: number = Date.now()): void {
    this.db.run('UPDATE seeding_accounts SET health = ?, health_reason = ?, checked_at = ? WHERE id = ?', [health, reason ?? null, checkedAt, id]);
  }

  remove(id: string): void {
    this.db.run('DELETE FROM seeding_accounts WHERE id = ?', [id]);
  }

  /** Facebook ids of the accounts using this proxy. */
  accountsOnProxy(proxyId: number): string[] {
    return this.db.query<{ facebook_id: string }>('SELECT facebook_id FROM seeding_accounts WHERE proxy_id = ?', [proxyId]).map(r => r.facebook_id);
  }
}
