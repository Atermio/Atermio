import { useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  SESSIONS_STORAGE_SYNCED_EVENT,
  initSessionsDiskMirror,
  scheduleSessionsMirrorSync,
} from '../utils/sessionStorage';
import {
  initPreferencesDiskMirror,
  schedulePreferencesMirrorSync,
} from '../utils/preferencesSync';
import {
  AI_CONFIG_STORAGE_SYNCED_EVENT,
  initAiConfigDiskMirror,
  scheduleAiConfigMirrorSync,
} from '../utils/aiProviders';
import { PINNED_SNIPPETS_UPDATED_EVENT } from '../utils/pinnedSnippets';
import { GHOST_SOURCES_UPDATED_EVENT } from '../utils/ghostTemplates';
import { STRUCTURED_CARD_PREFS_EVENT } from '../utils/structuredOutput';
import { TERMINAL_PREFS_UPDATED_EVENT } from '../utils/terminalProgressBar';

interface UseStorageMirrorsOptions {
  themeId: string;
  lang: string;
  langPreference?: string;
  onSessionsReloaded: () => void;
  onAiConfigReloaded?: () => void;
}

/**
 * Coordinates cold-start hydration & live continuous disk mirroring for
 * `<active_data_dir>/sessions.json`, `preferences.json`, and `ai_config.json`,
 * as well as keeping the native OS tray menu language synchronized.
 */
export function useStorageMirrors({
  themeId,
  lang,
  langPreference,
  onSessionsReloaded,
  onAiConfigReloaded,
}: UseStorageMirrorsOptions): void {
  const prefsMirrorReadyRef = useRef(false);
  const onSessionsReloadedRef = useRef(onSessionsReloaded);
  onSessionsReloadedRef.current = onSessionsReloaded;
  const onAiConfigReloadedRef = useRef(onAiConfigReloaded);
  onAiConfigReloadedRef.current = onAiConfigReloaded;

  // Keep native system tray menu language synchronized with frontend UI language
  useEffect(() => {
    invoke('set_tray_language', { language: lang }).catch((err) => {
      console.debug('[StorageMirrors] Skipping tray language sync:', err);
    });
  }, [lang]);

  // Startup hydration + live mutation listeners for sessions.json & preferences.json
  useEffect(() => {
    let active = true;
    void initSessionsDiskMirror().then((hydrated) => {
      if (active && hydrated) {
        onSessionsReloadedRef.current();
      }
    });
    void initPreferencesDiskMirror().finally(() => {
      if (active) prefsMirrorReadyRef.current = true;
    });
    void initAiConfigDiskMirror().then((hydrated) => {
      if (active && hydrated) {
        onAiConfigReloadedRef.current?.();
      }
    });

    const onPrefsMutated = () => {
      schedulePreferencesMirrorSync();
    };
    const onBackupImported = () => {
      schedulePreferencesMirrorSync();
      scheduleSessionsMirrorSync();
      scheduleAiConfigMirrorSync();
    };
    const onSessionsReloadedEvent = () => {
      onSessionsReloadedRef.current();
    };
    const onAiConfigReloadedEvent = () => {
      onAiConfigReloadedRef.current?.();
    };

    const prefEvents = [
      STRUCTURED_CARD_PREFS_EVENT,
      TERMINAL_PREFS_UPDATED_EVENT,
      PINNED_SNIPPETS_UPDATED_EVENT,
      GHOST_SOURCES_UPDATED_EVENT,
      'atermio_approval_mode_changed',
      'atermio_ghost_list_auto_changed',
    ];
    for (const ev of prefEvents) {
      window.addEventListener(ev, onPrefsMutated);
    }
    window.addEventListener('atermio_backup_imported', onBackupImported);
    window.addEventListener(SESSIONS_STORAGE_SYNCED_EVENT, onSessionsReloadedEvent);
    window.addEventListener(AI_CONFIG_STORAGE_SYNCED_EVENT, onAiConfigReloadedEvent);

    return () => {
      active = false;
      for (const ev of prefEvents) {
        window.removeEventListener(ev, onPrefsMutated);
      }
      window.removeEventListener('atermio_backup_imported', onBackupImported);
      window.removeEventListener(SESSIONS_STORAGE_SYNCED_EVENT, onSessionsReloadedEvent);
      window.removeEventListener(AI_CONFIG_STORAGE_SYNCED_EVENT, onAiConfigReloadedEvent);
    };
  }, []);

  useEffect(() => {
    if (!prefsMirrorReadyRef.current) return;
    schedulePreferencesMirrorSync();
  }, [themeId, lang, langPreference]);
}
