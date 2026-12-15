import { tr } from '../../../shared/i18n';

interface ProxyAccount {
  zalo_id: string;
  channel?: string;
  proxy_id?: number | null;
}

const CHANNEL_NAME: Record<string, string> = {
  zalo: 'Zalo',
  facebook: 'Facebook',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  instagram: 'Instagram',
};

/** How many other accounts of the same channel already use this proxy (an account with no channel is Zalo). */
export function sharedProxyCount(accounts: ProxyAccount[], proxyId: number | null, channel: string, excludeAccountId?: string): number {
  if (proxyId == null) return 0;
  return accounts.filter((a) =>
    a.zalo_id !== excludeAccountId
    && (a.channel || 'zalo') === channel
    && (a.proxy_id ?? null) === proxyId).length;
}

/** Warning shown under a proxy already used by other accounts of the channel; '' when it is not shared. */
export function sharedProxyWarning(count: number, channel: string): string {
  if (count <= 0) return '';
  return tr('Proxy này đang được {{n}} tài khoản {{channel}} khác dùng. {{channel}} có thể liên kết các tài khoản dùng chung IP.', {
    n: count,
    channel: CHANNEL_NAME[channel] ?? channel,
  });
}
