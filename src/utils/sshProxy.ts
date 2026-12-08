import type { SavedSession, Session } from '../types';

export interface SshProxyPayloadFields {
  proxy_type: string | null;
  proxy_host: string | null;
  proxy_port: number | null;
  proxy_user: string | null;
  proxy_password: string | null;
}

/**
 * Extracts normalized snake_case upstream proxy fields for Rust `RemoteSessionConfig` payloads.
 */
export function buildSshProxyPayload(
  session?: Pick<
    Session | SavedSession,
    'proxyType' | 'proxyHost' | 'proxyPort' | 'proxyUser' | 'proxyPassword'
  > | null
): SshProxyPayloadFields {
  if (!session || !session.proxyType || session.proxyType === 'none') {
    return {
      proxy_type: null,
      proxy_host: null,
      proxy_port: null,
      proxy_user: null,
      proxy_password: null,
    };
  }
  const host = (session.proxyHost || '').trim();
  if (!host) {
    return {
      proxy_type: null,
      proxy_host: null,
      proxy_port: null,
      proxy_user: null,
      proxy_password: null,
    };
  }
  const defaultPort = session.proxyType === 'socks5' ? 1080 : 8080;
  const port =
    typeof session.proxyPort === 'number' && session.proxyPort > 0 && session.proxyPort <= 65535
      ? session.proxyPort
      : defaultPort;
  return {
    proxy_type: session.proxyType,
    proxy_host: host,
    proxy_port: port,
    proxy_user: (session.proxyUser || '').trim() || null,
    proxy_password: session.proxyPassword || null,
  };
}
