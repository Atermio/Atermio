import { invoke } from '@tauri-apps/api/core';
import { ignoreNonFatal } from './errorHandling';

export interface RemoteHookKeyPayload {
  session_id: string;
  protocol: string;
  vk: number;
  scan_code: number;
  extended: boolean;
  down: boolean;
  shift: boolean;
}

const DIGIT_SHIFT_KEYSYMS = [
  0x29, // )
  0x21, // !
  0x40, // @
  0x23, // #
  0x24, // $
  0x25, // %
  0x5e, // ^
  0x26, // &
  0x2a, // *
  0x28, // (
];

/**
 * Translates a Windows Virtual-Key code (VK_*) into an X11 keysym for VNC (RFB) and X11 forwarding.
 */
export function vkToX11Keysym(vk: number, shift: boolean): number | null {
  if (vk >= 0x41 && vk <= 0x5a) {
    return shift ? vk : vk + 32;
  }
  if (vk >= 0x30 && vk <= 0x39) {
    const idx = vk - 0x30;
    return shift ? DIGIT_SHIFT_KEYSYMS[idx] : vk;
  }
  if (vk >= 0x70 && vk <= 0x7b) {
    return 0xffbe + (vk - 0x70); // F1..F12
  }

  switch (vk) {
    case 0x5b:
      return 0xffeb; // Super_L (Left Win)
    case 0x5c:
      return 0xffec; // Super_R (Right Win)
    case 0x5d:
      return 0xff67; // Menu
    case 0x08:
      return 0xff08; // BackSpace
    case 0x09:
      return 0xff09; // Tab
    case 0x0d:
      return 0xff0d; // Return
    case 0x1b:
      return 0xff1b; // Escape
    case 0x20:
      return 0x0020; // Space
    case 0x21:
      return 0xff55; // Page_Up
    case 0x22:
      return 0xff56; // Page_Down
    case 0x23:
      return 0xff57; // End
    case 0x24:
      return 0xff50; // Home
    case 0x25:
      return 0xff51; // Left
    case 0x26:
      return 0xff52; // Up
    case 0x27:
      return 0xff53; // Right
    case 0x28:
      return 0xff54; // Down
    case 0x2d:
      return 0xff63; // Insert
    case 0x2e:
      return 0xffff; // Delete
    case 0x10:
    case 0xa0:
      return 0xffe1; // Shift_L
    case 0xa1:
      return 0xffe2; // Shift_R
    case 0x11:
    case 0xa2:
      return 0xffe3; // Control_L
    case 0xa3:
      return 0xffe4; // Control_R
    case 0x12:
    case 0xa4:
      return 0xffe9; // Alt_L
    case 0xa5:
      return 0xffea; // Alt_R
    case 0xba:
      return shift ? 0x3a : 0x3b; // : ;
    case 0xbb:
      return shift ? 0x2b : 0x3d; // + =
    case 0xbc:
      return shift ? 0x3c : 0x2c; // < ,
    case 0xbd:
      return shift ? 0x5f : 0x2d; // _ -
    case 0xbe:
      return shift ? 0x3e : 0x2e; // > .
    case 0xbf:
      return shift ? 0x3f : 0x2f; // ? /
    case 0xc0:
      return shift ? 0x7e : 0x60; // ~ `
    case 0xdb:
      return shift ? 0x7b : 0x5b; // { [
    case 0xdc:
      return shift ? 0x7c : 0x5c; // | \
    case 0xdd:
      return shift ? 0x7d : 0x5d; // } ]
    case 0xde:
      return shift ? 0x22 : 0x27; // " '
    default:
      return null;
  }
}

/**
 * Encodes an AT Set-1 hardware scan code into the 32-bit little-endian wire integer
 * expected by QEMU/SPICE `SPICE_MSGC_INPUTS_KEY_DOWN` and `SPICE_MSGC_INPUTS_KEY_UP`.
 *
 * Avoids the upstream `@spice-project/spice-html5` bug (`0xE0xx - 0x100`) that emits
 * a stray `0xDF` third byte on extended keys such as `LWin`, `Delete`, and arrows.
 */
export function encodeSpiceAtScancode(scanCode: number, extended: boolean, down: boolean): number {
  const sc = scanCode & 0x7f;
  if (sc === 0) return 0;
  if (extended) {
    return down ? (0xe0 | (sc << 8)) : (0x80e0 | (sc << 8));
  }
  return down ? sc : (sc | 0x80);
}

/**
 * Maps extended DOM `keyCode` values to exact AT Set-1 `(scanCode, extended)` pairs for SPICE.
 */
export function domExtendedKeyToSpiceScancode(
  keyCode: number
): { scanCode: number; extended: boolean } | null {
  switch (keyCode) {
    case 91:
      return { scanCode: 0x5b, extended: true }; // Left Win / Meta
    case 92:
      return { scanCode: 0x5c, extended: true }; // Right Win / Meta
    case 93:
      return { scanCode: 0x5d, extended: true }; // Context Menu
    case 33:
      return { scanCode: 0x49, extended: true }; // PageUp
    case 34:
      return { scanCode: 0x51, extended: true }; // PageDown
    case 35:
      return { scanCode: 0x4f, extended: true }; // End
    case 36:
      return { scanCode: 0x47, extended: true }; // Home
    case 37:
      return { scanCode: 0x4b, extended: true }; // ArrowLeft
    case 38:
      return { scanCode: 0x48, extended: true }; // ArrowUp
    case 39:
      return { scanCode: 0x4d, extended: true }; // ArrowRight
    case 40:
      return { scanCode: 0x50, extended: true }; // ArrowDown
    case 45:
      return { scanCode: 0x52, extended: true }; // Insert
    case 46:
      return { scanCode: 0x53, extended: true }; // Delete
    case 111:
      return { scanCode: 0x35, extended: true }; // NumpadDivide
    default:
      return null;
  }
}

/**
 * Arms or disarms the scoped Windows low-level Win-key capture hook for embedded VNC/SPICE/X11 canvases.
 * Safe no-op on macOS, Linux, and browser test environments.
 */
export function setRemoteKeyboardCapture(
  sessionId: string,
  protocol: 'vnc' | 'spice' | 'x11',
  active: boolean
): void {
  invoke('set_remote_keyboard_capture', { sessionId, protocol, active }).catch(
    ignoreNonFatal('remoteKeyboard')
  );
}

interface NavigatorKeyboardLock {
  lock?: (keyCodes?: string[]) => Promise<void>;
  unlock?: () => void;
}

/**
 * Best-effort Chromium/WebView2 Keyboard Lock API when entering fullscreen on remote desktops.
 */
export function lockBrowserKeyboardShortcuts(): void {
  try {
    const kb = (navigator as Navigator & { keyboard?: NavigatorKeyboardLock }).keyboard;
    if (kb && typeof kb.lock === 'function') {
      kb.lock(['MetaLeft', 'MetaRight', 'KeyR', 'KeyE', 'KeyD', 'KeyL', 'Tab']).catch(() => {});
    }
  } catch {
    // Ignore unsupported environments
  }
}

export function unlockBrowserKeyboardShortcuts(): void {
  try {
    const kb = (navigator as Navigator & { keyboard?: NavigatorKeyboardLock }).keyboard;
    if (kb && typeof kb.unlock === 'function') {
      kb.unlock();
    }
  } catch {
    // Ignore unsupported environments
  }
}
