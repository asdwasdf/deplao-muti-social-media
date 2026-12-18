import ConnectionManager from '../../../utils/connection/ConnectionManager';
import DatabaseService from '../../database/DatabaseService';
import EventBroadcaster from '../../event/EventBroadcaster';
import Logger from '../../../utils/Logger';
import { isStaleClaim, planClaim, shouldClaim, shouldFinishSpread, spreadDailyCap, type ClaimInput } from '../../../shared/crm/spread/spreadRules';
import { isOptOutReply, matchOptOut } from '../../../shared/crm/spread/optOut';

const DECRYPT_TIMEOUT_MS = 15_000;
/** After this many consecutive decrypt throws for one target, skip it so it cannot stall the account. */
const MAX_CONSECUTIVE_THROWS = 3;
const REPEATED_ERROR = 'không đổi được uid (lỗi lặp lại)';

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * Lets several Zalo senders take turns on one spread pool: each sender claims one person at a time, converts the
 * cross-account global_id to its own uid and queues it in its child campaign. Also records opt-out replies.
 */
export class SpreadClaimService {
  private static instance: SpreadClaimService;
  private readonly inFlight = new Set<string>();
  private unhook: (() => void) | null = null;
  /** targetId → consecutive throws while claiming it. */
  private readonly throwCounts = new Map<number, number>();

  public static getInstance(): SpreadClaimService {
    if (!SpreadClaimService.instance) SpreadClaimService.instance = new SpreadClaimService();
    return SpreadClaimService.instance;
  }

  /**
   * Claims and queues the next target for this sender when its child campaign is idle and the account's attempts today
   * (sent + failed, across all its spread children) are under the child's daily limit.
   */
  public async claimIfNeeded(zaloId: string): Promise<void> {
    if (!zaloId || this.inFlight.has(zaloId)) return;
    this.inFlight.add(zaloId);
    let targetId: number | null = null;
    let resolved = false;
    try {
      const db = DatabaseService.getInstance();
      const child = db.getActiveSpreadChild(zaloId);
      if (!child) return;
      const campaign = db.getCRMCampaign(child.campaignId);
      const api: any = ConnectionManager.getConnection(zaloId)?.api;
      const input: ClaimInput = {
        childActive: campaign?.status === 'active',
        childHasOpen: db.getCampaignContacts(child.campaignId).some(c => c.status === 'pending' || c.status === 'sending'),
        // Attempts, not just sends: a restricted sender that fails every send must not burn more of the list per day
        dailyAttempts: db.getTodaySpreadAttemptsForAccount(zaloId),
        // 0 means "no limit", as for ordinary campaigns
        dailyLimit: spreadDailyCap(campaign?.daily_send_limit),
        connected: !!api,
      };
      if (!shouldClaim(input)) return;

      const target = db.claimNextSpreadTarget(child.spreadId, zaloId, Date.now());
      if (!target) return;
      targetId = target.id;

      const token = target.global_id;
      const res: any = await withTimeout(Promise.resolve(api.decryptGlobalID([token])), DECRYPT_TIMEOUT_MS, 'decryptGlobalID');
      this.throwCounts.delete(target.id);
      const raw = res?.data?.[token];
      const plan = planClaim(raw != null && raw !== '' ? String(raw) : null);

      if (plan.status === 'claimed') {
        // Guarded: inserts the pending child contact only if this sender still owns the unresolved claim and the child is
        // still active (it may have been paused / closed during the decrypt).
        resolved = db.setSpreadTargetResolved(target.id, zaloId, plan.uid, child.campaignId);
        if (!resolved) {
          // Hand it back (a no-op unless this account still holds the unresolved claim) so it does not sit claimed for a day
          db.releaseSpreadTarget(target.id, zaloId);
          resolved = true;
          Logger.warn(`[SpreadClaim] ${zaloId}: target ${target.id} not queued (claim lost or child no longer active)`);
        }
      } else {
        // Guarded: a no-op when the target was released and re-claimed by another account during the decrypt.
        db.skipSpreadTarget(target.id, zaloId, plan.error);
        resolved = true;
      }
    } catch (err: any) {
      Logger.warn(`[SpreadClaim] claimIfNeeded ${zaloId}${targetId != null ? ` target ${targetId}` : ''}: ${err?.message || err}`);
      if (targetId != null && !resolved) {
        try {
          const n = (this.throwCounts.get(targetId) || 0) + 1;
          if (n >= MAX_CONSECUTIVE_THROWS) {
            this.throwCounts.delete(targetId);
            DatabaseService.getInstance().skipSpreadTarget(targetId, zaloId, REPEATED_ERROR);
          } else {
            this.throwCounts.set(targetId, n);
            DatabaseService.getInstance().releaseSpreadTarget(targetId, zaloId);
          }
        }
        catch (e: any) { Logger.warn(`[SpreadClaim] release target ${targetId}: ${e?.message || e}`); }
      }
    } finally {
      this.inFlight.delete(zaloId);
    }
  }

  /** Mirrors a finished child contact onto its spread target; only a still-claimed target is updated. */
  public onContactFinished(campaignId: number, contactId: string, status: 'sent' | 'failed', error?: string): void {
    try {
      const db = DatabaseService.getInstance();
      const target = db.getSpreadTargetByChildContact(campaignId, contactId);
      if (!target || target.status !== 'claimed') return;
      db.setSpreadTargetStatus(target.id, status, error);
    } catch (err: any) {
      Logger.warn(`[SpreadClaim] onContactFinished ${campaignId}/${contactId}: ${err?.message || err}`);
    }
  }

  /** null = not a spread child; otherwise whether its spread has nothing pending or claimed. */
  public isSpreadChildDone(campaignId: number): boolean | null {
    const db = DatabaseService.getInstance();
    const spreadId = Number((db.getCRMCampaign(campaignId) as any)?.spread_id) || 0;
    if (!spreadId) return null;
    return shouldFinishSpread(db.getSpreadCounts(spreadId));
  }

  /** A child campaign was auto-stopped: hand its claims back to the pool. */
  public onChildAutoStopped(campaignId: number): void {
    try {
      const db = DatabaseService.getInstance();
      const c: any = db.getCRMCampaign(campaignId);
      const spreadId = Number(c?.spread_id) || 0;
      if (!spreadId || !c?.owner_zalo_id) return;
      const n = db.releaseSpreadClaims(spreadId, c.owner_zalo_id);
      if (n) Logger.log(`[SpreadClaim] released ${n} claim(s) of ${c.owner_zalo_id} in spread ${spreadId}`);
    } catch (err: any) {
      Logger.warn(`[SpreadClaim] onChildAutoStopped ${campaignId}: ${err?.message || err}`);
    }
  }

  /** Returns claims older than a day with no open child contact to the pool. Returns how many were released. */
  public releaseStale(now: number = Date.now()): number {
    try {
      const db = DatabaseService.getInstance();
      let n = 0;
      for (const c of db.getStaleClaims(now)) {
        if (isStaleClaim(c.claimed_at, now, c.hasOpenChildContact) && db.releaseSpreadTarget(c.id)) n++;
      }
      if (n) Logger.log(`[SpreadClaim] released ${n} stale claim(s)`);
      return n;
    } catch (err: any) {
      Logger.warn(`[SpreadClaim] releaseStale: ${err?.message || err}`);
      return 0;
    }
  }

  /** Watches incoming Zalo messages for opt-out replies. Safe to call again after a workspace switch. */
  public hookEvents(): void {
    if (this.unhook) { this.unhook(); this.unhook = null; }
    this.unhook = EventBroadcaster.onBeforeSend('event:message', this.onMessage);
  }

  private readonly onMessage = (data: any): void => {
    try {
      if (!data?.zaloId || !data?.message) return;
      if (data.channel && data.channel !== 'zalo') return;
      const message = data.message;
      if (message.isSelf || message.type !== 0) return;
      const text = message.data?.content;
      if (typeof text !== 'string' || !isOptOutReply(text)) return;

      const zaloId = String(data.zaloId);
      const uidFrom = String(message.data?.uidFrom ?? '');
      if (!uidFrom) return;
      const tsNum = Number(message.data?.ts);
      const ts = Number.isFinite(tsNum) && tsNum > 0 ? tsNum : Date.now();

      const db = DatabaseService.getInstance();
      const rows = db.getSentSpreadTargetsForSender(zaloId).filter(r => r.claimedUid === uidFrom);
      if (!rows.length) return;
      const msg = { isSelf: false, uidFrom, ts, text };
      // The same person can carry different tokens across lists; record each matched one
      const globalIds = new Set(rows.filter(r => matchOptOut(msg, [r])).map(r => r.global_id));
      for (const gid of globalIds) db.addOptOut(gid, zaloId, text);
      if (globalIds.size) Logger.log(`[SpreadClaim] opt-out from ${uidFrom} via ${zaloId}`);
    } catch (err: any) {
      Logger.warn(`[SpreadClaim] opt-out hook: ${err?.message || err}`);
    }
  };
}

export default SpreadClaimService;
