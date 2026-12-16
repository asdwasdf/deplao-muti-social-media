import type { SqlStore } from '../db/ServiceDatabase';
import type { SecretBox } from '../core/SecretBox';
import type { ProxyConfig } from '../../models';
import type { AccountRepo } from './AccountRepo';

type NewProxy = Omit<ProxyConfig, 'id'>;
export type PublicProxy = Omit<ProxyConfig, 'password'> & { hasPassword: boolean };

interface Row { id: number; name: string; type: ProxyConfig['type']; host: string; port: number; username: string | null; password_sealed: string | null }

export class ProxyRepo {
  constructor(private db: SqlStore, private box: SecretBox, private accounts: AccountRepo) {}

  private toConfig(r: Row): ProxyConfig {
    return {
      id: r.id, name: r.name, type: r.type, host: r.host, port: r.port,
      username: r.username ?? '',
      password: r.password_sealed ? (this.box.open(r.password_sealed) ?? '') : '',
    };
  }

  /** Passwords decrypted: main-process use only. */
  list(): ProxyConfig[] {
    return this.db.query<Row>('SELECT * FROM proxies ORDER BY id').map(r => this.toConfig(r));
  }

  listPublic(): PublicProxy[] {
    return this.list().map(({ password, ...rest }) => ({ ...rest, hasPassword: !!password }));
  }

  get(id: number): ProxyConfig | null {
    const r = this.db.queryOne<Row>('SELECT * FROM proxies WHERE id = ?', [id]);
    return r ? this.toConfig(r) : null;
  }

  create(p: NewProxy): ProxyConfig {
    const now = Date.now();
    this.db.run(
      'INSERT INTO proxies (name, type, host, port, username, password_sealed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [p.name ?? '', p.type, p.host, p.port, p.username ?? '', p.password ? this.box.seal(p.password) : '', now, now],
    );
    const row = this.db.queryOne<{ id: number }>('SELECT last_insert_rowid() AS id')!;
    return this.get(row.id)!;
  }

  update(id: number, patch: Partial<NewProxy>): ProxyConfig | null {
    const cur = this.get(id);
    if (!cur) return null;
    const m = { ...cur, ...patch };
    this.db.run(
      'UPDATE proxies SET name = ?, type = ?, host = ?, port = ?, username = ?, password_sealed = ?, updated_at = ? WHERE id = ?',
      [m.name ?? '', m.type, m.host, m.port, m.username ?? '', m.password ? this.box.seal(m.password) : '', Date.now(), id],
    );
    return this.get(id);
  }

  remove(id: number): void {
    if (this.accounts.accountsOnProxy(id).length > 0) throw new Error('Proxy đang được nick seeding sử dụng');
    this.db.run('DELETE FROM proxies WHERE id = ?', [id]);
  }

  importMany(list: NewProxy[]): { imported: number; skipped: number } {
    const key = (p: NewProxy) => `${p.type}|${p.host}|${p.port}|${p.username ?? ''}`;
    const seen = new Set(this.list().map(key));
    let imported = 0;
    let skipped = 0;
    for (const p of list) {
      if (seen.has(key(p))) { skipped++; continue; }
      this.create(p);
      seen.add(key(p));
      imported++;
    }
    return { imported, skipped };
  }
}
