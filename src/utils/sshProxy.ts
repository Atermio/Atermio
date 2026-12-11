import type { SavedSession, Session } from '../types';

export interface SshProxyPayloadFields {
  proxy_type: string | null;
  proxy_host: string | null;
  proxy_port: number | null;
  proxy_user: string | null;
  proxy_password: string | null;
}

export interface SshJumpAuthPayloadFields {
  jump_host_auth_type: string | null;
  jump_host_password: string | null;
  jump_host_key_path: string | null;
  jump_host_totp_entry_id: string | null;
}

/**
 * Extracts normalized snake_case jump-host / bastion auth fields for Rust `RemoteSessionConfig` payloads.
 */
export function buildJumpHostAuthPayload(
  session?: Pick<
    Session | SavedSession,
    'jumpHost' | 'jumpHostAuthType' | 'jumpHostPassword' | 'jumpHostKeyPath' | 'jumpHostTotpEntryId'
  > | null
): SshJumpAuthPayloadFields {
  if (!session || !(session.jumpHost || '').trim()) {
    return {
      jump_host_auth_type: null,
      jump_host_password: null,
      jump_host_key_path: null,
      jump_host_totp_entry_id: null,
    };
  }
  return {
    jump_host_auth_type: session.jumpHostAuthType || null,
    jump_host_password: session.jumpHostPassword || null,
    jump_host_key_path: (session.jumpHostKeyPath || '').trim() || null,
    jump_host_totp_entry_id: (session.jumpHostTotpEntryId || '').trim() || null,
  };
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
