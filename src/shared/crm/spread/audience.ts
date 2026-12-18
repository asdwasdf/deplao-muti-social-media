/** Audience building for multi-account spread campaigns. Pure: no Electron, DB or Node imports. */
import type { AudienceMember } from '../../../models/spread';

export interface AudienceProfile {
  groupId: string;
  uid: string;
  /** encryptGlobalID token (same across accounts), NOT the profile.globalId field. */
  globalId: string;
  displayName: string;
  avatar: string;
  accountStatus: number;
  role: number;
}

export function collectAudience(
  profiles: AudienceProfile[],
  opts: { excludeUids: Set<string>; excludeAdmins: boolean },
): AudienceMember[] {
  const byGid = new Map<string, AudienceMember>();
  for (const p of profiles) {
    if (!p.globalId) continue;
    if (p.accountStatus !== 0) continue;
    if (opts.excludeUids.has(p.uid)) continue;
    if (opts.excludeAdmins && p.role > 0) continue;
    const existing = byGid.get(p.globalId);
    if (existing) {
      if (!existing.group_ids.includes(p.groupId)) existing.group_ids.push(p.groupId);
      continue;
    }
    byGid.set(p.globalId, {
      global_id: p.globalId,
      display_name: p.displayName || '',
      avatar: p.avatar || '',
      source_uid: p.uid,
      group_ids: [p.groupId],
    });
  }
  return [...byGid.values()];
}
