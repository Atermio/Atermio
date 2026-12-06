import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { SshConfigUpdatedEvent } from '../types';
import {
  applySshConfigHostsSync,
  getSshConfigSyncSettings,
  SSH_CONFIG_DEFAULT_GROUP_ID,
} from '../utils/sshConfigSync';
import { getCloudSyncConfig, performSmartCloudSync } from '../utils/cloudSync';
import { ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';
import { useTauriEvent } from './useTauriEvent';

interface UseBackgroundSyncsOptions {
  cloudAutoSyncMinutes: number;
  onToolboxActiveCountChange: (count: number) => void;
}

/**
 * Manages background workspace services cleanly outside App.tsx:
 * - Syncs persisted close-to-tray preference and live Ops Toolbox server count
 * - Watches ~/.ssh/config updates and merges hosts into session storage
 * - Schedules periodic background Cloud Sync snapshots
 */
export function useBackgroundSyncs({
  cloudAutoSyncMinutes,
  onToolboxActiveCountChange,
}: UseBackgroundSyncsOptions): void {
  // Sync close-to-tray preference + initial Toolbox active server count on startup
  useEffect(() => {
    try {
      const savedCloseToTray = localStorage.getItem('aiterminal_close_to_tray');
      if (savedCloseToTray !== null) {
        invoke('set_close_to_tray', { enabled: savedCloseToTray !== 'false' }).catch(ignoreNonFatal('useBackgroundSyncs'));
      }
    } catch (nonFatalErr) {
      reportNonFatalError('useBackgroundSyncs', nonFatalErr);
    }
    let disposed = false;
    invoke<{ total_active: number }>('toolbox_get_summary')
      .then((s) => {
        if (!disposed && s && typeof s.total_active === 'number') {
          onToolboxActiveCountChange(s.total_active);
        }
      })
      .catch(ignoreNonFatal('useBackgroundSyncs'));
    return () => {
      disposed = true;
    };
  }, [onToolboxActiveCountChange]);

  useTauriEvent<{ total_active: number }>(
    'toolbox-summary-changed',
    (payload) => {
      if (payload && typeof payload.total_active === 'number') {
        onToolboxActiveCountChange(payload.total_active);
      }
    },
    { scope: 'useBackgroundSyncs' }
  );

  // Live ~/.ssh/config background watcher initialization
  useEffect(() => {
    const settings = getSshConfigSyncSettings();
    if (!settings.enabled) return;
    invoke('set_ssh_config_watch', {
      enabled: true,
      customPath: settings.customPath.trim() ? settings.customPath.trim() : null,
    }).catch((err) => {
      console.warn('Failed to initialize ~/.ssh/config watcher:', err);
    });
  }, []);

  useTauriEvent<SshConfigUpdatedEvent>(
    'ssh-config-updated',
    (payload) => {
      const cur = getSshConfigSyncSettings();
      if (!cur.enabled || !payload) return;
      applySshConfigHostsSync(payload.hosts, {
        targetGroupId:
          cur.targetGroupId === SSH_CONFIG_DEFAULT_GROUP_ID ? undefined : cur.targetGroupId,
        importNew: cur.autoImportNew,
        sourceConfigPath: payload.configPath,
      });
    },
    { scope: 'useBackgroundSyncs' }
  );

  // Periodic background cloud sync scheduler
  useEffect(() => {
    if (!cloudAutoSyncMinutes || cloudAutoSyncMinutes <= 0) return;
    const intervalMs = Math.max(1, cloudAutoSyncMinutes) * 60 * 1000;
    const timer = window.setInterval(() => {
      const cfg = getCloudSyncConfig();
      if (!cfg.autoSyncIntervalMinutes || cfg.autoSyncIntervalMinutes <= 0) return;
      if (cfg.encryptSnapshot && (!cfg.syncPassword || cfg.syncPassword.trim().length < 6)) return;
      performSmartCloudSync(cfg).catch((err) => {
        console.warn('Scheduled cloud sync skipped:', err);
      });
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [cloudAutoSyncMinutes]);
}
