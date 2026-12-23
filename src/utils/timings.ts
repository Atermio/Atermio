/**
 * Centralized UI & terminal coordination timing constants (milliseconds).
 * Replaces scattered magic timeout numbers across canvas resize, TUI resync, and preference mirroring.
 */
export const UI_TIMINGS = {
  /** Initial mount-time FitAddon resize nudge after flex layout settles */
  CANVAS_MOUNT_RESIZE_MS: 30,
  /** Debounce window for ResizeObserver geometry updates on xterm.js canvases */
  CANVAS_RESIZE_DEBOUNCE_MS: 65,
  /** Post-mount authoritative VtGrid resync delay for full-screen primary TUIs (e.g. top) */
  FULLSCREEN_RESYNC_MOUNT_MS: 350,
  /** Post-resize SIGWINCH settle delay before authoritative VtGrid resync */
  FULLSCREEN_RESYNC_RESIZE_MS: 240,
  /** Rapid overflow self-heal resync when a live chunk spills past historyBaseY */
  FULLSCREEN_RESYNC_OVERFLOW_MS: 120,
  /** Fast authoritative resync when returning to an inactive full-screen TUI tab */
  FULLSCREEN_RESYNC_TAB_RETURN_MS: 50,
  /** Debounce window for coalescing rapid preference updates into one atomic preferences.json write */
  PREFS_MIRROR_DEBOUNCE_MS: 450,
  /** Debounce window for coalescing rapid session/group edits into one atomic sessions.json write */
  SESSIONS_MIRROR_DEBOUNCE_MS: 450,
} as const;
