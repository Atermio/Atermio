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
import { PINNED_SNIPPETS_UPDATED_EVENT } from '../utils/pinnedSnippets';
import { GHOST_SOURCES_UPDATED_EVENT } from '../utils/ghostTemplates';
import { STRUCTURED_CARD_PREFS_EVENT } from '../utils/structuredOutput';
import { TERMINAL_PREFS_UPDATED_EVENT } from '../utils/terminalProgressBar';

interface UseStorageMirrorsOptions {
  themeId: string;
  lang: string;
  onSessionsReloaded: () => void;
}

/**
 * Coordinates cold-start hydration & live continuous disk mirroring for both
 * `<active_data_dir>/sessions.json` and `<active_data_dir>/preferences.json`,
 * as well as keeping the native OS tray menu language synchronized.
 */
export function useStorageMirrors({
  themeId,
  lang,
  onSessionsReloaded,
}: UseStorageMirrorsOptions): void {
  const prefsMirrorReadyRef = useRef(false);
  const onSessionsReloadedRef = useRef(onSessionsReloaded);
  onSessionsReloadedRef.current = onSessionsReloaded;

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

    const onPrefsMutated = () => {
      schedulePreferencesMirrorSync();
    };
    const onBackupImported = () => {
      schedulePreferencesMirrorSync();
      scheduleSessionsMirrorSync();
    };
    const onSessionsReloadedEvent = () => {
      onSessionsReloadedRef.current();
    };

    const prefEvents = [
      STRUCTURED_CARD_PREFS_EVENT,
      TERMINAL_PREFS_UPDATED_EVENT,
      PINNED_SNIPPETS_UPDATED_EVENT,
      GHOST_SOURCES_UPDATED_EVENT,
      'aiterminal_approval_mode_changed',
      'aiterminal_ghost_list_auto_changed',
    ];
    for (const ev of prefEvents) {
      window.addEventListener(ev, onPrefsMutated);
    }
    window.addEventListener('aiterminal_backup_imported', onBackupImported);
    window.addEventListener(SESSIONS_STORAGE_SYNCED_EVENT, onSessionsReloadedEvent);

    return () => {
      active = false;
      for (const ev of prefEvents) {
        window.removeEventListener(ev, onPrefsMutated);
      }
      window.removeEventListener('aiterminal_backup_imported', onBackupImported);
      window.removeEventListener(SESSIONS_STORAGE_SYNCED_EVENT, onSessionsReloadedEvent);
    };
  }, []);

  useEffect(() => {
    if (!prefsMirrorReadyRef.current) return;
    schedulePreferencesMirrorSync();
  }, [themeId, lang]);
}
