import ConnectionManager from '../../../utils/connection/ConnectionManager';
import DatabaseService from '../../database/DatabaseService';
import Logger from '../../../utils/Logger';
import { collectAudience, roleFromGroupInfo, AudienceProfile } from '../../../shared/crm/spread/audience';
import { normalizeChannel } from '../../../configs/channels/channelConfig';

const CHUNK = 50;
const RETRY_WAIT_MS = 10_000;

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const pause = () => sleep(1000 + Math.random() * 1000);

interface MemberRow { member_id: string; display_name: string; avatar: string; role: number; global_id: string }

export class AudienceListService {
  /** Runs fn; on error waits ~10 s and retries once. Returns null if it fails twice. */
  private static async withRetry<T>(label: string, fn: () => Promise<T>): Promise<T | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return await fn(); }
      catch (err: any) {
        Logger.warn(`[AudienceList] ${label} failed (attempt ${attempt + 1}): ${err?.message || err}`);
        if (attempt === 0) await sleep(RETRY_WAIT_MS);
      }
    }
    return null;
  }

  static async buildFromGroups(
    p: { sourceZaloId: string; groupIds: string[]; name: string; excludeAdmins: boolean; listId?: number },
    onProgress?: (done: number, total: number) => void,
  ): Promise<{ listId: number; added: number; total: number; skipped: number }> {
    const db = DatabaseService.getInstance();
    const api: any = ConnectionManager.getConnection(p.sourceZaloId)?.api;
    if (!api) throw new Error(`Zalo account ${p.sourceZaloId} is not connected`);

    // 0. The user's own Zalo accounts (source included). Uids are per viewer, so only their encryptGlobalID token tells that
    //    a member is one of them: without this, sender accounts sitting in the groups would message each other. The token is
    //    the same whichever account encrypts, so each account encrypts its OWN uid on its own connection (its zalo_id is its
    //    uid in its own view only); an account that is not connected falls back to the source connection. Done first: the
    //    source's own token is required, so a failure stops the build before the long scan.
    const ownIds = [...new Set(db.getAccounts()
      .filter(a => a.zalo_id && normalizeChannel(a.channel) === 'zalo')
      .map(a => String(a.zalo_id))
      .concat(p.sourceZaloId))];
    const excludeGlobalIds = new Set<string>();
    const viaSource: string[] = [p.sourceZaloId];
    for (const id of ownIds) {
      if (id === p.sourceZaloId) continue;
      const ownApi: any = ConnectionManager.getConnection(id)?.api;
      if (!ownApi) { viaSource.push(id); continue; }
      const res: any = await this.withRetry(`encryptGlobalID(self ${id})`, () => ownApi.encryptGlobalID([id]));
      const tok = res?.data?.[id];
      if (tok && typeof tok === 'string') excludeGlobalIds.add(tok);
      else viaSource.push(id);
    }
    for (let i = 0; i < viaSource.length; i += CHUNK) {
      const slice = viaSource.slice(i, i + CHUNK);
      const res: any = await this.withRetry(`encryptGlobalID(own)[${i}]`, () => api.encryptGlobalID(slice));
      if (!res) throw new Error('Could not identify your own Zalo accounts (encryptGlobalID failed), try again later');
      for (const tok of Object.values(res.data || {})) if (tok && typeof tok === 'string') excludeGlobalIds.add(tok);
    }

    // 1. Member ids + role + known tokens per group.
    const groupMembers = new Map<string, MemberRow[]>();
    for (const gid of p.groupIds) {
      let rows = db.query<MemberRow>(
        `SELECT member_id, display_name, avatar, role, COALESCE(global_id,'') AS global_id
         FROM page_group_member WHERE owner_zalo_id=? AND group_id=? AND left_at IS NULL`,
        [p.sourceZaloId, gid],
      );
      if (!rows.length) {
        try {
          const info = await api.getGroupInfo(gid);
          const g = info?.gridInfoMap?.[gid];
          const ids = new Set<string>();
          for (const v of (g?.memVerList || [])) { const id = String(v).split('_')[0]; if (id) ids.add(id); }
          for (const m of (g?.currentMems || [])) { if (m?.id) ids.add(String(m.id)); }
          // Never scanned: take creator / admins from the group info so "bỏ admin/chủ nhóm" still works
          rows = [...ids].map(id => ({ member_id: id, display_name: '', avatar: '', role: roleFromGroupInfo(id, g), global_id: '' }));
        } catch (err: any) {
          Logger.warn(`[AudienceList] getGroupInfo(${gid}) failed: ${err?.message || err}`);
        }
      }
      groupMembers.set(gid, rows);
    }

    // 2. Unique uids and already-known tokens.
    const known = new Map<string, string>();
    const uidSet = new Set<string>();
    for (const rows of groupMembers.values()) {
      for (const r of rows) {
        uidSet.add(r.member_id);
        if (r.global_id) known.set(r.member_id, r.global_id);
      }
    }
    const uids = [...uidSet];
    const needToken = uids.filter(u => !known.has(u));
    const chunks = Math.ceil(uids.length / CHUNK) + Math.ceil(needToken.length / CHUNK);
    let doneChunks = 0;
    let skipped = 0;
    const tick = () => onProgress?.(++doneChunks, chunks);

    // 3. Profiles (name, avatar, accountStatus).
    const profiles = new Map<string, any>();
    for (let i = 0; i < uids.length; i += CHUNK) {
      const slice = uids.slice(i, i + CHUNK);
      const res: any = await this.withRetry(`getGroupMembersInfo[${i}]`, () => api.getGroupMembersInfo(slice));
      if (res) Object.entries(res.profiles || {}).forEach(([id, pr]) => profiles.set(id, pr));
      else skipped++;
      tick();
      if (i + CHUNK < uids.length) await pause();
    }

    // 4. Tokens for uids without one.
    const fresh: Record<string, string> = {};
    for (let i = 0; i < needToken.length; i += CHUNK) {
      const slice = needToken.slice(i, i + CHUNK);
      const res: any = await this.withRetry(`encryptGlobalID[${i}]`, () => api.encryptGlobalID(slice));
      if (res) {
        for (const [uid, tok] of Object.entries(res.data || {})) {
          if (tok && typeof tok === 'string') { fresh[uid] = tok; known.set(uid, tok); }
        }
      } else skipped++;
      tick();
      if (i + CHUNK < needToken.length) await pause();
    }
    if (Object.keys(fresh).length) db.setGroupMemberGlobalIds(p.sourceZaloId, fresh);

    // 5. Build the audience.
    const excludeUids = new Set<string>(ownIds);
    for (const a of db.getAccounts()) if (a.zalo_id) excludeUids.add(String(a.zalo_id));

    const flat: AudienceProfile[] = [];
    for (const [groupId, rows] of groupMembers) {
      for (const r of rows) {
        const pr = profiles.get(r.member_id);
        flat.push({
          groupId,
          uid: r.member_id,
          globalId: known.get(r.member_id) || '',
          displayName: pr?.displayName || pr?.zaloName || r.display_name || '',
          avatar: pr?.avatar || r.avatar || '',
          // Profile missing (chunk skipped) -> unknown; treat as active so nothing is wrongly dropped.
          accountStatus: pr ? Number(pr.accountStatus ?? 0) : 0,
          role: Number(r.role) || 0,
        });
      }
    }
    const members = collectAudience(flat, { excludeUids, excludeAdmins: p.excludeAdmins, excludeGlobalIds });

    const listId = db.upsertAudienceList({ id: p.listId, name: p.name, source_zalo_id: p.sourceZaloId, source_group_ids: p.groupIds });
    if (!listId) throw new Error('Could not save audience list');
    const added = db.addAudienceMembers(listId, members);
    const total = db.getAudienceMembers(listId).length;
    return { listId, added, total, skipped };
  }
}
