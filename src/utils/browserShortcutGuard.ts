export interface BrowserShortcutKeyEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/**
 * Identifies browser-native DevTools / inspector shortcuts (`Ctrl+Shift+I/J`, `Cmd+Opt+I/J`, `F12`)
 * that should never open DevTools or leak stray control characters into xterm.js.
 */
export function isDevToolsShortcut(e: BrowserShortcutKeyEvent): boolean {
  const key = (e.key || '').toLowerCase();
  const code = e.code || '';

  if (key === 'f12' || code === 'F12') {
    return true;
  }

  // Windows / Linux: Ctrl+Shift+I / Ctrl+Shift+J
  if (e.ctrlKey && e.shiftKey && !e.altKey) {
    if (key === 'i' || code === 'KeyI' || key === 'j' || code === 'KeyJ') {
      return true;
    }
  }

  // macOS: Cmd+Option+I / Cmd+Option+J / Cmd+Option+C
  if (e.metaKey && e.altKey && !e.ctrlKey) {
    if (
      key === 'i' ||
      code === 'KeyI' ||
      key === 'j' ||
      code === 'KeyJ' ||
      key === 'c' ||
      code === 'KeyC'
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Returns true when a keyboard shortcut triggers unwanted browser-native chrome actions
 * (DevTools, Reload, Find bar, Print, Save Page, View Source, History/Downloads, Caret Browsing,
 * Browser Back/Forward, or Page Zoom) on Windows WebView2, macOS WKWebView, or Linux WebKitGTK.
 *
 * Registered in bubble phase so app-level handlers (FileManager Ctrl+S/Ctrl+F/F3, xterm.js
 * Ctrl+R/Ctrl+Shift+C/F5/F12, and VNC/X11 forwarding) always process the event first.
 */
export function isBlockedBrowserShortcut(e: BrowserShortcutKeyEvent): boolean {
  const key = (e.key || '').toLowerCase();
  const code = e.code || '';
  const mod = e.ctrlKey || e.metaKey;

  if (isDevToolsShortcut(e)) {
    return true;
  }

  // Ctrl+Shift+C (Inspect Element in Chromium/WebView2; xterm.js handles copy before bubble phase)
  if (e.ctrlKey && e.shiftKey && !e.altKey && (key === 'c' || code === 'KeyC')) {
    return true;
  }

  // Function keys reserved by browser chrome: F3 (Find), F5 (Reload), F7 (Caret Browsing)
  if (
    key === 'f3' ||
    code === 'F3' ||
    key === 'f5' ||
    code === 'F5' ||
    key === 'f7' ||
    code === 'F7'
  ) {
    return true;
  }

  // Hardware browser navigation keys
  if (
    key === 'browserback' ||
    key === 'browserforward' ||
    key === 'browserrefresh' ||
    key === 'browsersearch' ||
    key === 'browserfavorites' ||
    key === 'browserhome'
  ) {
    return true;
  }

  // Browser Back / Forward navigation (Alt+Left / Alt+Right, Cmd+[ / Cmd+])
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    if (key === 'arrowleft' || key === 'arrowright') {
      return true;
    }
  }
  if (e.metaKey && !e.ctrlKey && !e.altKey && (key === '[' || key === ']')) {
    return true;
  }

  // Ctrl/Cmd + browser chrome accelerators (never blocks Ctrl+C/V/X/A/Z/Y/L/E/D or Ctrl+Shift+A)
  if (mod && !e.altKey) {
    // Reload (Ctrl/Cmd+R, Ctrl/Cmd+Shift+R)
    if (key === 'r' || code === 'KeyR') return true;
    // Print (Ctrl/Cmd+P, Ctrl/Cmd+Shift+P)
    if (key === 'p' || code === 'KeyP') return true;
    // Save Page (Ctrl/Cmd+S)
    if (!e.shiftKey && (key === 's' || code === 'KeyS')) return true;
    // View Source (Ctrl/Cmd+U)
    if (!e.shiftKey && (key === 'u' || code === 'KeyU')) return true;
    // Browser Find & Find Next/Prev (Ctrl/Cmd+F, Ctrl/Cmd+G, Ctrl/Cmd+Shift+G)
    if (!e.shiftKey && (key === 'f' || code === 'KeyF')) return true;
    if (key === 'g' || code === 'KeyG') return true;
    // Browser History / Downloads / Open File (Ctrl/Cmd+H, Ctrl/Cmd+J, Ctrl/Cmd+O)
    if (!e.shiftKey && (key === 'h' || code === 'KeyH')) return true;
    if (!e.shiftKey && (key === 'j' || code === 'KeyJ')) return true;
    if (!e.shiftKey && (key === 'o' || code === 'KeyO')) return true;
    // Browser Zoom (Ctrl/Cmd + '+', '=', '-', '0')
    if (
      key === '+' ||
      key === '=' ||
      key === '-' ||
      key === '_' ||
      key === '0' ||
      code === 'Equal' ||
      code === 'Minus' ||
      code === 'Digit0' ||
      code === 'NumpadAdd' ||
      code === 'NumpadSubtract' ||
      code === 'Numpad0'
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Installs global cross-platform listeners that block browser-native shortcuts and Ctrl+Wheel
 * zoom without interfering with xterm.js, FileManager editor shortcuts, or remote desktop panes.
 */
export function installBrowserShortcutGuard(): () => void {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if (isBlockedBrowserShortcut(e)) {
      e.preventDefault();
    }
  };

  const onWheel = (e: WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
    }
  };

  // Bubble phase ensures component-level handlers (xterm.js, FileManager, VNC/X11) run first.
  window.addEventListener('keydown', onKeyDown, false);
  window.addEventListener('wheel', onWheel, { passive: false });

  return () => {
    window.removeEventListener('keydown', onKeyDown, false);
    window.removeEventListener('wheel', onWheel);
  };
}
