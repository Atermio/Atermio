import type { EmailNotifyConfig, ReportTemplate, ScheduledTask } from '../types';
import { decryptSecret, encryptSecret } from './sessionStorage';
import { ENC_V2_PREFIX, getCachedDecryptedSecret, isVaultHydrated } from './vault';
import { reportNonFatalError } from './errorHandling';

export const STORAGE_KEY_SCHEDULED_TASKS = 'atermio_scheduled_tasks';
export const STORAGE_KEY_REPORT_TEMPLATES = 'atermio_report_templates';
export const STORAGE_KEY_EMAIL_NOTIFY = 'atermio_email_notify_config';
export const SCHEDULER_UPDATED_EVENT = 'atermio_scheduler_updated';

export const BUILTIN_REPORT_TEMPLATES: ReportTemplate[] = [
  {
    id: 'tpl-linux-patrol',
    name: 'Linux Server Patrol Report',
    format: 'markdown',
    builtin: true,
    updatedAtMs: 0,
    content: `# {{task.name}} — Patrol Report

- **Run ID**: \`{{run.id}}\`
- **Time**: {{run.date}}
- **Status**: \`{{run.status}}\` ({{run.duration_ms}}ms)
- **Trigger**: {{run.trigger}}

## Host Execution Summary

{{hosts_table}}

## AI Summary

{{ai.summary}}

## AI Root-Cause Diagnosis

{{ai.diagnosis}}

## Remediation Trace

{{remediation}}

## Raw Output (Masked)

\`\`\`text
{{raw_output}}
\`\`\`
`,
  },
  {
    id: 'tpl-switch-health',
    name: 'Network Switch Health Audit',
    format: 'markdown',
    builtin: true,
    updatedAtMs: 0,
    content: `# Network Device Patrol: {{task.name}}

> Generated at {{run.date}} | Status: **{{run.status}}**

### Devices Checked
{{hosts_table}}

### Key Findings (AI)
{{ai.summary}}

### Diagnostics
{{ai.diagnosis}}

### Masked CLI Transcript
\`\`\`text
{{raw_output}}
\`\`\`
`,
  },
  {
    id: 'tpl-ops-json',
    name: 'Structured JSON Audit Export',
    format: 'json',
    builtin: true,
    updatedAtMs: 0,
    content: `{
  "task": "{{task.name}}",
  "run_id": "{{run.id}}",
  "date": "{{run.date}}",
  "status": "{{run.status}}",
  "duration_ms": {{run.duration_ms}},
  "hosts": "{{host.summary}}"
}
`,
  },
];

export const DEFAULT_EMAIL_NOTIFY_CONFIG: EmailNotifyConfig = {
  enabled: false,
  smtpHost: '',
  smtpPort: 587,
  security: 'starttls',
  username: '',
  password: '',
  fromAddress: '',
  toAddresses: '',
  subjectPrefix: '[Atermio Patrol]',
};

export function createDefaultScheduledTask(name = 'Daily Health Patrol'): ScheduledTask {
  const now = Date.now();
  return {
    id: `sched-${now}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    enabled: true,
    targetSessionIds: ['local'],
    schedule: {
      kind: 'daily',
      cronExpr: '0 9 * * *',
      intervalMinutes: 60,
      timeOfDay: '09:00',
      weekdays: [1, 2, 3, 4, 5],
      runAtIso: null,
    },
    missedRunPolicy: 'skip',
    timeoutMs: 60_000,
    command: 'hostname',
    precheckCommand: null,
    riskLevel: 'safe',
    allowUnattendedHighRisk: false,
    authorizationHash: null,
    maxRuns: null,
    runCount: 0,
    expiresAtMs: null,
    mcpTriggerable: false,
    output: {
      saveRawLog: true,
      templateId: 'tpl-linux-patrol',
      enableAiSummary: false,
      aiPromptExtra: null,
      reportDir: null,
    },
    onFailure: {
      aiPolicy: 'diagnose_only',
      maxDiagSteps: 0, // 0 = unlimited read-only steps
      allowlistedRemediations: [],
      cooldownMinutes: 60,
    },
    notify: {
      desktop: 'on_failure',
      email: 'never',
      emailRecipients: null,
    },
    lastRunAtMs: null,
    lastStatus: null,
    lastRemediationAtMs: null,
    createdAtMs: now,
    updatedAtMs: now,
  };
}

export function getScheduledTasks(): ScheduledTask[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SCHEDULED_TASKS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((t) => t && typeof t === 'object' && typeof t.id === 'string');
    }
  } catch (err) {
    reportNonFatalError('scheduledTasks', err);
  }
  return [];
}

export function saveScheduledTasks(tasks: ScheduledTask[]): void {
  try {
    localStorage.setItem(STORAGE_KEY_SCHEDULED_TASKS, JSON.stringify(tasks));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(SCHEDULER_UPDATED_EVENT));
    }
  } catch (err) {
    reportNonFatalError('scheduledTasks', err);
  }
}

export function getReportTemplates(): ReportTemplate[] {
  const custom: ReportTemplate[] = [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY_REPORT_TEMPLATES);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === 'object' && typeof item.id === 'string' && !item.builtin) {
            custom.push(item as ReportTemplate);
          }
        }
      }
    }
  } catch (err) {
    reportNonFatalError('scheduledTasks', err);
  }
  return [...BUILTIN_REPORT_TEMPLATES, ...custom];
}

export function saveCustomReportTemplates(templates: ReportTemplate[]): void {
  try {
    const customOnly = templates.filter((t) => !t.builtin);
    localStorage.setItem(STORAGE_KEY_REPORT_TEMPLATES, JSON.stringify(customOnly));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(SCHEDULER_UPDATED_EVENT));
    }
  } catch (err) {
    reportNonFatalError('scheduledTasks', err);
  }
}

export function getEmailNotifyConfig(includeSecret = true): EmailNotifyConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_EMAIL_NOTIFY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const rawPwd = typeof parsed.password === 'string' ? parsed.password : '';
        let pwd = '';
        if (includeSecret && rawPwd) {
          if (rawPwd.startsWith(ENC_V2_PREFIX) && getCachedDecryptedSecret(rawPwd) === undefined) {
            pwd = '';
          } else {
            pwd = decryptSecret(rawPwd);
          }
        }
        return {
          enabled: Boolean(parsed.enabled),
          smtpHost: String(parsed.smtpHost || ''),
          smtpPort:
            typeof parsed.smtpPort === 'number' && parsed.smtpPort > 0 && parsed.smtpPort <= 65535
              ? Math.floor(parsed.smtpPort)
              : 587,
          security:
            parsed.security === 'tls' || parsed.security === 'none' ? parsed.security : 'starttls',
          username: String(parsed.username || ''),
          password: pwd,
          fromAddress: String(parsed.fromAddress || ''),
          toAddresses: String(parsed.toAddresses || ''),
          subjectPrefix: String(parsed.subjectPrefix || '[Atermio Patrol]'),
        };
      }
    }
  } catch (err) {
    reportNonFatalError('scheduledTasks', err);
  }
  return { ...DEFAULT_EMAIL_NOTIFY_CONFIG };
}

export function saveEmailNotifyConfig(config: EmailNotifyConfig): void {
  try {
    let storedPwd = config.password ? encryptSecret(config.password) : '';
    if (!config.password && !isVaultHydrated()) {
      try {
        const prevRaw = localStorage.getItem(STORAGE_KEY_EMAIL_NOTIFY);
        if (prevRaw) {
          const prevParsed = JSON.parse(prevRaw);
          if (
            typeof prevParsed?.password === 'string' &&
            prevParsed.password.startsWith(ENC_V2_PREFIX)
          ) {
            storedPwd = prevParsed.password;
          }
        }
      } catch (err) {
        reportNonFatalError('scheduledTasks', err);
      }
    }
    localStorage.setItem(
      STORAGE_KEY_EMAIL_NOTIFY,
      JSON.stringify({ ...config, password: storedPwd })
    );
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(SCHEDULER_UPDATED_EVENT));
    }
  } catch (err) {
    reportNonFatalError('scheduledTasks', err);
  }
}
