/**
 * Network options for Auto Comment's axios calls, so feed reads and comments
 * leave from the same address as the account's session (its proxy, if any).
 * Fails closed: an account with a proxy whose agent is missing does not fall
 * back to the machine's real IP.
 */
export function autoCommentAxiosNetwork(
  proxyId: number | null | undefined,
  agent: unknown,
): { httpsAgent?: any; httpAgent?: any; proxy?: false } {
  if (agent) return { httpsAgent: agent, httpAgent: agent, proxy: false };
  if (proxyId) {
    throw new Error('Proxy của tài khoản không dùng được (đã xoá hoặc lỗi). Kiểm tra proxy trong Cài đặt → Tài khoản trước khi chạy Auto Comment.');
  }
  return {};
}
