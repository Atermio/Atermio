import { describe, it, expect } from 'vitest';
import { formatTerminalPrompt } from '../streamPromptFormatter';
import type { Session } from '../../types';

const baseSshSession: Session = {
  id: 's1',
  name: 'Prod Web',
  type: 'ssh',
  host: '10.0.2.200',
  user: 'root',
  connectionStatus: 'connected',
  groupId: 'default',
  active: true,
};

describe('formatTerminalPrompt', () => {
  it('prefers live Smart REPL prompt in blocks mode', () => {
    const out = formatTerminalPrompt({
      session: baseSshSession,
      replMode: 'blocks',
      replActivePrompt: 'mysql>',
      replPrompt: 'mysql>',
      isInteractivePasswordPrompt: false,
      loginPromptStage: 'idle',
      setupPromptLabel: '',
      isSwitch: false,
      runtimeUser: 'root',
      remoteHostname: 'db01',
      currentCwd: '/root',
      unifiedPrompt: '[root@db01 ~]#',
      unifiedNestingDepth: 0,
    });
    expect(out).toBe('mysql> ');
  });

  it('normalizes network switch prompts and filters pager residue', () => {
    const clean = formatTerminalPrompt({
      session: { ...baseSshSession, type: 'telnet', host: '10.0.0.27' },
      isInteractivePasswordPrompt: false,
      loginPromptStage: 'idle',
      setupPromptLabel: '',
      isSwitch: true,
      runtimeUser: '',
      remoteHostname: '---- More ----',
      currentCwd: '~',
      unifiedPrompt: '',
      unifiedNestingDepth: 0,
    });
    expect(clean).toBe('<10.0.0.27> ');
  });

  it('prefers captured native unifiedPrompt and excludes bash-5.1# leaks on fallback', () => {
    const native = formatTerminalPrompt({
      session: baseSshSession,
      isInteractivePasswordPrompt: false,
      loginPromptStage: 'idle',
      setupPromptLabel: '',
      isSwitch: false,
      runtimeUser: 'ks',
      remoteHostname: 'bash-5.1#',
      currentCwd: '/var/log',
      unifiedPrompt: '<toptst:/u1/toptst>',
      unifiedNestingDepth: 0,
    });
    expect(native).toBe('<toptst:/u1/toptst> ');

    const fallback = formatTerminalPrompt({
      session: baseSshSession,
      isInteractivePasswordPrompt: false,
      loginPromptStage: 'idle',
      setupPromptLabel: '',
      isSwitch: false,
      runtimeUser: 'root',
      remoteHostname: 'bash-5.1#',
      currentCwd: '/var/log',
      unifiedPrompt: '',
      unifiedNestingDepth: 0,
    });
    expect(fallback).toBe('[root@10.0.2.200 log]# ');
  });
});
