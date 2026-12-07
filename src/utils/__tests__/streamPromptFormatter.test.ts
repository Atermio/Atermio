import { describe, it, expect } from 'vitest';
import {
  formatGitPromptSummary,
  formatGitProviderLabel,
  formatTerminalPrompt,
  splitPromptSigil,
} from '../streamPromptFormatter';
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

  it('formats local git repository provider labels and compact/full prompt summaries', () => {
    expect(formatGitProviderLabel('github')).toBe('GitHub');
    expect(formatGitProviderLabel('gitee')).toBe('Gitee');
    expect(formatGitProviderLabel('gitlab')).toBe('GitLab');
    expect(formatGitProviderLabel(null)).toBe('Git');

    const sample = {
      repo_name: 'aiterminal',
      repo_slug: 'octocat/aiterminal',
      provider: 'github',
      branch: 'main',
      dirty: true,
      staged: 1,
      modified: 2,
      untracked: 0,
      ahead: 3,
      behind: 1,
    };
    expect(formatGitPromptSummary(sample, false)).toBe('octocat/aiterminal · main* ↑3 ↓1');
    expect(formatGitPromptSummary(sample, true)).toBe('main* ↑3 ↓1');
    expect(
      formatGitPromptSummary(
        { ...sample, repo_slug: null, dirty: false, ahead: 0, behind: 0 },
        false
      )
    ).toBe('aiterminal · main');

    expect(splitPromptSigil('[baiyong@BAIYONG src-tauri]❯')).toEqual({
      body: '[baiyong@BAIYONG src-tauri]',
      sigil: '❯',
    });
    expect(splitPromptSigil('baiyong AITerminal ❯ ')).toEqual({
      body: 'baiyong AITerminal',
      sigil: '❯',
    });
    expect(splitPromptSigil('PS E:\\AITerminal>')).toEqual({
      body: 'PS E:\\AITerminal',
      sigil: '>',
    });
    expect(splitPromptSigil('[baiyong@host ~]')).toEqual({
      body: '[baiyong@host ~]',
      sigil: '',
    });
  });
});
