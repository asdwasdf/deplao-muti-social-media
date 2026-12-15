export interface LoginProxyOption {
  server: string;
  username?: string;
  password?: string;
}

/**
 * Turns the proxy chosen for a browser login into a Playwright proxy option.
 * Fails closed: if a proxy was chosen but cannot be used, it throws instead of
 * letting the browser open on the machine's real IP.
 */
export function resolveLoginProxy(
  proxyId: number | null | undefined,
  getProxyById: (id: number) => any | null,
): LoginProxyOption | undefined {
  if (!proxyId) return undefined;
  const proxy = getProxyById(proxyId);
  if (!proxy) {
    throw new Error(`Không tìm thấy proxy #${proxyId}. Chọn proxy khác hoặc bỏ proxy để đăng nhập.`);
  }
  if (proxy.type === 'socks4') {
    throw new Error(`Proxy "${proxy.name}" dùng SOCKS4, trình duyệt đăng nhập chỉ hỗ trợ HTTP/HTTPS/SOCKS5. Đổi sang proxy khác để không lộ IP thật.`);
  }
  return {
    server: `${proxy.type}://${proxy.host}:${proxy.port}`,
    username: proxy.username || undefined,
    password: proxy.password || undefined,
  };
}
