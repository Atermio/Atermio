import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { SshConfigUpdatedEvent } from '../types';
import {
  applySshConfigHostsSync,
  getSshConfigSyncSettings,
  SSH_CONFIG_DEFAULT_GROUP_ID,
} from '../utils/sshConfigSync';
import { getCloudSyncConfig, performSmartCloudSync } from '../utils/cloudSync';
import { ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';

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
  // Sync close-to-tray preference + Toolbox active server count on startup and live updates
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
    let unlisten: (() => void) | null = null;
    invoke<{ total_active: number }>('toolbox_get_summary')
      .then((s) => {
        if (!disposed && s && typeof s.total_active === 'number') {
          onToolboxActiveCountChange(s.total_active);
        }
      })
      .catch(ignoreNonFatal('useBackgroundSyncs'));
    listen<{ total_active: number }>('toolbox-summary-changed', (ev) => {
      if (!disposed && ev.payload && typeof ev.payload.total_active === 'number') {
        onToolboxActiveCountChange(ev.payload.total_active);
      }
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(ignoreNonFatal('useBackgroundSyncs'));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [onToolboxActiveCountChange]);

  // Live ~/.ssh/config background watcher and automatic sync handler
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    const initSshWatcher = async () => {
      const settings = getSshConfigSyncSettings();
      if (settings.enabled) {
        try {
          await invoke('set_ssh_config_watch', {
            enabled: true,
            customPath: settings.customPath.trim() ? settings.customPath.trim() : null,
          });
        } catch (err) {
          console.warn('Failed to initialize ~/.ssh/config watcher:', err);
        }
      }
      if (disposed) return;
      const fn = await listen<SshConfigUpdatedEvent>('ssh-config-updated', (event) => {
        if (disposed) return;
        const cur = getSshConfigSyncSettings();
        if (!cur.enabled) return;
        applySshConfigHostsSync(event.payload.hosts, {
          targetGroupId:
            cur.targetGroupId === SSH_CONFIG_DEFAULT_GROUP_ID ? undefined : cur.targetGroupId,
          importNew: cur.autoImportNew,
          sourceConfigPath: event.payload.configPath,
        });
      });
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    };
    initSshWatcher().catch(ignoreNonFatal('useBackgroundSyncs'));
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);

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
