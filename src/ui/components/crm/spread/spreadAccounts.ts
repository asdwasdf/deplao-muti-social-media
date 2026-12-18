import { channelSupports, isKnownChannel, normalizeChannel } from '../../../../configs/channels/channelConfig';

/** Accounts that can take part in a spread campaign (source or sender), from the channel capability matrix. */
export function supportsSpread(account: { channel?: string }): boolean {
  // A channel this version does not know (added by a newer Deplao) is never treated as the legacy Zalo default
  if (account.channel && !isKnownChannel(account.channel)) return false;
  return channelSupports(normalizeChannel(account.channel), 'supportsSpreadCampaigns');
}
