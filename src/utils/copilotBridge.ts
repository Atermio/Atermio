import type { AiAttachment } from '../types';

export const COPILOT_ASK_EVENT = 'aiterminal-copilot-ask';

export interface CopilotAskPayload {
  prompt?: string;
  attachment?: AiAttachment;
  autoSend?: boolean;
}

type CopilotAskReceiver = (payload: CopilotAskPayload) => void;

let activeReceiver: CopilotAskReceiver | null = null;
const pendingPayloads: CopilotAskPayload[] = [];
const MAX_PENDING_PAYLOADS = 10;

/**
 * Queues or immediately delivers a Copilot prefill/ask request (such as "Screenshot & Ask AI")
 * and emits `aiterminal-copilot-ask` so `<App />` opens the lazy-loaded AI Copilot drawer.
 * Eliminates the race condition where events fired before `AiCopilotDrawer` finishes mounting
 * were silently dropped.
 */
export function requestCopilotAsk(payload: CopilotAskPayload): void {
  if (activeReceiver) {
    activeReceiver(payload);
  } else {
    if (pendingPayloads.length >= MAX_PENDING_PAYLOADS) {
      pendingPayloads.shift();
    }
    pendingPayloads.push(payload);
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(COPILOT_ASK_EVENT, {
        detail: {
          ...payload,
          __handledByBridge: true,
        },
      })
    );
  }
}

/**
 * Registers the mounted `AiCopilotDrawer` receiver and immediately drains any pending payloads
 * dispatched while the lazy-loaded drawer was mounting. Returns an unregister cleanup function.
 */
export function registerCopilotAskReceiver(receiver: CopilotAskReceiver): () => void {
  activeReceiver = receiver;
  if (pendingPayloads.length > 0) {
    const queued = pendingPayloads.splice(0, pendingPayloads.length);
    for (const item of queued) {
      receiver(item);
    }
  }
  return () => {
    if (activeReceiver === receiver) {
      activeReceiver = null;
    }
  };
}

/**
 * Test helper to reset module-level bridge state between isolated unit tests.
 */
export function resetCopilotBridgeForTests(): void {
  activeReceiver = null;
  pendingPayloads.length = 0;
}
