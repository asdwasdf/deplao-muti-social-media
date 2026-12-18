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

/**
 * Role of a member from a getGroupInfo gridInfoMap entry: 1 for the creator and admins, 0 otherwise. Used when the group's
 * members were never scanned, so "bỏ admin/chủ nhóm" still works.
 */
export function roleFromGroupInfo(uid: string, group: { creatorId?: unknown; adminIds?: unknown } | null | undefined): number {
  if (!group || !uid) return 0;
  if (group.creatorId != null && String(group.creatorId) === uid) return 1;
  const admins = Array.isArray(group.adminIds) ? group.adminIds.map(String) : [];
  return admins.includes(uid) ? 1 : 0;
}

/**
 * opts.excludeGlobalIds: encryptGlobalID tokens of the user's own accounts. Uids are per viewer, so only the token can tell
 * that a member is one of the user's own (sender) accounts.
 */
export function collectAudience(
  profiles: AudienceProfile[],
  opts: { excludeUids: Set<string>; excludeAdmins: boolean; excludeGlobalIds?: Set<string> },
): AudienceMember[] {
  const byGid = new Map<string, AudienceMember>();
  for (const p of profiles) {
    if (!p.globalId) continue;
    if (p.accountStatus !== 0) continue;
    if (opts.excludeUids.has(p.uid)) continue;
    if (opts.excludeGlobalIds?.has(p.globalId)) continue;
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
