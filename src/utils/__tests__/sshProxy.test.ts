import { describe, it, expect } from 'vitest';
import { buildSshProxyPayload } from '../sshProxy';

describe('buildSshProxyPayload', () => {
  it('returns null fields when proxyType is omitted or none', () => {
    expect(buildSshProxyPayload(undefined)).toEqual({
      proxy_type: null,
      proxy_host: null,
      proxy_port: null,
      proxy_user: null,
      proxy_password: null,
    });

    expect(
      buildSshProxyPayload({
        proxyType: 'none',
        proxyHost: '127.0.0.1',
        proxyPort: 1080,
      })
    ).toEqual({
      proxy_type: null,
      proxy_host: null,
      proxy_port: null,
      proxy_user: null,
      proxy_password: null,
    });
  });

  it('returns null fields when proxyHost is blank', () => {
    expect(
      buildSshProxyPayload({
        proxyType: 'socks5',
        proxyHost: '   ',
        proxyPort: 7890,
      })
    ).toEqual({
      proxy_type: null,
      proxy_host: null,
      proxy_port: null,
      proxy_user: null,
      proxy_password: null,
    });
  });

  it('normalizes SOCKS5 and HTTP payloads with protocol-appropriate default ports', () => {
    expect(
      buildSshProxyPayload({
        proxyType: 'socks5',
        proxyHost: ' 127.0.0.1 ',
        proxyUser: ' alice ',
        proxyPassword: 'secret',
      })
    ).toEqual({
      proxy_type: 'socks5',
      proxy_host: '127.0.0.1',
      proxy_port: 1080,
      proxy_user: 'alice',
      proxy_password: 'secret',
    });

    expect(
      buildSshProxyPayload({
        proxyType: 'http',
        proxyHost: 'proxy.corp.local',
      })
    ).toEqual({
      proxy_type: 'http',
      proxy_host: 'proxy.corp.local',
      proxy_port: 8080,
      proxy_user: null,
      proxy_password: null,
    });

    expect(
      buildSshProxyPayload({
        proxyType: 'socks5',
        proxyHost: '127.0.0.1',
        proxyPort: 7890,
      })
    ).toEqual({
      proxy_type: 'socks5',
      proxy_host: '127.0.0.1',
      proxy_port: 7890,
      proxy_user: null,
      proxy_password: null,
    });
  });
});
