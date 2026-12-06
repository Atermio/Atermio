/**
 * Centralized UI z-index layering scale (aligned with AGENTS.md Section 2.3).
 * Prevents accidental click-through and guarantees dropdowns, modals, context menus,
 * toasts, and critical security/approval overlays stack deterministically.
 */
export const Z_INDEX = {
  stickyHeader: 20,
  floatingDock: 40,
  drawer: 45,
  modalBackdrop: 50,
  dropdown: 60,
  contextMenu: 70,
  toast: 80,
  criticalModal: 90,
} as const;
