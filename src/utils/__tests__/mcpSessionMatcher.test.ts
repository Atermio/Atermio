import { describe, expect, it } from 'vitest';
import type { SavedSession, Session } from '../../types';
import { matchMcpCloseSessionTarget, matchMcpOpenSessionTarget } from '../mcpSessionMatcher';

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

    const forcedAmbiguous = matchMcpOpenSessionTarget({
      activeSessions: openSessions,
      savedSessions,
      target: '10.0.2.200',
      forceNewTab: true,
    });
    expect(forcedAmbiguous.kind).toBe('error');
    if (forcedAmbiguous.kind === 'error') {
      expect(forcedAmbiguous.message).toContain('Ambiguous');
    }

    const forced = matchMcpOpenSessionTarget({
      activeSessions: openSessions,
      savedSessions,
      target: '10.0.2.200',
      user: 'root',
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

  it('returns an explicit ambiguity error when two distinct hosts share the same name and credential readiness', () => {
    const identicalNameSaved: SavedSession[] = [
      {
        id: 'saved-prod-a',
        name: 'Prod Web',
        type: 'ssh',
        host: '10.0.2.200',
        port: 22,
        user: 'root',
        password: 'pw1',
        savedAt: 1700000001000,
      },
      {
        id: 'saved-prod-b',
        name: 'Prod Web',
        type: 'ssh',
        host: '10.0.2.201',
        port: 22,
        user: 'root',
        password: 'pw2',
        savedAt: 1700000002000,
      },
    ];

    const res = matchMcpOpenSessionTarget({
      activeSessions: [],
      savedSessions: identicalNameSaved,
      target: 'Prod Web',
    });
    expect(res.kind).toBe('error');
    if (res.kind === 'error') {
      expect(res.message).toContain('Ambiguous');
      expect(res.message).toContain('10.0.2.200');
      expect(res.message).toContain('10.0.2.201');
    }

    // Exact session_id or unique host resolves cleanly
    expect(
      matchMcpOpenSessionTarget({
        activeSessions: [],
        savedSessions: identicalNameSaved,
        target: 'saved-prod-b',
      })
    ).toEqual({ kind: 'open_saved', saved: identicalNameSaved[1] });
  });

  it('matches open tabs strictly for close_terminal_session and flags ambiguous duplicate open names', () => {
    const duplicateOpen: Session[] = [
      {
        id: 'active-prod-a',
        name: 'Prod Web',
        type: 'ssh',
        host: '10.0.2.200',
        port: 22,
        user: 'root',
        active: true,
      },
      {
        id: 'active-prod-b',
        name: 'Prod Web',
        type: 'ssh',
        host: '10.0.2.201',
        port: 22,
        user: 'root',
        active: false,
      },
    ];

    const ambiguous = matchMcpCloseSessionTarget({
      activeSessions: duplicateOpen,
      target: 'Prod Web',
    });
    expect(ambiguous.kind).toBe('error');
    if (ambiguous.kind === 'error') {
      expect(ambiguous.message).toContain('Ambiguous');
    }

    expect(
      matchMcpCloseSessionTarget({
        activeSessions: duplicateOpen,
        target: 'active-prod-b',
      })
    ).toEqual({ kind: 'close_open', session: duplicateOpen[1] });

    const notOpen = matchMcpCloseSessionTarget({
      activeSessions: duplicateOpen,
      target: '10.0.2.250',
    });
    expect(notOpen.kind).toBe('error');
  });

  it('matches RDP and VNC sessions when allowGraphical is true while keeping CLI tools separate', () => {
    const rdpMatch = matchMcpOpenSessionTarget({
      activeSessions: openSessions,
      savedSessions,
      target: '10.0.3.50',
      allowGraphical: true,
    });
    expect(rdpMatch).toEqual({ kind: 'open_saved', saved: savedSessions[3] });

    // SSH host is rejected under allowGraphical=true
    const sshUnderGui = matchMcpOpenSessionTarget({
      activeSessions: openSessions,
      savedSessions,
      target: '10.0.2.210',
      allowGraphical: true,
    });
    expect(sshUnderGui.kind).toBe('error');
  });
});
