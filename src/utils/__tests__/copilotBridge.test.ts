// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  COPILOT_ASK_EVENT,
  registerCopilotAskReceiver,
  requestCopilotAsk,
  resetCopilotBridgeForTests,
  type CopilotAskPayload,
} from '../copilotBridge';
import type { AiAttachment } from '../../types';

const sampleShot: AiAttachment = {
  id: 'spice-shot-1',
  name: 'spice-127.0.0.1-1024x768.png',
  kind: 'image',
  content: 'data:image/png;base64,iVBORw0KGgo=',
  sizeBytes: 24,
  mimeType: 'image/png',
};

describe('copilotBridge', () => {
  afterEach(() => {
    resetCopilotBridgeForTests();
    vi.restoreAllMocks();
  });

  it('queues screenshot prefill payloads before lazy AiCopilotDrawer mounts and drains FIFO upon registration', () => {
    const windowListener = vi.fn();
    window.addEventListener(COPILOT_ASK_EVENT, windowListener);

    try {
      requestCopilotAsk({
        prompt: 'Inspect this SPICE screenshot',
        attachment: sampleShot,
        autoSend: false,
      });

      // App.tsx receives the event to open/mount the lazy Copilot drawer
      expect(windowListener).toHaveBeenCalledTimes(1);
      const detail = (windowListener.mock.calls[0][0] as CustomEvent).detail as CopilotAskPayload & {
        __handledByBridge?: boolean;
      };
      expect(detail.__handledByBridge).toBe(true);
      expect(detail.attachment?.id).toBe('spice-shot-1');

      // Later, once lazy AiCopilotDrawer finishes mounting and registers, queued payload drains immediately
      const received: CopilotAskPayload[] = [];
      const unregister = registerCopilotAskReceiver((p) => received.push(p));
      expect(received).toHaveLength(1);
      expect(received[0].prompt).toBe('Inspect this SPICE screenshot');
      expect(received[0].attachment?.name).toBe('spice-127.0.0.1-1024x768.png');

      // Re-registering does not replay already-drained items
      unregister();
      const second: CopilotAskPayload[] = [];
      const unregister2 = registerCopilotAskReceiver((p) => second.push(p));
      expect(second).toHaveLength(0);
      unregister2();
    } finally {
      window.removeEventListener(COPILOT_ASK_EVENT, windowListener);
    }
  });

  it('delivers immediately without duplication when AiCopilotDrawer is already mounted', () => {
    const received: CopilotAskPayload[] = [];
    const unregister = registerCopilotAskReceiver((p) => received.push(p));
    const legacyWindowGuard = vi.fn((ev: Event) => {
      const detail = (ev as CustomEvent).detail as { __handledByBridge?: boolean } | undefined;
      if (detail?.__handledByBridge) return;
      received.push(detail as CopilotAskPayload);
    });
    window.addEventListener(COPILOT_ASK_EVENT, legacyWindowGuard);

    try {
      requestCopilotAsk({
        prompt: 'Analyze screen',
        attachment: sampleShot,
        autoSend: false,
      });
      expect(received).toHaveLength(1);
      expect(received[0].prompt).toBe('Analyze screen');
      expect(legacyWindowGuard).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
      window.removeEventListener(COPILOT_ASK_EVENT, legacyWindowGuard);
    }
  });
});
