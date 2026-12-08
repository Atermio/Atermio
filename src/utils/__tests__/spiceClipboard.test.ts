import { describe, expect, it, vi } from 'vitest';
import {
  buildClientAgentCapabilitiesMask,
  SpiceClipboardController,
  VD_AGENT_ANNOUNCE_CAPABILITIES,
  VD_AGENT_CAP_CLIPBOARD,
  VD_AGENT_CAP_CLIPBOARD_BY_DEMAND,
  VD_AGENT_CAP_CLIPBOARD_SELECTION,
  VD_AGENT_CAP_GUEST_LINEEND_CRLF,
  VD_AGENT_CAP_GUEST_LINEEND_LF,
  VD_AGENT_CAP_MAX_CLIPBOARD,
  VD_AGENT_CLIPBOARD,
  VD_AGENT_CLIPBOARD_GRAB,
  VD_AGENT_CLIPBOARD_NONE,
  VD_AGENT_CLIPBOARD_REQUEST,
  VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD,
  VD_AGENT_CLIPBOARD_SELECTION_PRIMARY,
  VD_AGENT_CLIPBOARD_UTF8_TEXT,
  VD_AGENT_MAX_CLIPBOARD,
  VD_AGENT_PROTOCOL,
  VDAgentMessageAssembler,
} from '../spiceClipboard';

function wrapVDAgentFrame(type: number, payload: Uint8Array): Uint8Array {
  const buf = new Uint8Array(20 + payload.byteLength);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, VD_AGENT_PROTOCOL, true);
  dv.setUint32(4, type, true);
  dv.setUint32(8, 0, true);
  dv.setUint32(12, 0, true);
  dv.setUint32(16, payload.byteLength, true);
  buf.set(payload, 20);
  return buf;
}

function makeCapsPayload(request: number, caps: number): Uint8Array {
  const buf = new Uint8Array(8);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, request, true);
  dv.setUint32(4, caps, true);
  return buf;
}

describe('SPICE VDAgent clipboard protocol & multi-chunk reassembly', () => {
  it('reassembles multi-chunk SPICE_MSG_MAIN_AGENT_DATA frames exceeding 2048 bytes and partial headers', () => {
    const assembler = new VDAgentMessageAssembler();
    const bigText = '中文SPICE剪贴板长文本测试_'.repeat(300); // > 9 KB UTF-8
    const encoded = new TextEncoder().encode(bigText);

    const clipPayload = new Uint8Array(8 + encoded.byteLength);
    const dv = new DataView(clipPayload.buffer);
    dv.setUint8(0, VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD);
    dv.setUint32(4, VD_AGENT_CLIPBOARD_UTF8_TEXT, true);
    clipPayload.set(encoded, 8);

    const frame = wrapVDAgentFrame(VD_AGENT_CLIPBOARD, clipPayload);

    // Split into arbitrary chunks: 7-byte partial header, then 2048-byte SPICE wire chunks
    const emitted = [];
    emitted.push(...assembler.pushChunk(frame.subarray(0, 7)));
    expect(emitted).toHaveLength(0);
    for (let off = 7; off < frame.byteLength; off += 2048) {
      emitted.push(...assembler.pushChunk(frame.subarray(off, Math.min(off + 2048, frame.byteLength))));
    }

    expect(emitted).toHaveLength(1);
    expect(emitted[0].type).toBe(VD_AGENT_CLIPBOARD);
    expect(emitted[0].size).toBe(clipPayload.byteLength);
    const decoded = new TextDecoder('utf-8').decode(emitted[0].payload.subarray(8));
    expect(decoded).toBe(bigText);
  });

  it('negotiates bidirectional UTF-8 clipboard with Linux spice-vdagent (LF, selection-aware, on-demand)', () => {
    const sent: Array<{ type: number; payload: Uint8Array }> = [];
    const sendCapabilitiesReply = vi.fn();
    const onRemoteClipboardText = vi.fn();

    const ctrl = new SpiceClipboardController({
      sendAgentMessage: (type, payload) => sent.push({ type, payload }),
      sendCapabilitiesReply,
      onRemoteClipboardText,
    });

    // Verify client advertises modern clipboard capabilities
    const clientCaps = buildClientAgentCapabilitiesMask();
    expect(clientCaps & (1 << VD_AGENT_CAP_CLIPBOARD_BY_DEMAND)).not.toBe(0);
    expect(clientCaps & (1 << VD_AGENT_CAP_CLIPBOARD_SELECTION)).not.toBe(0);
    expect(clientCaps & (1 << VD_AGENT_CAP_MAX_CLIPBOARD)).not.toBe(0);

    // 1. Guest Linux spice-vdagent announces capabilities with request=1
    const linuxGuestCaps =
      (1 << VD_AGENT_CAP_CLIPBOARD_BY_DEMAND) |
      (1 << VD_AGENT_CAP_CLIPBOARD_SELECTION) |
      (1 << VD_AGENT_CAP_GUEST_LINEEND_LF) |
      (1 << VD_AGENT_CAP_MAX_CLIPBOARD);

    ctrl.handleAgentMessage({
      protocol: VD_AGENT_PROTOCOL,
      type: VD_AGENT_ANNOUNCE_CAPABILITIES,
      size: 8,
      payload: makeCapsPayload(1, linuxGuestCaps),
    });

    expect(ctrl.hasClipboardCapability()).toBe(true);
    expect(ctrl.getGuestLineEndMode()).toBe('lf');
    expect(sendCapabilitiesReply).toHaveBeenCalledTimes(1);
    expect(sent.some((m) => m.type === VD_AGENT_MAX_CLIPBOARD)).toBe(true);
    sent.length = 0;

    // 2. Guest grabs PRIMARY selection (highlight) -> must be ignored so host clipboard isn't clobbered
    const primaryGrab = new Uint8Array(8);
    new DataView(primaryGrab.buffer).setUint8(0, VD_AGENT_CLIPBOARD_SELECTION_PRIMARY);
    new DataView(primaryGrab.buffer).setUint32(4, VD_AGENT_CLIPBOARD_UTF8_TEXT, true);
    ctrl.handleAgentMessage({
      protocol: VD_AGENT_PROTOCOL,
      type: VD_AGENT_CLIPBOARD_GRAB,
      size: 8,
      payload: primaryGrab,
    });
    expect(sent).toHaveLength(0);

    // 3. Guest grabs CLIPBOARD selection with UTF8_TEXT -> client immediately requests UTF8_TEXT
    const clipGrab = new Uint8Array(8);
    new DataView(clipGrab.buffer).setUint8(0, VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD);
    new DataView(clipGrab.buffer).setUint32(4, VD_AGENT_CLIPBOARD_UTF8_TEXT, true);
    ctrl.handleAgentMessage({
      protocol: VD_AGENT_PROTOCOL,
      type: VD_AGENT_CLIPBOARD_GRAB,
      size: 8,
      payload: clipGrab,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe(VD_AGENT_CLIPBOARD_REQUEST);
    expect(new DataView(sent[0].payload.buffer).getUint32(4, true)).toBe(VD_AGENT_CLIPBOARD_UTF8_TEXT);
    sent.length = 0;

    // 4. Guest delivers UTF-8 Chinese text with trailing NUL -> decoded & delivered to host
    const guestTextBytes = new TextEncoder().encode('来自 Rocky VM 的中文文本\r\n第二行');
    const guestData = new Uint8Array(8 + guestTextBytes.byteLength + 1);
    new DataView(guestData.buffer).setUint8(0, VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD);
    new DataView(guestData.buffer).setUint32(4, VD_AGENT_CLIPBOARD_UTF8_TEXT, true);
    guestData.set(guestTextBytes, 8);
    guestData[guestData.byteLength - 1] = 0;
    ctrl.handleAgentMessage({
      protocol: VD_AGENT_PROTOCOL,
      type: VD_AGENT_CLIPBOARD,
      size: guestData.byteLength,
      payload: guestData,
    });
    expect(onRemoteClipboardText).toHaveBeenCalledWith('来自 Rocky VM 的中文文本\n第二行');

    // 5. Host copies new text -> client grabs -> guest requests -> client replies exact LF UTF-8 without trailing NUL
    expect(ctrl.setHostClipboardText('Windows 复制内容\r\n第二行')).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe(VD_AGENT_CLIPBOARD_GRAB);
    sent.length = 0;

    const reqUtf8 = new Uint8Array(8);
    new DataView(reqUtf8.buffer).setUint8(0, VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD);
    new DataView(reqUtf8.buffer).setUint32(4, VD_AGENT_CLIPBOARD_UTF8_TEXT, true);
    ctrl.handleAgentMessage({
      protocol: VD_AGENT_PROTOCOL,
      type: VD_AGENT_CLIPBOARD_REQUEST,
      size: 8,
      payload: reqUtf8,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe(VD_AGENT_CLIPBOARD);
    expect(new DataView(sent[0].payload.buffer).getUint32(4, true)).toBe(VD_AGENT_CLIPBOARD_UTF8_TEXT);
    const outPayload = sent[0].payload.subarray(8);
    expect(outPayload[outPayload.byteLength - 1]).not.toBe(0);
    expect(new TextDecoder('utf-8').decode(outPayload)).toBe('Windows 复制内容\n第二行');
    sent.length = 0;

    // 6. Guest requests unsupported format (PNG = 2) -> client replies VD_AGENT_CLIPBOARD_NONE so guest never hangs
    const reqPng = new Uint8Array(8);
    new DataView(reqPng.buffer).setUint8(0, VD_AGENT_CLIPBOARD_SELECTION_CLIPBOARD);
    new DataView(reqPng.buffer).setUint32(4, 2, true);
    ctrl.handleAgentMessage({
      protocol: VD_AGENT_PROTOCOL,
      type: VD_AGENT_CLIPBOARD_REQUEST,
      size: 8,
      payload: reqPng,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe(VD_AGENT_CLIPBOARD);
    expect(new DataView(sent[0].payload.buffer).getUint32(4, true)).toBe(VD_AGENT_CLIPBOARD_NONE);
  });

  it('converts LF to CRLF + NUL for Windows vdagent-win guests and supports legacy non-selection guests', () => {
    const sent: Array<{ type: number; payload: Uint8Array }> = [];
    const ctrl = new SpiceClipboardController({
      sendAgentMessage: (type, payload) => sent.push({ type, payload }),
      sendCapabilitiesReply: vi.fn(),
      onRemoteClipboardText: vi.fn(),
    });

    // Windows vdagent-win advertising CRLF line endings + selection
    ctrl.handleAgentMessage({
      protocol: VD_AGENT_PROTOCOL,
      type: VD_AGENT_ANNOUNCE_CAPABILITIES,
      size: 8,
      payload: makeCapsPayload(
        0,
        (1 << VD_AGENT_CAP_CLIPBOARD_BY_DEMAND) |
          (1 << VD_AGENT_CAP_CLIPBOARD_SELECTION) |
          (1 << VD_AGENT_CAP_GUEST_LINEEND_CRLF)
      ),
    });

    expect(ctrl.getGuestLineEndMode()).toBe('crlf');
    ctrl.setHostClipboardText('第一行\n第二行');
    sent.length = 0;

    const req = new Uint8Array(8);
    new DataView(req.buffer).setUint32(4, VD_AGENT_CLIPBOARD_UTF8_TEXT, true);
    ctrl.handleAgentMessage({
      protocol: VD_AGENT_PROTOCOL,
      type: VD_AGENT_CLIPBOARD_REQUEST,
      size: 8,
      payload: req,
    });

    expect(sent).toHaveLength(1);
    const bytes = sent[0].payload.subarray(8);
    expect(bytes[bytes.byteLength - 1]).toBe(0);
    expect(new TextDecoder('utf-8').decode(bytes.subarray(0, bytes.byteLength - 1))).toBe(
      '第一行\r\n第二行'
    );

    // Legacy non-selection guest (only VD_AGENT_CAP_CLIPBOARD)
    ctrl.reset();
    sent.length = 0;
    ctrl.handleAgentMessage({
      protocol: VD_AGENT_PROTOCOL,
      type: VD_AGENT_ANNOUNCE_CAPABILITIES,
      size: 8,
      payload: makeCapsPayload(0, 1 << VD_AGENT_CAP_CLIPBOARD),
    });
    expect(ctrl.setHostClipboardText('legacy ok')).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe(VD_AGENT_CLIPBOARD);
    // No 4-byte selection prefix: bytes 0..4 are clipType directly
    expect(new DataView(sent[0].payload.buffer).getUint32(0, true)).toBe(VD_AGENT_CLIPBOARD_UTF8_TEXT);
    expect(new TextDecoder('utf-8').decode(sent[0].payload.subarray(4))).toBe('legacy ok');
  });
});
