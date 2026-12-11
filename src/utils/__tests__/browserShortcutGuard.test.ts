// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import {
  installBrowserShortcutGuard,
  isBlockedBrowserShortcut,
  isDevToolsShortcut,
  type BrowserShortcutKeyEvent,
} from '../browserShortcutGuard';

const keyEvt = (overrides: Partial<BrowserShortcutKeyEvent>): BrowserShortcutKeyEvent => ({
  key: '',
  code: '',
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...overrides,
});

describe('browserShortcutGuard', () => {
  it('blocks browser DevTools, reload, find, print, save, view source, and zoom shortcuts', () => {
    const blocked: BrowserShortcutKeyEvent[] = [
      keyEvt({ key: 'I', code: 'KeyI', ctrlKey: true, shiftKey: true }),
      keyEvt({ key: 'J', code: 'KeyJ', ctrlKey: true, shiftKey: true }),
      keyEvt({ key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true }),
      keyEvt({ key: 'i', code: 'KeyI', metaKey: true, altKey: true }),
      keyEvt({ key: 'F12', code: 'F12' }),
      keyEvt({ key: 'F5', code: 'F5' }),
      keyEvt({ key: 'F3', code: 'F3' }),
      keyEvt({ key: 'F7', code: 'F7' }),
      keyEvt({ key: 'r', code: 'KeyR', ctrlKey: true }),
      keyEvt({ key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true }),
      keyEvt({ key: 'p', code: 'KeyP', ctrlKey: true }),
      keyEvt({ key: 's', code: 'KeyS', ctrlKey: true }),
      keyEvt({ key: 'u', code: 'KeyU', ctrlKey: true }),
      keyEvt({ key: 'f', code: 'KeyF', ctrlKey: true }),
      keyEvt({ key: 'g', code: 'KeyG', ctrlKey: true }),
      keyEvt({ key: 'h', code: 'KeyH', ctrlKey: true }),
      keyEvt({ key: 'j', code: 'KeyJ', ctrlKey: true }),
      keyEvt({ key: 'o', code: 'KeyO', ctrlKey: true }),
      keyEvt({ key: '=', code: 'Equal', ctrlKey: true }),
      keyEvt({ key: '-', code: 'Minus', ctrlKey: true }),
      keyEvt({ key: '0', code: 'Digit0', ctrlKey: true }),
      keyEvt({ key: 'ArrowLeft', altKey: true }),
      keyEvt({ key: 'BrowserRefresh' }),
    ];

    for (const evt of blocked) {
      expect(isBlockedBrowserShortcut(evt)).toBe(true);
    }

    expect(isDevToolsShortcut(keyEvt({ key: 'I', code: 'KeyI', ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(isDevToolsShortcut(keyEvt({ key: 'F12', code: 'F12' }))).toBe(true);
    expect(isDevToolsShortcut(keyEvt({ key: 'i', code: 'KeyI', altKey: true }))).toBe(false);
  });

  it('preserves standard editing, app hotkeys, and terminal control keys', () => {
    const allowed: BrowserShortcutKeyEvent[] = [
      keyEvt({ key: 'c', code: 'KeyC', ctrlKey: true }),
      keyEvt({ key: 'v', code: 'KeyV', ctrlKey: true }),
      keyEvt({ key: 'x', code: 'KeyX', ctrlKey: true }),
      keyEvt({ key: 'a', code: 'KeyA', ctrlKey: true }),
      keyEvt({ key: 'z', code: 'KeyZ', ctrlKey: true }),
      keyEvt({ key: 'y', code: 'KeyY', ctrlKey: true }),
      keyEvt({ key: 'A', code: 'KeyA', ctrlKey: true, shiftKey: true }),
      keyEvt({ key: 'i', code: 'KeyI', altKey: true }),
      keyEvt({ key: '1', code: 'Digit1', altKey: true }),
      keyEvt({ key: 'l', code: 'KeyL', ctrlKey: true }),
      keyEvt({ key: 'e', code: 'KeyE', ctrlKey: true }),
      keyEvt({ key: 'd', code: 'KeyD', ctrlKey: true }),
      keyEvt({ key: 'End', shiftKey: true }),
    ];

    for (const evt of allowed) {
      expect(isBlockedBrowserShortcut(evt)).toBe(false);
    }
  });

  it('prevents default on window keydown without stopping propagation to children', () => {
    const uninstall = installBrowserShortcutGuard();
    try {
      const ev = new KeyboardEvent('keydown', {
        key: 'I',
        code: 'KeyI',
        ctrlKey: true,
        shiftKey: true,
        cancelable: true,
      });
      window.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);

      const allowedEv = new KeyboardEvent('keydown', {
        key: 'A',
        code: 'KeyA',
        ctrlKey: true,
        shiftKey: true,
        cancelable: true,
      });
      window.dispatchEvent(allowedEv);
      expect(allowedEv.defaultPrevented).toBe(false);
    } finally {
      uninstall();
    }
  });
});
