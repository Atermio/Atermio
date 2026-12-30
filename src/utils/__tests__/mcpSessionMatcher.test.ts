import { describe, expect, it } from 'vitest';
import type { SavedSession, Session } from '../../types';
import { matchMcpOpenSessionTarget } from '../mcpSessionMatcher';

const savedSessions: SavedSession[] = [
  {
    id: 'saved-web-1',
    name: 'Prod Web 01',
    type: 'ssh',
    host: '10.0.2.200',
    port: 22,
    user: 'root',
    savedAt: 1700000001000,
  },
  {
    id: 'saved-web-ops',
    name: 'Prod Web 01 (ops)',
    type: 'ssh',
    host: '10.0.2.200',
    port: 2222,
    user: 'ops',
    savedAt: 1700000002000,
  },
  {
    id: 'saved-db-1',
    name: 'Analytics DB',
    type: 'ssh',
    host: '10.0.2.210',
    port: 22,
    user: 'postgres',
    savedAt: 1700000003000,
  },
  {
    id: 'saved-rdp-1',
    name: 'Windows Bastion RDP',
    type: 'rdp',
    host: '10.0.3.50',
    port: 3389,
    user: 'Administrator',
    savedAt: 1700000004000,
  },
];

const openSessions: Session[] = [
  {
    id: 'active-web-1',
    savedId: 'saved-web-1',
    name: 'Prod Web 01',
    type: 'ssh',
    host: '10.0.2.200',
    port: 22,
    user: 'root',
    active: true,
  },
  {
    id: 'local-1',
    name: 'Local Terminal #1',
    type: 'local',
    active: false,
  },
];

describe('matchMcpOpenSessionTarget', () => {
  it('reuses already-open tab by host IP or savedId unless forceNewTab is set', () => {
    const reused = matchMcpOpenSessionTarget({
      activeSessions: openSessions,
      savedSessions,
      target: '10.0.2.200',
    });
    expect(reused).toEqual({ kind: 'reuse_open', session: openSessions[0] });

    const reusedBySavedId = matchMcpOpenSessionTarget({
      activeSessions: openSessions,
      savedSessions,
      target: 'saved-web-1',
    });
    expect(reusedBySavedId).toEqual({ kind: 'reuse_open', session: openSessions[0] });

    const forced = matchMcpOpenSessionTarget({
      activeSessions: openSessions,
      savedSessions,
      target: '10.0.2.200',
      forceNewTab: true,
    });
    expect(forced).toEqual({ kind: 'open_saved', saved: savedSessions[0] });
  });

  it('disambiguates multiple saved sessions on the same host by user or port', () => {
    const byUser = matchMcpOpenSessionTarget({
      activeSessions: openSessions,
      savedSessions,
      target: '10.0.2.200',
      user: 'ops',
    });
    expect(byUser).toEqual({ kind: 'open_saved', saved: savedSessions[1] });

    const byPort = matchMcpOpenSessionTarget({
      activeSessions: openSessions,
      savedSessions,
      target: '10.0.2.200',
      port: 2222,
    });
    expect(byPort).toEqual({ kind: 'open_saved', saved: savedSessions[1] });
  });

  it('opens unopened saved hosts by IP, exact name, or unique partial match', () => {
    expect(
      matchMcpOpenSessionTarget({
        activeSessions: openSessions,
        savedSessions,
        target: '10.0.2.210',
      })
    ).toEqual({ kind: 'open_saved', saved: savedSessions[2] });

    expect(
      matchMcpOpenSessionTarget({
        activeSessions: openSessions,
        savedSessions,
        target: 'analytics',
      })
    ).toEqual({ kind: 'open_saved', saved: savedSessions[2] });
  });

  it('handles local shell reuse and forceNewTab cleanly', () => {
    expect(
      matchMcpOpenSessionTarget({
        activeSessions: openSessions,
        savedSessions,
        target: 'local',
      })
    ).toEqual({ kind: 'reuse_open', session: openSessions[1] });

    expect(
      matchMcpOpenSessionTarget({
        activeSessions: openSessions,
        savedSessions,
        target: 'local',
        forceNewTab: true,
      })
    ).toEqual({ kind: 'create_local' });

    expect(
      matchMcpOpenSessionTarget({
        activeSessions: [],
        savedSessions,
        target: 'local',
      })
    ).toEqual({ kind: 'create_local' });
  });

  it('rejects non-CLI graphical sessions and unknown targets with clear errors', () => {
    const rdp = matchMcpOpenSessionTarget({
      activeSessions: openSessions,
      savedSessions,
      target: '10.0.3.50',
    });
    expect(rdp.kind).toBe('error');
    if (rdp.kind === 'error') {
      expect(rdp.message).toContain("'rdp'");
    }

    const missing = matchMcpOpenSessionTarget({
      activeSessions: openSessions,
      savedSessions,
      target: '192.168.99.99',
    });
    expect(missing.kind).toBe('error');
    if (missing.kind === 'error') {
      expect(missing.message).toContain('list_terminal_sessions');
    }
  });

  it('prefers a saved session with configured credentials over a credential-less duplicate sharing the same host', () => {
    const duplicateHostSaved: SavedSession[] = [
      {
        id: 'saved-ssh-with-auth',
        name: 'SSH: 10.0.2.200',
        type: 'ssh',
        host: '10.0.2.200',
        port: 22,
        user: 'root',
        password: 'configured-password',
        savedAt: 1700000001000,
      },
      {
        id: 'saved-imported-no-auth',
        name: '10.0.2.200',
        type: 'ssh',
        host: '10.0.2.200',
        port: 22,
        savedAt: 1700000002000,
      },
    ];

    const matched = matchMcpOpenSessionTarget({
      activeSessions: [],
      savedSessions: duplicateHostSaved,
      target: '10.0.2.200',
    });
    expect(matched).toEqual({ kind: 'open_saved', saved: duplicateHostSaved[0] });
  });
});
