/**
 * Accounts for the Auto Comment page (pure, no React).
 *
 * The page needs the Facebook rows (fb_accounts: id, facebook_id, name) for its own pickers, while the app-wide account
 * store needs the unified list of every channel (zalo_id, full_name, channel). Putting fb_accounts rows into the store
 * dropped every other account and turned the Facebook one into a nameless "Zalo" card each time the page was opened.
 */
export interface AutoCommentAccountsApi {
  fb: { getAccounts: () => Promise<{ success: boolean; accounts?: any[] }> };
  login?: { getAccounts: () => Promise<{ accounts?: any[] } | undefined> };
}

export async function loadAutoCommentAccounts(api: AutoCommentAccountsApi): Promise<{
  fbAccounts: any[] | null;
  allAccounts: any[] | null;
}> {
  const [fb, all] = await Promise.all([
    api.fb.getAccounts().catch(() => null),
    api.login?.getAccounts().catch(() => undefined),
  ]);
  return {
    fbAccounts: fb?.success && fb.accounts ? fb.accounts : null,
    allAccounts: all?.accounts ?? null,
  };
}
