import { useEffect, useRef } from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { ignoreNonFatal } from '../utils/errorHandling';

export interface UseTauriEventOptions {
  /** When false, suspends subscription and cleans up any active listener. Default: true */
  enabled?: boolean;
  /** Diagnostic scope tag passed to non-fatal error reporting. */
  scope?: string;
}

/**
 * Race-free Tauri event listener hook.
 * Guarantees that if the component unmounts or dependencies change before the async
 * `listen()` Promise resolves, the late-arriving `unlisten` function is invoked immediately
 * and the handler is never called after disposal.
 */
export function useTauriEvent<T>(
  eventName: string | null | undefined,
  handler: (payload: T) => void,
  options?: UseTauriEventOptions
): void {
  const enabled = options?.enabled ?? true;
  const scope = options?.scope ?? 'useTauriEvent';
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!enabled || !eventName) return;
    let disposed = false;
    let unlisten: UnlistenFn | null = null;

    listen<T>(eventName, (event) => {
      if (disposed) return;
      handlerRef.current(event.payload);
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(ignoreNonFatal(scope));

    return () => {
      disposed = true;
      if (unlisten) {
        const fn = unlisten;
        unlisten = null;
        fn();
      }
    };
  }, [eventName, enabled, scope]);
}

export interface SafeTauriListenerBag {
  /** Registers an async Tauri listener; automatically unlistens immediately if disposed early. */
  add: <T>(eventName: string, handler: (payload: T) => void) => Promise<void>;
  /** Returns true once `dispose()` has been called. */
  isDisposed: () => boolean;
  /** Disposes all registered (and any still-pending) listeners cleanly. */
  dispose: () => void;
}

/**
 * Imperative race-free listener container for multi-event async setup routines
 * (e.g. PTY/VNC/Toolbox lifecycle hooks).
 */
export function createSafeTauriListenerBag(scope = 'TauriListenerBag'): SafeTauriListenerBag {
  let disposed = false;
  const unlisteners: UnlistenFn[] = [];

  return {
    add: async <T,>(eventName: string, handler: (payload: T) => void): Promise<void> => {
      if (disposed) return;
      try {
        const fn = await listen<T>(eventName, (event) => {
          if (disposed) return;
          handler(event.payload);
        });
        if (disposed) {
          fn();
        } else {
          unlisteners.push(fn);
        }
      } catch (err) {
        ignoreNonFatal(scope)(err);
      }
    },
    isDisposed: () => disposed,
    dispose: () => {
      disposed = true;
      while (unlisteners.length > 0) {
        const fn = unlisteners.pop();
        try {
          fn?.();
        } catch (err) {
          ignoreNonFatal(scope)(err);
        }
      }
    },
  };
}
