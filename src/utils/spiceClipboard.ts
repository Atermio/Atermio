/**
 * Clean-room SPICE VDAgent bidirectional clipboard controller & multi-chunk message reassembler.
 *
 * Upstream `@spice-project/spice-html5` defines `VD_AGENT_CLIPBOARD*` enum values but never
 * advertises clipboard capabilities, never handles clipboard grab/request/data messages, and
 * assumes incoming `SPICE_MSG_MAIN_AGENT_DATA` fits inside a single 2048-byte chunk.
 *
 * Implements the official `spice-protocol/spice/vd_agent.h` specification for both Linux
 * (`spice-vdagent`, LF text) and Windows (`vdagent-win`, CRLF + NUL text) guests.
 */

export const VD_AGENT_PROTOCOL = 1;
export const VD_AGENT_HEADER_SIZE = 20;
export const VD_AGENT_MAX_MESSAGE_BYTES = 16 * 1024 * 1024; // 16 MiB cap

export const VD_AGENT_REPLY = 3;
export const VD_AGENT_CLIPBOARD = 4;
export const VD_AGENT_ANNOUNCE_CAPABILITIES = 6;
export const VD_AGENT_CLIPBOARD_GRAB = 7;
export const VD_AGENT_CLIPBOARD_REQUEST = 8;
export const VD_AGENT_CLIPBOARD_RELEASE = 9;
export const VD_AGENT_MAX_CLIPBOARD = 14;

export const VD_AGENT_CAP_MOUSE_STATE = 0;
export const VD_AGENT_CAP_MONITORS_CONFIG = 1;
export const VD_AGENT_CAP_REPLY = 2;
export const VD_AGENT_CAP_CLIPBOARD = 3;
export const VD_AGENT_CAP_CLIPBOARD_BY_DEMAND = 5;
export const VD_AGENT_CAP_CLIPBOARD_SELECTION = 6;
export const VD_AGENT_CAP_GUEST_LINEEND_LF = 8;
export const VD_AGENT_CAP_GUEST_LINEEND_CRLF = 9;
export const VD_AGENT_CAP_MAX_CLIPBOARD = 10;

export const VD_AGENT_CLIPBOARD_NONE = 0;
export const VD_AGENT_CLIPBOARD_UTF8_TEXT = 1;

export const VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD = 0;
export const VD_AGENT_CLIPBOARD_SELECTION_PRIMARY = 1;
export const VD_AGENT_CLIPBOARD_SELECTION_SECONDARY = 2;

export interface AssembledVDAgentMessage {
  protocol: number;
  type: number;
  size: number;
  payload: Uint8Array;
}

export interface SpiceBinaryPayload {
  buffer_size(): number;
  to_buffer(a: ArrayBuffer, at?: number): void;
}

export function createRawAgentPayload(bytes: Uint8Array): SpiceBinaryPayload {
  return {
    buffer_size(): number {
      return bytes.byteLength;
    },
    to_buffer(a: ArrayBuffer, at = 0): void {
      if (bytes.byteLength > 0) {
        new Uint8Array(a, at, bytes.byteLength).set(bytes);
      }
    },
  };
}

/**
 * Capability bitmask announced by AITerminal to the guest `spice-vdagent`.
 * Advertises modern on-demand selection-aware clipboard, LF line-endings, and max clipboard size
 * alongside standard mouse state / monitors config / reply capabilities.
 */
export function buildClientAgentCapabilitiesMask(): number {
  return (
    (1 << VD_AGENT_CAP_MOUSE_STATE) |
    (1 << VD_AGENT_CAP_MONITORS_CONFIG) |
    (1 << VD_AGENT_CAP_REPLY) |
    (1 << VD_AGENT_CAP_CLIPBOARD_BY_DEMAND) |
    (1 << VD_AGENT_CAP_CLIPBOARD_SELECTION) |
    (1 << VD_AGENT_CAP_GUEST_LINEEND_LF) |
    (1 << VD_AGENT_CAP_MAX_CLIPBOARD)
  );
}

export function normalizeLineEndingsLf(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function normalizeLineEndingsCrlf(text: string): string {
  return normalizeLineEndingsLf(text).replace(/\n/g, '\r\n');
}

function hasAgentCap(capsWords: number[], capBit: number): boolean {
  const wordIdx = capBit >>> 5;
  const bitIdx = capBit & 31;
  if (wordIdx >= capsWords.length) return false;
  return (capsWords[wordIdx] & (1 << bitIdx)) !== 0;
}

/**
 * Streaming reassembler for `SPICE_MSG_MAIN_AGENT_DATA` frames.
 * SPICE servers split VDAgent messages exceeding `VD_AGENT_MAX_DATA_SIZE` (2048 bytes) across
 * consecutive `SPICE_MSG_MAIN_AGENT_DATA` frames where only the first chunk carries the 20-byte
 * `VDAgentMessage` header.
 */
export class VDAgentMessageAssembler {
  private readonly headerBuf = new Uint8Array(VD_AGENT_HEADER_SIZE);
  private headerFilled = 0;
  private currentProtocol = 0;
  private currentType = 0;
  private currentSize = 0;
  private payloadBuf: Uint8Array | null = null;
  private payloadFilled = 0;
  private discardRemaining = 0;

  public reset(): void {
    this.headerFilled = 0;
    this.currentProtocol = 0;
    this.currentType = 0;
    this.currentSize = 0;
    this.payloadBuf = null;
    this.payloadFilled = 0;
    this.discardRemaining = 0;
  }

  public pushChunk(chunkInput: ArrayBuffer | Uint8Array): AssembledVDAgentMessage[] {
    const chunk =
      chunkInput instanceof Uint8Array
        ? chunkInput
        : new Uint8Array(chunkInput);
    const messages: AssembledVDAgentMessage[] = [];
    let offset = 0;

    while (offset < chunk.byteLength) {
      if (this.discardRemaining > 0) {
        const drop = Math.min(this.discardRemaining, chunk.byteLength - offset);
        this.discardRemaining -= drop;
        offset += drop;
        continue;
      }

      if (this.payloadBuf === null) {
        const needHeader = VD_AGENT_HEADER_SIZE - this.headerFilled;
        const take = Math.min(needHeader, chunk.byteLength - offset);
        this.headerBuf.set(chunk.subarray(offset, offset + take), this.headerFilled);
        this.headerFilled += take;
        offset += take;

        if (this.headerFilled < VD_AGENT_HEADER_SIZE) {
          break;
        }

        const dv = new DataView(this.headerBuf.buffer, this.headerBuf.byteOffset, VD_AGENT_HEADER_SIZE);
        const protocol = dv.getUint32(0, true);
        const type = dv.getUint32(4, true);
        // offset 8..16 is uint64 opaque (unused by clipboard/capabilities)
        const size = dv.getUint32(16, true);
        this.headerFilled = 0;

        if (protocol !== VD_AGENT_PROTOCOL || size > VD_AGENT_MAX_MESSAGE_BYTES) {
          // Resync safely if a corrupt or oversized frame arrives
          this.discardRemaining = size <= VD_AGENT_MAX_MESSAGE_BYTES ? size : 0;
          continue;
        }

        this.currentProtocol = protocol;
        this.currentType = type;
        this.currentSize = size;

        if (size === 0) {
          messages.push({
            protocol,
            type,
            size: 0,
            payload: new Uint8Array(0),
          });
          continue;
        }

        this.payloadBuf = new Uint8Array(size);
        this.payloadFilled = 0;
      }

      if (this.payloadBuf !== null) {
        const needPayload = this.currentSize - this.payloadFilled;
        const take = Math.min(needPayload, chunk.byteLength - offset);
        this.payloadBuf.set(chunk.subarray(offset, offset + take), this.payloadFilled);
        this.payloadFilled += take;
        offset += take;

        if (this.payloadFilled >= this.currentSize) {
          messages.push({
            protocol: this.currentProtocol,
            type: this.currentType,
            size: this.currentSize,
            payload: this.payloadBuf,
          });
          this.payloadBuf = null;
          this.payloadFilled = 0;
        }
      }
    }

    return messages;
  }
}

export interface SpiceClipboardSender {
  sendAgentMessage(type: number, payload: Uint8Array): void;
  sendCapabilitiesReply(): void;
  onRemoteClipboardText(text: string): void;
  onCapabilitiesUpdated?: () => void;
}

/**
 * Stateful bidirectional SPICE VDAgent clipboard manager.
 */
export class SpiceClipboardController {
  private readonly sender: SpiceClipboardSender;
  private readonly textEncoder = new TextEncoder();
  private readonly textDecoder = new TextDecoder('utf-8');

  private guestCapsAnnounced = false;
  private guestSupportsSelection = false;
  private guestSupportsByDemand = false;
  private guestSupportsLegacyClipboard = false;
  private guestLineEndCrlf = false;
  private guestSupportsMaxClipboard = false;
  private maxClipboardSent = false;
  private hostClipboardText = '';
  private pendingInitialGrab = false;

  constructor(sender: SpiceClipboardSender) {
    this.sender = sender;
  }

  public reset(): void {
    this.guestCapsAnnounced = false;
    this.guestSupportsSelection = false;
    this.guestSupportsByDemand = false;
    this.guestSupportsLegacyClipboard = false;
    this.guestLineEndCrlf = false;
    this.guestSupportsMaxClipboard = false;
    this.maxClipboardSent = false;
    this.pendingInitialGrab = false;
  }

  public hasClipboardCapability(): boolean {
    return this.guestSupportsByDemand || this.guestSupportsLegacyClipboard;
  }

  public isGuestCapsAnnounced(): boolean {
    return this.guestCapsAnnounced;
  }

  public getGuestLineEndMode(): 'crlf' | 'lf' {
    return this.guestLineEndCrlf ? 'crlf' : 'lf';
  }

  /**
   * Announces updated host clipboard text to the SPICE guest.
   * Returns `true` if the guest agent supports clipboard and a grab/data message was sent.
   */
  public setHostClipboardText(text: string): boolean {
    const normalized = normalizeLineEndingsLf(text);
    this.hostClipboardText = normalized;
    if (!normalized) {
      return false;
    }

    if (!this.guestCapsAnnounced) {
      // Queue grab until guest capability handshake completes
      this.pendingInitialGrab = true;
      return false;
    }

    if (this.guestSupportsByDemand) {
      this.sendClipboardGrab(VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD, [VD_AGENT_CLIPBOARD_UTF8_TEXT]);
      return true;
    }

    if (this.guestSupportsLegacyClipboard) {
      const encoded = this.encodeTextForGuest(normalized);
      this.sendClipboardData(
        VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD,
        VD_AGENT_CLIPBOARD_UTF8_TEXT,
        encoded
      );
      return true;
    }

    return false;
  }

  /**
   * Processes one reassembled VDAgent message.
   * Returns `true` if handled (capabilities, clipboard, or reply), `false` for other agent messages.
   */
  public handleAgentMessage(msg: AssembledVDAgentMessage): boolean {
    switch (msg.type) {
      case VD_AGENT_ANNOUNCE_CAPABILITIES:
        this.handleAnnounceCapabilities(msg.payload);
        return true;

      case VD_AGENT_CLIPBOARD_GRAB:
        this.handleClipboardGrab(msg.payload);
        return true;

      case VD_AGENT_CLIPBOARD_REQUEST:
        this.handleClipboardRequest(msg.payload);
        return true;

      case VD_AGENT_CLIPBOARD:
        this.handleClipboardData(msg.payload);
        return true;

      case VD_AGENT_CLIPBOARD_RELEASE:
      case VD_AGENT_REPLY:
        return true;

      default:
        return false;
    }
  }

  private handleAnnounceCapabilities(payload: Uint8Array): void {
    if (payload.byteLength < 8) return;
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const request = dv.getUint32(0, true);
    const numWords = Math.floor((payload.byteLength - 4) / 4);
    const capsWords: number[] = [];
    for (let i = 0; i < numWords; i++) {
      capsWords.push(dv.getUint32(4 + i * 4, true));
    }

    this.guestCapsAnnounced = true;
    this.guestSupportsLegacyClipboard = hasAgentCap(capsWords, VD_AGENT_CAP_CLIPBOARD);
    this.guestSupportsByDemand = hasAgentCap(capsWords, VD_AGENT_CAP_CLIPBOARD_BY_DEMAND);
    this.guestSupportsSelection = hasAgentCap(capsWords, VD_AGENT_CAP_CLIPBOARD_SELECTION);
    this.guestLineEndCrlf = hasAgentCap(capsWords, VD_AGENT_CAP_GUEST_LINEEND_CRLF);
    this.guestSupportsMaxClipboard = hasAgentCap(capsWords, VD_AGENT_CAP_MAX_CLIPBOARD);

    if (request !== 0) {
      this.sender.sendCapabilitiesReply();
    }

    if (this.guestSupportsMaxClipboard && !this.maxClipboardSent) {
      const maxBuf = new Uint8Array(4);
      new DataView(maxBuf.buffer).setInt32(0, VD_AGENT_MAX_MESSAGE_BYTES, true);
      this.sender.sendAgentMessage(VD_AGENT_MAX_CLIPBOARD, maxBuf);
      this.maxClipboardSent = true;
    }

    if (this.pendingInitialGrab && this.hostClipboardText) {
      this.pendingInitialGrab = false;
      this.setHostClipboardText(this.hostClipboardText);
    }

    this.sender.onCapabilitiesUpdated?.();
  }

  private handleClipboardGrab(payload: Uint8Array): void {
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    let offset = 0;
    let selection = VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD;
    if (this.guestSupportsSelection) {
      if (payload.byteLength < 4) return;
      selection = dv.getUint8(0);
      offset = 4;
    }

    // Only sync the primary CLIPBOARD selection (Ctrl+C / Edit->Copy), leaving X11 highlight PRIMARY untouched
    if (selection !== VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD) {
      return;
    }

    let hasUtf8Text = false;
    while (offset + 4 <= payload.byteLength) {
      const clipType = dv.getUint32(offset, true);
      if (clipType === VD_AGENT_CLIPBOARD_UTF8_TEXT) {
        hasUtf8Text = true;
        break;
      }
      offset += 4;
    }

    if (hasUtf8Text) {
      this.sendClipboardRequest(selection, VD_AGENT_CLIPBOARD_UTF8_TEXT);
    }
  }

  private handleClipboardRequest(payload: Uint8Array): void {
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    let offset = 0;
    let selection = VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD;
    if (this.guestSupportsSelection) {
      if (payload.byteLength < 8) return;
      selection = dv.getUint8(0);
      offset = 4;
    } else if (payload.byteLength < 4) {
      return;
    }

    const reqType = dv.getUint32(offset, true);
    if (
      selection === VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD &&
      reqType === VD_AGENT_CLIPBOARD_UTF8_TEXT &&
      this.hostClipboardText.length > 0
    ) {
      const encoded = this.encodeTextForGuest(this.hostClipboardText);
      this.sendClipboardData(selection, VD_AGENT_CLIPBOARD_UTF8_TEXT, encoded);
    } else {
      // Always respond with VD_AGENT_CLIPBOARD_NONE so guest apps never block waiting for a reply
      this.sendClipboardData(selection, VD_AGENT_CLIPBOARD_NONE, new Uint8Array(0));
    }
  }

  private handleClipboardData(payload: Uint8Array): void {
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    let offset = 0;
    let selection = VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD;
    if (this.guestSupportsSelection) {
      if (payload.byteLength < 8) return;
      selection = dv.getUint8(0);
      offset = 4;
    } else if (payload.byteLength < 4) {
      return;
    }

    const clipType = dv.getUint32(offset, true);
    offset += 4;

    if (
      selection !== VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD ||
      clipType !== VD_AGENT_CLIPBOARD_UTF8_TEXT
    ) {
      return;
    }

    let end = payload.byteLength;
    while (end > offset && payload[end - 1] === 0) {
      end--;
    }
    if (end <= offset) {
      return;
    }

    const decoded = normalizeLineEndingsLf(this.textDecoder.decode(payload.subarray(offset, end)));
    if (!decoded) return;

    this.hostClipboardText = decoded;
    this.sender.onRemoteClipboardText(decoded);
  }

  private encodeTextForGuest(lfText: string): Uint8Array {
    if (this.guestLineEndCrlf) {
      // Windows vdagent-win expects CRLF line endings and a trailing NUL terminator
      const utf8 = this.textEncoder.encode(normalizeLineEndingsCrlf(lfText));
      const withNul = new Uint8Array(utf8.byteLength + 1);
      withNul.set(utf8, 0);
      withNul[utf8.byteLength] = 0;
      return withNul;
    }
    // Linux spice-vdagent expects LF line endings without trailing NUL bytes
    return this.textEncoder.encode(normalizeLineEndingsLf(lfText));
  }

  private sendClipboardGrab(selection: number, types: number[]): void {
    const prefix = this.guestSupportsSelection ? 4 : 0;
    const out = new Uint8Array(prefix + types.length * 4);
    const dv = new DataView(out.buffer);
    if (this.guestSupportsSelection) {
      dv.setUint8(0, selection);
    }
    for (let i = 0; i < types.length; i++) {
      dv.setUint32(prefix + i * 4, types[i], true);
    }
    this.sender.sendAgentMessage(VD_AGENT_CLIPBOARD_GRAB, out);
  }

  private sendClipboardRequest(selection: number, clipType: number): void {
    const prefix = this.guestSupportsSelection ? 4 : 0;
    const out = new Uint8Array(prefix + 4);
    const dv = new DataView(out.buffer);
    if (this.guestSupportsSelection) {
      dv.setUint8(0, selection);
    }
    dv.setUint32(prefix, clipType, true);
    this.sender.sendAgentMessage(VD_AGENT_CLIPBOARD_REQUEST, out);
  }

  private sendClipboardData(selection: number, clipType: number, data: Uint8Array): void {
    const prefix = this.guestSupportsSelection ? 4 : 0;
    const out = new Uint8Array(prefix + 4 + data.byteLength);
    const dv = new DataView(out.buffer);
    if (this.guestSupportsSelection) {
      dv.setUint8(0, selection);
    }
    dv.setUint32(prefix, clipType, true);
    if (data.byteLength > 0) {
      out.set(data, prefix + 4);
    }
    this.sender.sendAgentMessage(VD_AGENT_CLIPBOARD, out);
  }
}
