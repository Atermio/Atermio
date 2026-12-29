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
  tooltip: 95,
} as const;

/**
 * Semantic 5-layer Tailwind z-index classes aligned with `Z_INDEX`.
 * All overlays, modals, popovers, and toasts must reference these static class tokens
 * instead of arbitrary magic values like `z-[99999]` or `z-[130]`.
 */
export const Z_LAYER = {
  STICKY: 'z-20',
  OVERLAY: 'z-40',
  MODAL: 'z-50',
  POPOVER: 'z-[70]',
  TOAST: 'z-[90]',
  TOOLTIP: 'z-[95]',
} as const;
