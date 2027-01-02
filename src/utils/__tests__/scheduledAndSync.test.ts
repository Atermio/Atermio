import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyPortablePreferences,
  collectPortablePreferences,
  mergePortablePreferences,
} from '../preferencesSync';
import { applyBackupData, collectCurrentBackupData, createBackupFile } from '../backup';
import { mergeCloudSnapshots } from '../cloudSync';
import {
  getHubCustomKbs,
  getHubCustomMcps,
  getHubCustomRecipes,
  getHubCustomSkills,
  saveHubCustomKbs,
  saveHubCustomMcps,
  saveHubCustomRecipes,
  saveHubCustomSkills,
} from '../hubStorage';
import {
  createDefaultScheduledTask,
  createScheduledTaskFromRecipe,
  getEmailNotifyConfig,
  getReportTemplates,
  getScheduledTasks,
  getSchedulerGlobalAllowlist,
  saveCustomReportTemplates,
  saveEmailNotifyConfig,
  saveScheduledTasks,
  saveSchedulerGlobalAllowlist,
} from '../scheduledTasks';

describe('Config persistence, backup, and cloud sync for recent & new features', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => {
          store.clear();
        },
      },
    });
  });

  it('syncs telemetryPrimaryIps and inboundMcpPolicy while preserving local bearer_token', () => {
    localStorage.setItem(
      'atermio_telemetry_primary_ips',
      JSON.stringify({ 'saved-1': '10.0.2.200' })
    );
    localStorage.setItem(
      'atermio_inbound_mcp_config',
      JSON.stringify({
        enabled: true,
        port: 17380,
        bearer_token: 'secret-local-token',
        require_auth: true,
        skip_approval: false,
        allow_gui_observe: true,
        allow_gui_control: true,
        gui_lease_minutes: 15,
      })
    );

    const collected = collectPortablePreferences();
    expect(collected.telemetryPrimaryIps).toEqual({ 'saved-1': '10.0.2.200' });
    expect(collected.inboundMcpPolicy).toEqual({
      enabled: true,
      port: 17380,
      require_auth: true,
      skip_approval: false,
      allow_gui_observe: true,
      allow_gui_control: true,
      gui_lease_minutes: 15,
    });
    expect(JSON.stringify(collected)).not.toContain('secret-local-token');

    // Simulate another machine applying synced preferences
    localStorage.clear();
    localStorage.setItem(
      'atermio_inbound_mcp_config',
      JSON.stringify({ enabled: false, port: 17380, bearer_token: 'machine-b-token' })
    );
    applyPortablePreferences(collected, 'merge', { skipMirrorWrite: true });

    const appliedMcp = JSON.parse(localStorage.getItem('atermio_inbound_mcp_config') || '{}');
    expect(appliedMcp.bearer_token).toBe('machine-b-token');
    expect(appliedMcp.allow_gui_observe).toBe(true);
    expect(appliedMcp.allow_gui_control).toBe(true);
    expect(appliedMcp.gui_lease_minutes).toBe(15);
    expect(JSON.parse(localStorage.getItem('atermio_telemetry_primary_ips') || '{}')).toEqual({
      'saved-1': '10.0.2.200',
    });

    const merged = mergePortablePreferences(
      { telemetryPrimaryIps: { a: '1.1.1.1' } },
      { telemetryPrimaryIps: { b: '2.2.2.2' } }
    );
    expect(merged.telemetryPrimaryIps).toEqual({ a: '1.1.1.1', b: '2.2.2.2' });
  });

  it('includes scheduledTasks, custom reportTemplates, and emailNotifyConfig in backup and strips SMTP password in plaintext', async () => {
    const task = createDefaultScheduledTask('Nightly Nginx Restart');
    task.command = 'systemctl restart nginx';
    saveScheduledTasks([task]);
    saveCustomReportTemplates([
      {
        id: 'tpl-custom-1',
        name: 'Team Daily Digest',
        format: 'markdown',
        builtin: false,
        content: '# {{task.name}}',
        updatedAtMs: 1700000000000,
      },
    ]);
    saveEmailNotifyConfig({
      enabled: true,
      smtpHost: 'smtp.example.com',
      smtpPort: 587,
      security: 'starttls',
      username: 'ops@example.com',
      password: 'smtp-super-secret-password',
      fromAddress: 'ops@example.com',
      toAddresses: 'admin@example.com',
      subjectPrefix: '[Ops]',
    });

    const dataWithSecrets = collectCurrentBackupData(true);
    expect(dataWithSecrets.scheduledTasks?.length).toBe(1);
    expect(dataWithSecrets.reportTemplates?.length).toBe(1);
    expect(dataWithSecrets.emailNotifyConfig?.password).toBe('smtp-super-secret-password');

    // Plaintext backup must scrub SMTP password
    const plainStr = await createBackupFile(dataWithSecrets);
    expect(plainStr).not.toContain('smtp-super-secret-password');

    // Restore onto fresh storage
    localStorage.clear();
    applyBackupData(dataWithSecrets, 'overwrite');
    expect(getScheduledTasks().map((t) => t.name)).toEqual(['Nightly Nginx Restart']);
    expect(getReportTemplates().some((tp) => tp.id === 'tpl-custom-1')).toBe(true);
    expect(getEmailNotifyConfig(true).smtpHost).toBe('smtp.example.com');
  });

  it('merges scheduled tasks and templates across cloud sync snapshots by updatedAtMs', () => {
    const tLocal = createDefaultScheduledTask('Patrol Local');
    tLocal.id = 'shared-id';
    tLocal.updatedAtMs = 2000;
    const tRemote = createDefaultScheduledTask('Patrol Remote');
    tRemote.id = 'shared-id';
    tRemote.updatedAtMs = 1000;
    const tRemoteOnly = createDefaultScheduledTask('Remote Only');
    tRemoteOnly.id = 'remote-only-id';

    const merged = mergeCloudSnapshots(
      { sessions: [], groups: [], snippets: [], scheduledTasks: [tLocal] },
      { sessions: [], groups: [], snippets: [], scheduledTasks: [tRemote, tRemoteOnly] }
    );
    expect(merged.scheduledTasks?.length).toBe(2);
    expect(merged.scheduledTasks?.find((t) => t.id === 'shared-id')?.name).toBe('Patrol Local');
    expect(merged.scheduledTasks?.find((t) => t.id === 'remote-only-id')?.name).toBe('Remote Only');
  });

  it('persists, backs up, scrubs secrets, and merges Hub custom skills, MCPs, recipes, and global allowlist', async () => {
    saveSchedulerGlobalAllowlist(['systemctl restart nginx', 'rm -f /var/log/nginx/*.log']);
    saveHubCustomSkills({
      'hub-skill-custom-1': {
        id: 'hub-skill-custom-1',
        name: 'Custom Audit',
        nameZh: '自定义巡检',
        slashCommand: '/custom-audit',
        description: 'Custom SOP',
        descriptionZh: '自定义 SOP',
        category: 'Custom',
        scope: 'linux',
        trust: 'private',
        author: 'Local',
        version: '1.0.0',
        tags: ['custom'],
        instructions: '### Check uptime',
      },
    });
    saveHubCustomMcps({
      'hub-mcp-custom-1': {
        id: 'hub-mcp-custom-1',
        name: 'Corp HTTP MCP',
        nameZh: '内网 HTTP MCP',
        description: 'Zero-dep HTTP',
        descriptionZh: '零依赖 HTTP',
        category: 'Custom',
        trust: 'private',
        author: 'Local',
        version: '1.0.0',
        runtime: 'http',
        transport: 'http',
        args: [],
        url: 'https://mcp.corp.local/mcp',
        headers: { Authorization: 'Bearer secret-hub-mcp-token', 'X-Env': 'prod' },
        envFields: [],
        permissions: [],
        tags: ['http'],
      },
    });
    saveHubCustomRecipes({
      'recipe-custom-1': {
        id: 'recipe-custom-1',
        name: 'Install Agent',
        nameZh: '安装探针',
        description: 'Deploy agent',
        descriptionZh: '部署探针',
        category: 'monitoring',
        trust: 'private',
        author: 'Local',
        version: '1.0.0',
        platforms: ['linux'],
        params: [],
        steps: [
          {
            id: 's1',
            title: 'Run',
            titleZh: '执行',
            risk: 'warning',
            commandTemplate: 'echo ok',
          },
        ],
        verifyCommand: 'systemctl is-active node_exporter',
        tags: ['agent'],
      },
    });
    saveHubCustomKbs({
      'hub-kb-custom-1': {
        id: 'hub-kb-custom-1',
        name: 'Ops SOP',
        nameZh: '运维排障手册',
        description: 'Internal SOP',
        descriptionZh: '内部 SOP',
        category: 'Custom',
        trust: 'private',
        author: 'Local',
        version: '1.0.0',
        filename: 'ops_sop.md',
        content: '# Ops SOP\n- Check logs',
        tags: ['sop'],
      },
    });

    const recipeTask = createScheduledTaskFromRecipe(getHubCustomRecipes()['recipe-custom-1'], true);
    expect(recipeTask.executionMode).toBe('command');
    expect(recipeTask.command).toBe('systemctl is-active node_exporter');

    const dataWithSecrets = collectCurrentBackupData(true);
    expect(dataWithSecrets.schedulerGlobalAllowlist).toEqual([
      'systemctl restart nginx',
      'rm -f /var/log/nginx/*.log',
    ]);
    expect(dataWithSecrets.hubSkillOverrides?.['hub-skill-custom-1']?.slashCommand).toBe(
      '/custom-audit'
    );
    expect(dataWithSecrets.hubMcpOverrides?.['hub-mcp-custom-1']?.headers?.Authorization).toBe(
      'Bearer secret-hub-mcp-token'
    );
    expect(dataWithSecrets.hubRecipeOverrides?.['recipe-custom-1']?.name).toBe('Install Agent');

    // Plaintext backup must scrub Authorization header secret while preserving non-secret headers
    const plainStr = await createBackupFile(dataWithSecrets);
    expect(plainStr).not.toContain('secret-hub-mcp-token');
    expect(plainStr).toContain('X-Env');

    // Restore onto fresh storage
    localStorage.clear();
    applyBackupData(dataWithSecrets, 'overwrite');
    expect(getSchedulerGlobalAllowlist()).toEqual([
      'systemctl restart nginx',
      'rm -f /var/log/nginx/*.log',
    ]);
    expect(getHubCustomSkills()['hub-skill-custom-1']?.nameZh).toBe('自定义巡检');
    expect(getHubCustomMcps()['hub-mcp-custom-1']?.url).toBe('https://mcp.corp.local/mcp');
    expect(getHubCustomRecipes()['recipe-custom-1']?.nameZh).toBe('安装探针');
    expect(getHubCustomKbs()['hub-kb-custom-1']?.filename).toBe('ops_sop.md');

    // Cloud snapshot merge combines overrides cleanly
    const merged = mergeCloudSnapshots(
      { sessions: [], groups: [], snippets: [], hubMcpOverrides: getHubCustomMcps() },
      {
        sessions: [],
        groups: [],
        snippets: [],
        hubRecipeOverrides: getHubCustomRecipes(),
        hubKbOverrides: getHubCustomKbs(),
      }
    );
    expect(merged.hubMcpOverrides?.['hub-mcp-custom-1']).toBeDefined();
    expect(merged.hubRecipeOverrides?.['recipe-custom-1']).toBeDefined();
    expect(merged.hubKbOverrides?.['hub-kb-custom-1']).toBeDefined();
  });
});
