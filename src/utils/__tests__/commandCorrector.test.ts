import { describe, it, expect } from 'vitest';
import {
  damerauLevenshtein,
  assessFixRisk,
  suggestCommandFix,
  computeGhostSuggestion,
  computeInlineTypoHint,
} from '../commandCorrector';

describe('commandCorrector', () => {
  describe('damerauLevenshtein', () => {
    it('counts adjacent transpositions as distance 1', () => {
      expect(damerauLevenshtein('git', 'gti')).toBe(1);
      expect(damerauLevenshtein('display', 'dispaly')).toBe(1);
      expect(damerauLevenshtein('docker', 'docker')).toBe(0);
    });
  });

  describe('assessFixRisk', () => {
    it('classifies read-only commands as safe and destructive commands as critical/warning', () => {
      expect(assessFixRisk('git status')).toBe('safe');
      expect(assessFixRisk('display interface brief')).toBe('safe');
      expect(assessFixRisk('rm -rf /var/tmp/foo')).toBe('critical');
      expect(assessFixRisk('reboot')).toBe('critical');
    });
  });

  describe('suggestCommandFix', () => {
    it('returns null on zero exit code without switch error', () => {
      expect(suggestCommandFix('ls -la', 'total 0', 0)).toBeNull();
    });

    it('corrects Linux binary typos and permission denied errors', () => {
      const typo = suggestCommandFix('gti status', 'bash: gti: command not found', 127);
      expect(typo?.correctedCommand).toBe('git status');
      expect(typo?.riskLevel).toBe('safe');

      const perm = suggestCommandFix(
        'systemctl restart nginx',
        'Failed to restart nginx.service: Permission denied',
        1,
        { currentUser: 'deploy' }
      );
      expect(perm?.correctedCommand).toBe('sudo systemctl restart nginx');
    });

    it('corrects H3C/Huawei switch ssh user@host syntax, incomplete commands, and ambiguous commands', () => {
      const sshFix = suggestCommandFix(
        'ssh admin@10.0.0.28',
        'ssh: Unknown host or wrong IP address.',
        0,
        { isSwitch: true }
      );
      expect(sshFix?.correctedCommand).toBe('ssh2 10.0.0.28');
      expect(sshFix?.ruleId).toBe('switch_ssh_user_at_host');

      const incomplete = suggestCommandFix(
        'display interface',
        '% Incomplete command found at ^ position.',
        0,
        { isSwitch: true }
      );
      expect(incomplete?.correctedCommand).toBe('display interface ?');

      const ambig = suggestCommandFix(
        'dis cu',
        '% Ambiguous command found at ^ position.',
        0,
        { isSwitch: true }
      );
      expect(ambig?.correctedCommand).toBe('display current-configuration');
    });
  });

  describe('computeGhostSuggestion', () => {
    it('prioritizes recent session history and ignores AI prefixes or inline secrets', () => {
      const hit = computeGhostSuggestion(
        'docker ps',
        ['docker ps -a', 'docker ps --format table'],
        false
      );
      expect(hit?.fullText).toBe('docker ps --format table');
      expect(hit?.suffix).toBe(' --format table');
      expect(hit?.source).toBe('history');

      expect(computeGhostSuggestion('@ai check disk', ['@ai check disk usage'], false)).toBeNull();
      expect(computeGhostSuggestion('? explain error', ['? explain error log'], false)).toBeNull();
      expect(computeGhostSuggestion(' leading', [' leading cmd'], false)).toBeNull();
    });

    it('falls back to snippet commands when history does not match', () => {
      const hit = computeGhostSuggestion('kubectl get p', [], false, {
        snippetCommands: ['kubectl get pods -A'],
      });
      expect(hit?.fullText).toBe('kubectl get pods -A');
      expect(hit?.source).toBe('snippet');
    });
  });

  describe('computeInlineTypoHint', () => {
    it('suggests binary and subcommand fixes after space without nagging valid switch abbreviations', () => {
      expect(computeInlineTypoHint('gti status', false)?.correctedInput).toBe('git status');
      expect(computeInlineTypoHint('ip adrr', false)?.correctedInput).toBe('ip addr');
      expect(computeInlineTypoHint('dispaly vlan', true)?.correctedInput).toBe('display vlan');
      // Valid switch abbreviations must never trigger false typo hints
      expect(computeInlineTypoHint('dis vlan', true)).toBeNull();
      expect(computeInlineTypoHint('sh int', true)).toBeNull();
      // ZMODEM and short 2-char UNIX tools must never trigger false hints (e.g. `sz -> xz`)
      expect(computeInlineTypoHint('sz test.txt', false)).toBeNull();
      expect(computeInlineTypoHint('sz 思科服务器维修报告.pdf', false)).toBeNull();
      expect(computeInlineTypoHint('rz -be', false)).toBeNull();
      expect(computeInlineTypoHint('vi /etc/hosts', false)).toBeNull();
      expect(computeInlineTypoHint('sh script.sh', false)).toBeNull();
      // Explicit 2-char exact swaps like `sl -> ls` still work
      expect(computeInlineTypoHint('sl -la', false)?.correctedInput).toBe('ls -la');
    });

    it('never suggests `xz` when `sz` is missing on a remote server', () => {
      expect(suggestCommandFix('sz test.txt', 'bash: sz: command not found', 127)).toBeNull();
      expect(suggestCommandFix('rz', 'bash: rz: command not found', 127)).toBeNull();
    });
  });
});
