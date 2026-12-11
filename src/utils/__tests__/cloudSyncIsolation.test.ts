// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  getCloudSyncConfig,
  getDefaultCloudSyncConfig,
  saveCloudSyncConfig,
  switchCloudSyncBackend,
  toBackendPayloadConfig,
} from '../cloudSync';

describe('cloudSync per-provider configuration isolation', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('isolates WebDAV parameters from S3, Git, and Dropbox when switching providers', () => {
    let cfg = getDefaultCloudSyncConfig();
    cfg = {
      ...cfg,
      backendType: 'webdav',
      endpoint: 'https://dav.jianguoyun.com/dav/AITerminal',
      namespace: 'work-dav',
      authType: 'basic',
      username: 'alice@example.com',
      password: 'dav-secret-password',
      lastSyncedAt: 1700000000000,
      lastSyncedRevision: 'rev-dav-1',
    };

    // Switch to S3 — must start clean with no WebDAV bleed
    const s3Cfg = switchCloudSyncBackend(cfg, 's3');
    expect(s3Cfg.backendType).toBe('s3');
    expect(s3Cfg.endpoint).toBe('');
    expect(s3Cfg.username).toBe('');
    expect(s3Cfg.password).toBe('');
    expect(s3Cfg.namespace).toBe('default');
    expect(s3Cfg.lastSyncedAt).toBeUndefined();
    expect(s3Cfg.lastSyncedRevision).toBeUndefined();

    // Configure S3 and switch to Git — must start clean with no S3 or WebDAV bleed
    const s3Edited = {
      ...s3Cfg,
      endpoint: 'https://s3.us-west-2.amazonaws.com',
      s3Bucket: 'my-bucket',
      s3AccessKeyId: 'AKIA123',
      s3SecretAccessKey: 's3-secret',
    };
    const gitCfg = switchCloudSyncBackend(s3Edited, 'git');
    expect(gitCfg.endpoint).toBe('');
    expect(gitCfg.s3Bucket).toBe('');
    expect(gitCfg.s3AccessKeyId).toBe('');
    expect(gitCfg.s3SecretAccessKey).toBe('');
    expect(gitCfg.username).toBe('');

    // Switch back to WebDAV — original WebDAV settings and sync cursor must be preserved
    const backToDav = switchCloudSyncBackend(gitCfg, 'webdav');
    expect(backToDav.endpoint).toBe('https://dav.jianguoyun.com/dav/AITerminal');
    expect(backToDav.username).toBe('alice@example.com');
    expect(backToDav.password).toBe('dav-secret-password');
    expect(backToDav.namespace).toBe('work-dav');
    expect(backToDav.lastSyncedRevision).toBe('rev-dav-1');

    // Persist and reload from storage
    saveCloudSyncConfig(backToDav);
    const reloaded = getCloudSyncConfig();
    expect(reloaded.backendType).toBe('webdav');
    expect(reloaded.endpoint).toBe('https://dav.jianguoyun.com/dav/AITerminal');
    expect(reloaded.password).toBe('dav-secret-password');

    const reloadedS3 = switchCloudSyncBackend(reloaded, 's3');
    expect(reloadedS3.endpoint).toBe('https://s3.us-west-2.amazonaws.com');
    expect(reloadedS3.s3Bucket).toBe('my-bucket');
    expect(reloadedS3.s3SecretAccessKey).toBe('s3-secret');
  });

  it('migrates legacy flat config strictly into its own backend profile without polluting others', () => {
    localStorage.setItem(
      'aiterminal_cloud_sync_config',
      JSON.stringify({
        enabled: true,
        backendType: 'webdav',
        endpoint: 'https://legacy-dav.local/sync',
        namespace: 'legacy',
        authType: 'basic',
        username: 'legacy-user',
        password: 'legacy-password',
      })
    );

    const loaded = getCloudSyncConfig();
    expect(loaded.backendType).toBe('webdav');
    expect(loaded.endpoint).toBe('https://legacy-dav.local/sync');
    expect(loaded.username).toBe('legacy-user');

    const onedrive = switchCloudSyncBackend(loaded, 'onedrive');
    expect(onedrive.endpoint).toBe('');
    expect(onedrive.username).toBe('');
    expect(onedrive.password).toBe('');
    expect(onedrive.token).toBe('');
  });

  it('scopes backend payload fields strictly to the active backend type', () => {
    const dirty = {
      ...getDefaultCloudSyncConfig(),
      backendType: 'git' as const,
      endpoint: 'https://api.github.com',
      username: 'stale-webdav-user',
      password: 'stale-webdav-password',
      s3Bucket: 'stale-bucket',
      gitRepository: 'owner/repo',
      token: 'ghp_testtoken',
    };
    const payload = toBackendPayloadConfig(dirty);
    expect(payload.username).toBe('');
    expect(payload.password).toBe('');
    expect(payload.s3Bucket).toBe('');
    expect(payload.gitRepository).toBe('owner/repo');
    expect(payload.token).toBe('ghp_testtoken');
  });
});
