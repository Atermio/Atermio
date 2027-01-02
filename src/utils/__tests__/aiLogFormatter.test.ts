import { describe, it, expect } from 'vitest';
import {
  formatAiPlanLog,
  formatAiReviewCopyText,
  formatAiReviewLog,
  formatSessionLogForMarkdown,
} from '../aiLogFormatter';
import type { AiSuggestion, ExecutionReview } from '../../types';

describe('aiLogFormatter', () => {
  const sampleReview: ExecutionReview = {
    goal: 'Configure SSH 2FA on ks',
    executed_command: 'sshd -T | grep -iE "kbdinteractive|challengeresponse"',
    is_goal_met: false,
    summary: '50-redhat.conf overrides 60-2fa.conf because OpenSSH uses first-match-wins.',
    table_headers: ['File', 'Line', 'Directive', 'Status'],
    table_rows: [
      ['/etc/ssh/sshd_config.d/50-redhat.conf', '10', 'ChallengeResponseAuthentication', 'no'],
      ['/etc/ssh/sshd_config.d/60-2fa.conf', '1', 'KbdInteractiveAuthentication', 'yes (ignored)'],
    ],
    analysis: [
      'OpenSSH applies first obtained value for duplicate directives.',
      'Renaming 60-2fa.conf to 10-2fa.conf gives it higher priority.',
    ],
    recommendation: 'Rename 60-2fa.conf to 10-2fa.conf after taking a backup.',
    next_command: 'mv /etc/ssh/sshd_config.d/60-2fa.conf /etc/ssh/sshd_config.d/10-2fa.conf',
  };

  it('includes summary, full Markdown table, all analysis bullets, recommendation, and next command in [AI REVIEW] logs', () => {
    const log = formatAiReviewLog(sampleReview, {
      agentStep: 2,
      maxAgentSteps: 5,
      timestamp: '21:55:00',
    });

    expect(log).toContain('[21:55:00] [AI REVIEW] (NEEDS ATTENTION | Step 2/5)');
    expect(log).toContain('Goal: Configure SSH 2FA on ks');
    expect(log).toContain('Executed Command: $ sshd -T | grep -iE "kbdinteractive|challengeresponse"');
    expect(log).toContain('Summary: 50-redhat.conf overrides 60-2fa.conf');
    expect(log).toContain('| File | Line | Directive | Status |');
    expect(log).toContain('| /etc/ssh/sshd_config.d/50-redhat.conf | 10 | ChallengeResponseAuthentication | no |');
    expect(log).toContain('| /etc/ssh/sshd_config.d/60-2fa.conf | 1 | KbdInteractiveAuthentication | yes (ignored) |');
    expect(log).toContain('  - OpenSSH applies first obtained value for duplicate directives.');
    expect(log).toContain('  - Renaming 60-2fa.conf to 10-2fa.conf gives it higher priority.');
    expect(log).toContain('Recommendation: Rename 60-2fa.conf to 10-2fa.conf after taking a backup.');
    expect(log).toContain('Suggested Next Command: $ mv /etc/ssh/sshd_config.d/60-2fa.conf /etc/ssh/sshd_config.d/10-2fa.conf');
  });

  it('includes the structured table in review clipboard copy output', () => {
    const text = formatAiReviewCopyText(sampleReview, {
      title: 'AI Review',
      analysisTitle: 'Analysis:',
      recommendationPrefix: 'Recommendation: ',
      nextCmdPrefix: 'Next:',
    });

    expect(text).toContain('| File | Line | Directive | Status |');
    expect(text).toContain('• OpenSSH applies first obtained value for duplicate directives.');
    expect(text).toContain('Next: mv /etc/ssh/sshd_config.d/60-2fa.conf /etc/ssh/sshd_config.d/10-2fa.conf');
  });

  it('includes risk level, risk reason, skill, tool steps, KB hits, explanation, and command in [AI PLAN] logs', () => {
    const sug: AiSuggestion = {
      prompt: 'Enable SSH 2FA',
      command: 'sshd -t && systemctl reload sshd',
      explanation: 'Validate sshd configuration before reloading the daemon.',
      risk_level: 'warning',
      risk_reason: 'Reloads SSH daemon configuration',
      matched_skill: '/ssh-hardening',
      kb_hits: ['rhel9-ssh-2fa.md'],
      tool_steps: [
        {
          tool_name: 'read_remote_file',
          action: '/etc/ssh/sshd_config.d/50-redhat.conf',
          status: 'ok',
          summary: 'Found ChallengeResponseAuthentication no on line 10',
          duration_ms: 42,
        },
      ],
    };

    const log = formatAiPlanLog(sug, { timestamp: '21:54:00' });
    expect(log).toContain('[21:54:00] [AI PLAN] | Risk: WARNING | Skill: /ssh-hardening');
    expect(log).toContain('Risk Reason: Reloads SSH daemon configuration');
    expect(log).toContain('Explanation: Validate sshd configuration before reloading the daemon.');
    expect(log).toContain('- [ok] read_remote_file (/etc/ssh/sshd_config.d/50-redhat.conf): Found ChallengeResponseAuthentication no on line 10');
    expect(log).toContain('KB References: rhel9-ssh-2fa.md');
    expect(log).toContain('Suggested Command: $ sshd -t && systemctl reload sshd');
  });

  it('converts MySQL ASCII box tables, psql pipe tables, and structured DevOps outputs inside session logs into GFM Markdown tables', () => {
    const rawLog = [
      "[14:53:52] mysql> SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='aitest' AND TABLE_NAME='random_data';",
      '+-------------+-------------+-------------+----------------+----------------+',
      '| COLUMN_NAME | COLUMN_TYPE | IS_NULLABLE | COLUMN_DEFAULT | EXTRA          |',
      '+-------------+-------------+-------------+----------------+----------------+',
      '| id          | int         | NO          | NULL           | auto_increment |',
      '| name        | varchar(50) | NO          | NULL           |                |',
      '+-------------+-------------+-------------+----------------+----------------+',
      '4 rows in set (0.00 sec)',
      '',
      '[14:54:00] postgres=# \\l',
      '   Name    |  Owner   | Encoding',
      '-----------+----------+----------',
      ' postgres  | postgres | UTF8',
      ' app_prod  | ops      | UTF8',
      '(2 rows)',
      '',
      '[14:54:10] $ df -h',
      'Filesystem      Size  Used Avail Use% Mounted on',
      '/dev/sda1        50G   12G   38G  24% /',
    ].join('\n');

    const md = formatSessionLogForMarkdown(rawLog);
    expect(md).toContain('| COLUMN_NAME | COLUMN_TYPE | IS_NULLABLE | COLUMN_DEFAULT | EXTRA |');
    expect(md).toContain('| id | int | NO | NULL | auto_increment |');
    expect(md).toContain('| name | varchar(50) | NO | NULL |  |');
    expect(md).toContain('4 rows in set (0.00 sec)');
    expect(md).toContain('| Name | Owner | Encoding |');
    expect(md).toContain('| app_prod | ops | UTF8 |');
    expect(md).toContain('| Filesystem | Size | Used | Avail | Use% | Mounted on |');
    expect(md).toContain('| /dev/sda1 | 50G | 12G | 38G | 24% | / |');
  });

  it('handles Chinese 12-hour timestamps and preserves all lines for compound shell commands', () => {
    const rawLog = [
      '[下午2:53:52] mysql> SHOW DATABASES;',
      '+--------------------+',
      '| Database           |',
      '+--------------------+',
      '| information_schema |',
      '| aitest             |',
      '+--------------------+',
      '2 rows in set (0.00 sec)',
      '',
      '[下午2:54:00] $ df -hT /opt && vgs rl -o vg_name,vg_free',
      'Filesystem          Type  Size  Used Avail Use% Mounted on',
      '/dev/mapper/rl-root xfs    70G  8.7G   62G  13% /',
      '  VG   VFree',
      '  rl  20.54g',
    ].join('\n');

    const md = formatSessionLogForMarkdown(rawLog);
    expect(md).toContain('| Database |\n| --- |\n| information_schema |\n| aitest |');
    // Compound `&&` command must not drop `vgs` output lines
    expect(md).toContain('VG   VFree');
    expect(md).toContain('20.54g');
  });
});
