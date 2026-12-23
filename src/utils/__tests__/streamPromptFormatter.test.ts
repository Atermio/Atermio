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
      repo_name: 'atermio',
      repo_slug: 'octocat/atermio',
      provider: 'github',
      branch: 'main',
      dirty: true,
      staged: 1,
      modified: 2,
      untracked: 0,
      ahead: 3,
      behind: 1,
    };
    expect(formatGitPromptSummary(sample, false)).toBe('octocat/atermio · main* ↑3 ↓1');
    expect(formatGitPromptSummary(sample, true)).toBe('main* ↑3 ↓1');
    expect(
      formatGitPromptSummary(
        { ...sample, repo_slug: null, dirty: false, ahead: 0, behind: 0 },
        false
      )
    ).toBe('atermio · main');

    expect(splitPromptSigil('[baiyong@BAIYONG src-tauri]❯')).toEqual({
      body: '[baiyong@BAIYONG src-tauri]',
      sigil: '❯',
    });
    expect(splitPromptSigil('baiyong Atermio ❯ ')).toEqual({
      body: 'baiyong Atermio',
      sigil: '❯',
    });
    expect(splitPromptSigil('PS E:\\Atermio>')).toEqual({
      body: 'PS E:\\Atermio',
      sigil: '>',
    });
    expect(splitPromptSigil('[baiyong@host ~]')).toEqual({
      body: '[baiyong@host ~]',
      sigil: '',
    });
  });

  it('preserves root `/` and collapses macOS/Linux home dirs to `~` in local prompts', () => {
    const localSession: Session = {
      id: 'local-1',
      name: 'Local Terminal (Zsh)',
      type: 'local',
      groupId: 'default',
      active: true,
    };
    const mk = (currentCwd: string, remoteHostname: string) =>
      formatTerminalPrompt({
        session: localSession,
        isInteractivePasswordPrompt: false,
        loginPromptStage: 'idle',
        setupPromptLabel: '',
        isSwitch: false,
        runtimeUser: 'aestro',
        remoteHostname,
        currentCwd,
        unifiedPrompt: '',
        unifiedNestingDepth: 0,
      });

    expect(mk('/', 'AestrodeiMac')).toBe('[aestro@AestrodeiMac /]❯ ');
    expect(mk('/Users/aestro', 'AestrodeiMac')).toBe('[aestro@AestrodeiMac ~]❯ ');
    expect(mk('/Users/aestro/Projects', 'AestrodeiMac')).toBe('[aestro@AestrodeiMac Projects]❯ ');
    expect(mk('/', '')).toBe('aestro / ❯ ');
    expect(mk('C:\\', 'WIN11')).toBe('[aestro@WIN11 C:/]❯ ');
  });
});
