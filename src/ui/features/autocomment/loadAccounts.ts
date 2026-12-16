/**
 * Accounts for the Auto Comment screen (pure, no React).
 *
 * Auto comment runs in the FB Service with its own seeding accounts, so the pickers list `fbService.accounts.list`
 * (SeedingAccountDto), never Deplao's messaging accounts (fb_accounts). Nothing here touches the app-wide account store.
 */
import type { SeedingAccountDto } from '@/lib/ipc';

export interface SeedingAccountsApi {
  fbService: { accounts: { list: () => Promise<{ success: boolean; data?: SeedingAccountDto[]; error?: string }> } };
}

/** `accounts` is null when the list could not be read (service not running, IPC error); `error` says why. */
export async function loadSeedingAccounts(api: SeedingAccountsApi): Promise<{ accounts: SeedingAccountDto[] | null; error?: string }> {
  try {
    const r = await api.fbService.accounts.list();
    if (r?.success && Array.isArray(r.data)) return { accounts: r.data };
    return { accounts: null, error: r?.error || 'Không tải được danh sách nick seeding' };
  } catch (err: any) {
    return { accounts: null, error: err?.message || String(err) };
  }
}
