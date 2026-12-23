import { Constants } from '@spice-project/spice-html5/src/enums.js';
import type { SpiceCursor } from '@spice-project/spice-html5/src/spicetype.js';

const MAX_SOURCE_CURSOR_DIM = 512;
const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

let crc32Table: Uint32Array | null = null;
let sharedCursorCanvas: HTMLCanvasElement | null = null;
let sharedScaleCanvas: HTMLCanvasElement | null = null;

export interface DecodedSpiceCursor {
  width: number;
  height: number;
  hotX: number;
  hotY: number;
  rgba: Uint8ClampedArray;
  isBlank: boolean;
}

function getCrc32Table(): Uint32Array {
  if (crc32Table) return crc32Table;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[n] = c;
  }
  crc32Table = table;
  return table;
}

function computeCrc32(bytes: Uint8Array, start: number, length: number): number {
  const table = getCrc32Table();
  let c = 0xffffffff;
  const end = start + length;
  for (let i = start; i < end; i++) {
    c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triplet >> 18) & 0x3f];
    out += BASE64_ALPHABET[(triplet >> 12) & 0x3f];
    out += has1 ? BASE64_ALPHABET[(triplet >> 6) & 0x3f] : '=';
    out += has2 ? BASE64_ALPHABET[triplet & 0x3f] : '=';
  }
  return out;
}

function writePngChunk(
  out: Uint8Array,
  offset: number,
  type: string,
  payload: Uint8Array
): number {
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  dv.setUint32(offset, payload.length, false);
  out[offset + 4] = type.charCodeAt(0);
  out[offset + 5] = type.charCodeAt(1);
  out[offset + 6] = type.charCodeAt(2);
  out[offset + 7] = type.charCodeAt(3);
  out.set(payload, offset + 8);
  const crc = computeCrc32(out, offset + 4, 4 + payload.length);
  dv.setUint32(offset + 8 + payload.length, crc, false);
  return offset + 12 + payload.length;
}

/**
 * Encodes an RGBA pixel buffer into a standards-compliant RFC 2083 / RFC 1951 PNG byte array.
 * Uses valid multi-block stored DEFLATE frames (little-endian LEN/NLEN, BFINAL=0x01 on the
 * final block, big-endian Adler-32 checksum) — avoiding all zlib corruption bugs in upstream
 * `spice-html5/src/png.js`.
 */
export function encodeRgbaToPngBytes(
  width: number,
  height: number,
  rgba: Uint8ClampedArray
): Uint8Array {
  const rowBytes = width * 4;
  const rawLen = height * (1 + rowBytes);
  const raw = new Uint8Array(rawLen);
  let s1 = 1;
  let s2 = 0;

  let dst = 0;
  for (let y = 0; y < height; y++) {
    // PNG filter type 0 (None)
    raw[dst++] = 0;
    s1 = (s1 + 0) % 65521;
    s2 = (s2 + s1) % 65521;
    const srcRow = y * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const b = rgba[srcRow + x];
      raw[dst++] = b;
      s1 += b;
      if (s1 >= 65521) s1 -= 65521;
      s2 += s1;
      if (s2 >= 65521) s2 -= 65521;
    }
  }

  // Split raw scanlines into valid RFC 1951 stored DEFLATE blocks (<= 65535 bytes each)
  const MAX_BLOCK = 65535;
  const numBlocks = Math.max(1, Math.ceil(rawLen / MAX_BLOCK));
  const zlibPayload = new Uint8Array(2 + numBlocks * 5 + rawLen + 4);
  const zdv = new DataView(zlibPayload.buffer);
  // Standard zlib header (CM=8 deflate, CINFO=7 32K window, FCHECK makes 0x7801 % 31 === 0)
  zlibPayload[0] = 0x78;
  zlibPayload[1] = 0x01;

  let zPos = 2;
  let rPos = 0;
  for (let b = 0; b < numBlocks; b++) {
    const isFinal = b === numBlocks - 1;
    const blockLen = Math.min(MAX_BLOCK, rawLen - rPos);
    zlibPayload[zPos++] = isFinal ? 0x01 : 0x00;
    zdv.setUint16(zPos, blockLen, true);
    zPos += 2;
    zdv.setUint16(zPos, (~blockLen) & 0xffff, true);
    zPos += 2;
    if (blockLen > 0) {
      zlibPayload.set(raw.subarray(rPos, rPos + blockLen), zPos);
      zPos += blockLen;
      rPos += blockLen;
    }
  }
  zdv.setUint32(zPos, ((s2 << 16) | s1) >>> 0, false);

  const ihdrPayload = new Uint8Array(13);
  const ihdrDv = new DataView(ihdrPayload.buffer);
  ihdrDv.setUint32(0, width, false);
  ihdrDv.setUint32(4, height, false);
  ihdrPayload[8] = 8; // bit depth
  ihdrPayload[9] = 6; // color type RGBA
  ihdrPayload[10] = 0; // compression
  ihdrPayload[11] = 0; // filter
  ihdrPayload[12] = 0; // interlace

  const iendPayload = new Uint8Array(0);
  const totalLen =
    PNG_SIGNATURE.length +
    (12 + ihdrPayload.length) +
    (12 + zlibPayload.length) +
    (12 + iendPayload.length);
  const out = new Uint8Array(totalLen);
  out.set(PNG_SIGNATURE, 0);
  let pos = PNG_SIGNATURE.length;
  pos = writePngChunk(out, pos, 'IHDR', ihdrPayload);
  pos = writePngChunk(out, pos, 'IDAT', zlibPayload);
  writePngChunk(out, pos, 'IEND', iendPayload);
  return out;
}

/**
 * Reads an exact lossless 64-bit unsigned integer cursor ID from an ArrayBuffer as a string key
 * (`${hi}:${lo}`), preventing 53-bit JS number precision loss on high-bit cursor IDs.
 */
export function readUint64CacheKey(buffer: ArrayBuffer, offset: number): string | null {
  if (offset < 0 || offset + 8 > buffer.byteLength) return null;
  const dv = new DataView(buffer);
  const lo = dv.getUint32(offset, true);
  const hi = dv.getUint32(offset + 4, true);
  if (hi === 0 && lo === 0) return null;
  return `${hi}:${lo}`;
}

function getPixMaskBit(bytes: Uint8Array, maskOffset: number, pixIndex: number): boolean {
  const byteIndex = maskOffset + (pixIndex >> 3);
  if (byteIndex >= bytes.length) return false;
  return (bytes[byteIndex] & (0x80 >> (pixIndex & 7))) !== 0;
}

function writeXorCheckerPixel(rgba: Uint8ClampedArray, dst: number, pixIndex: number, width: number): void {
  const x = pixIndex % width;
  const y = (pixIndex / width) | 0;
  if (((x ^ y) & 1) !== 0) {
    rgba[dst] = 0x30;
    rgba[dst + 1] = 0x30;
    rgba[dst + 2] = 0x30;
    rgba[dst + 3] = 0xc0;
  } else {
    rgba[dst] = 0x50;
    rgba[dst + 1] = 0x50;
    rgba[dst + 2] = 0x50;
    rgba[dst + 3] = 0x30;
  }
}

function decodeMonoCursor(bytes: Uint8Array, width: number, height: number, rgba: Uint8ClampedArray): boolean {
  const bpl = (width + 7) >> 3;
  const planeSize = bpl * height;
  if (bytes.length < planeSize * 2) return false;

  // Track XOR-inverted pixels so we can add a 1px white outline on adjacent transparent pixels
  // (matching spice-gtk's `spice_mono_edge_highlight` for dark/light background legibility).
  const xorFlags = new Uint8Array(width * height);
  let hasXor = false;

  for (let y = 0; y < height; y++) {
    const rowStart = y * bpl;
    for (let x = 0; x < width; x++) {
      const bitMask = 0x80 >> (x & 7);
      const byteIdx = rowStart + (x >> 3);
      const andBit = (bytes[byteIdx] & bitMask) !== 0;
      const xorBit = (bytes[planeSize + byteIdx] & bitMask) !== 0;
      const pIdx = y * width + x;
      const dst = pIdx * 4;
      if (!andBit) {
        const v = xorBit ? 255 : 0;
        rgba[dst] = v;
        rgba[dst + 1] = v;
        rgba[dst + 2] = v;
        rgba[dst + 3] = 255;
      } else if (xorBit) {
        xorFlags[pIdx] = 1;
        hasXor = true;
        rgba[dst] = 0;
        rgba[dst + 1] = 0;
        rgba[dst + 2] = 0;
        rgba[dst + 3] = 255;
      }
    }
  }

  if (hasXor) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const pIdx = y * width + x;
        if (rgba[pIdx * 4 + 3] !== 0) continue;
        const nearXor =
          (x > 0 && xorFlags[pIdx - 1] === 1) ||
          (x + 1 < width && xorFlags[pIdx + 1] === 1) ||
          (y > 0 && xorFlags[pIdx - width] === 1) ||
          (y + 1 < height && xorFlags[pIdx + width] === 1);
        if (nearXor) {
          const dst = pIdx * 4;
          rgba[dst] = 255;
          rgba[dst + 1] = 255;
          rgba[dst + 2] = 255;
          rgba[dst + 3] = 255;
        }
      }
    }
  }

  return true;
}

/**
 * Decodes a SPICE cursor payload (`ALPHA`, `MONO`, `COLOR32`, `COLOR24`, `COLOR16`, `COLOR4`)
 * into straight RGBA pixels, tightly cropping unused transparent padding (such as QXL's `64x64`
 * hardware cursor slot) while preserving the hotspot coordinate relative to the cropped image.
 */
export function decodeSpiceCursorToRgba(cursor: SpiceCursor): DecodedSpiceCursor | null {
  const hdr = cursor.header;
  if (!hdr || !cursor.data || cursor.data.byteLength === 0) {
    return null;
  }
  const width = hdr.width | 0;
  const height = hdr.height | 0;
  if (width <= 0 || height <= 0 || width > MAX_SOURCE_CURSOR_DIM || height > MAX_SOURCE_CURSOR_DIM) {
    return null;
  }

  const pixelCount = width * height;
  const bytes = new Uint8Array(cursor.data);
  const rgba = new Uint8ClampedArray(pixelCount * 4);

  switch (hdr.type) {
    case Constants.SPICE_CURSOR_TYPE_ALPHA: {
      if (bytes.length < pixelCount * 4) return null;
      let visibleAlphaCount = 0;
      let nonZeroRgbCount = 0;
      let exceedsAlpha = false;
      let hasPartialAlphaColor = false;

      for (let i = 0; i < pixelCount; i++) {
        const off = i * 4;
        const b = bytes[off];
        const g = bytes[off + 1];
        const r = bytes[off + 2];
        const a = bytes[off + 3];
        rgba[off] = r;
        rgba[off + 1] = g;
        rgba[off + 2] = b;
        rgba[off + 3] = a;
        if (a > 0) {
          visibleAlphaCount++;
          if (r > a || g > a || b > a) {
            exceedsAlpha = true;
          } else if (a < 255 && (r > 0 || g > 0 || b > 0)) {
            hasPartialAlphaColor = true;
          }
        }
        if ((r | g | b) !== 0) {
          nonZeroRgbCount++;
        }
      }

      if (visibleAlphaCount === 0 && nonZeroRgbCount > 0) {
        // Defensive recovery for mislabeled BGRX cursors whose alpha channel was left 0
        for (let i = 0; i < pixelCount; i++) {
          const off = i * 4;
          if ((rgba[off] | rgba[off + 1] | rgba[off + 2]) !== 0) {
            rgba[off + 3] = 255;
          }
        }
      } else if (!exceedsAlpha && hasPartialAlphaColor) {
        // X11 / QXL ARGB32 cursors carry premultiplied RGB; convert to straight RGBA for PNG/Canvas
        for (let i = 0; i < pixelCount; i++) {
          const off = i * 4;
          const a = rgba[off + 3];
          if (a > 0 && a < 255) {
            rgba[off] = Math.min(255, Math.round((rgba[off] * 255) / a));
            rgba[off + 1] = Math.min(255, Math.round((rgba[off + 1] * 255) / a));
            rgba[off + 2] = Math.min(255, Math.round((rgba[off + 2] * 255) / a));
          }
        }
      }
      break;
    }

    case Constants.SPICE_CURSOR_TYPE_MONO: {
      if (!decodeMonoCursor(bytes, width, height, rgba)) return null;
      break;
    }

    case Constants.SPICE_CURSOR_TYPE_COLOR32: {
      const colorSize = pixelCount * 4;
      if (bytes.length < colorSize) return null;
      const hasMask = bytes.length >= colorSize + ((pixelCount + 7) >> 3);
      for (let i = 0; i < pixelCount; i++) {
        const off = i * 4;
        const b = bytes[off];
        const g = bytes[off + 1];
        const r = bytes[off + 2];
        const masked = hasMask ? getPixMaskBit(bytes, colorSize, i) : false;
        if (masked && r === 255 && g === 255 && b === 255) {
          writeXorCheckerPixel(rgba, off, i, width);
        } else if (!masked) {
          rgba[off] = r;
          rgba[off + 1] = g;
          rgba[off + 2] = b;
          rgba[off + 3] = 255;
        }
      }
      break;
    }

    case Constants.SPICE_CURSOR_TYPE_COLOR24: {
      const colorSize = pixelCount * 3;
      if (bytes.length < colorSize) return null;
      const hasMask = bytes.length >= colorSize + ((pixelCount + 7) >> 3);
      for (let i = 0; i < pixelCount; i++) {
        const src = i * 3;
        const dst = i * 4;
        const b = bytes[src];
        const g = bytes[src + 1];
        const r = bytes[src + 2];
        const masked = hasMask ? getPixMaskBit(bytes, colorSize, i) : false;
        if (masked && r === 255 && g === 255 && b === 255) {
          writeXorCheckerPixel(rgba, dst, i, width);
        } else if (!masked) {
          rgba[dst] = r;
          rgba[dst + 1] = g;
          rgba[dst + 2] = b;
          rgba[dst + 3] = 255;
        }
      }
      break;
    }

    case Constants.SPICE_CURSOR_TYPE_COLOR16: {
      const colorSize = pixelCount * 2;
      if (bytes.length < colorSize) return null;
      const hasMask = bytes.length >= colorSize + ((pixelCount + 7) >> 3);
      const dv = new DataView(cursor.data);
      for (let i = 0; i < pixelCount; i++) {
        const pix = dv.getUint16(i * 2, true);
        const dst = i * 4;
        const masked = hasMask ? getPixMaskBit(bytes, colorSize, i) : false;
        if (masked && pix === 0x7fff) {
          writeXorCheckerPixel(rgba, dst, i, width);
        } else if (!masked) {
          const r5 = (pix >> 10) & 0x1f;
          const g5 = (pix >> 5) & 0x1f;
          const b5 = pix & 0x1f;
          rgba[dst] = (r5 << 3) | (r5 >> 2);
          rgba[dst + 1] = (g5 << 3) | (g5 >> 2);
          rgba[dst + 2] = (b5 << 3) | (b5 >> 2);
          rgba[dst + 3] = 255;
        }
      }
      break;
    }

    case Constants.SPICE_CURSOR_TYPE_COLOR4: {
      const colorSize = ((width + 1) >> 1) * height;
      const paletteOffset = colorSize;
      const maskOffset = paletteOffset + 16 * 4;
      if (bytes.length < maskOffset) return null;
      const hasMask = bytes.length >= maskOffset + ((pixelCount + 7) >> 3);
      const dv = new DataView(cursor.data);
      const palette = new Uint32Array(16);
      for (let p = 0; p < 16; p++) {
        palette[p] = dv.getUint32(paletteOffset + p * 4, true);
      }
      for (let i = 0; i < pixelCount; i++) {
        const idx = (i & 1) !== 0 ? bytes[i >> 1] & 0x0f : (bytes[i >> 1] >> 4) & 0x0f;
        const col = palette[idx];
        const b = col & 0xff;
        const g = (col >> 8) & 0xff;
        const r = (col >> 16) & 0xff;
        const dst = i * 4;
        const masked = hasMask ? getPixMaskBit(bytes, maskOffset, i) : false;
        if (masked && (col & 0xffffff) === 0xffffff) {
          writeXorCheckerPixel(rgba, dst, i, width);
        } else if (!masked) {
          rgba[dst] = r;
          rgba[dst + 1] = g;
          rgba[dst + 2] = b;
          rgba[dst + 3] = 255;
        }
      }
      break;
    }

    default:
      return null;
  }

  // Compute tight bounding box of non-transparent pixels so padded 64x64 QXL hardware cursor
  // buffers shrink to their true visible dimensions (typically <= 32x32) for Chromium/WebView2.
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x++) {
      if (rgba[rowOff + x * 4 + 3] > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  const clampedHotX = Math.max(0, Math.min(width - 1, hdr.hot_spot_x | 0));
  const clampedHotY = Math.max(0, Math.min(height - 1, hdr.hot_spot_y | 0));

  if (maxX < minX || maxY < minY) {
    return {
      width: 1,
      height: 1,
      hotX: 0,
      hotY: 0,
      rgba: new Uint8ClampedArray(4),
      isBlank: true,
    };
  }

  // Always include the hotspot inside the cropped rectangle so `0 <= hot < dim` holds strictly.
  if (clampedHotX < minX) minX = clampedHotX;
  if (clampedHotX > maxX) maxX = clampedHotX;
  if (clampedHotY < minY) minY = clampedHotY;
  if (clampedHotY > maxY) maxY = clampedHotY;

  const cropW = maxX - minX + 1;
  const cropH = maxY - minY + 1;
  const adjHotX = clampedHotX - minX;
  const adjHotY = clampedHotY - minY;

  if (cropW === width && cropH === height) {
    return {
      width,
      height,
      hotX: adjHotX,
      hotY: adjHotY,
      rgba,
      isBlank: false,
    };
  }

  const cropped = new Uint8ClampedArray(cropW * cropH * 4);
  for (let y = 0; y < cropH; y++) {
    const srcStart = ((minY + y) * width + minX) * 4;
    const dstStart = y * cropW * 4;
    cropped.set(rgba.subarray(srcStart, srcStart + cropW * 4), dstStart);
  }

  return {
    width: cropW,
    height: cropH,
    hotX: adjHotX,
    hotY: adjHotY,
    rgba: cropped,
    isBlank: false,
  };
}

function downscaleRgbaNearest(
  rgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.floor(((y + 0.5) * srcH) / dstH));
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.floor(((x + 0.5) * srcW) / dstW));
      const srcOff = (sy * srcW + sx) * 4;
      const dstOff = (y * dstW + x) * 4;
      out[dstOff] = rgba[srcOff];
      out[dstOff + 1] = rgba[srcOff + 1];
      out[dstOff + 2] = rgba[srcOff + 2];
      out[dstOff + 3] = rgba[srcOff + 3];
    }
  }
  return out;
}

function encodeViaCanvas(
  srcW: number,
  srcH: number,
  rgba: Uint8ClampedArray,
  outW: number,
  outH: number
): string | null {
  if (typeof document === 'undefined') return null;
  try {
    if (!sharedCursorCanvas) {
      sharedCursorCanvas = document.createElement('canvas');
    }
    sharedCursorCanvas.width = srcW;
    sharedCursorCanvas.height = srcH;
    const ctx = sharedCursorCanvas.getContext('2d');
    if (!ctx || typeof ctx.createImageData !== 'function') return null;

    const imgData = ctx.createImageData(srcW, srcH);
    imgData.data.set(rgba);
    ctx.putImageData(imgData, 0, 0);

    let targetCanvas = sharedCursorCanvas;
    if (outW !== srcW || outH !== srcH) {
      if (!sharedScaleCanvas) {
        sharedScaleCanvas = document.createElement('canvas');
      }
      sharedScaleCanvas.width = outW;
      sharedScaleCanvas.height = outH;
      const sctx = sharedScaleCanvas.getContext('2d');
      if (!sctx) return null;
      sctx.clearRect(0, 0, outW, outH);
      sctx.imageSmoothingEnabled = true;
      sctx.drawImage(sharedCursorCanvas, 0, 0, outW, outH);
      targetCanvas = sharedScaleCanvas;
    }

    const dataUrl = targetCanvas.toDataURL('image/png');
    if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/png;base64,') && dataUrl.length > 32) {
      return dataUrl;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Converts a decoded SPICE cursor into a browser-safe CSS `cursor` value
 * (`url("data:image/png;base64,...") hotX hotY, default` or `'none'` for intentional blank cursors).
 * Caps dimensions to respect Chromium/WebView2 Windows DPI cursor ceilings (<= 128 physical px,
 * <= 64 DIP) and never invokes upstream `png.js` or `SpiceSimulateCursor`.
 */
export function encodeSpiceCursorToCss(cursor: SpiceCursor): string | null {
  const decoded = decodeSpiceCursorToRgba(cursor);
  if (!decoded) return null;
  if (decoded.isBlank) return 'none';

  const dpr = typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
    ? window.devicePixelRatio
    : 1;
  const maxDim = Math.max(32, Math.min(64, Math.floor(128 / dpr)));

  let outW = decoded.width;
  let outH = decoded.height;
  let outHotX = decoded.hotX;
  let outHotY = decoded.hotY;

  if (outW > maxDim || outH > maxDim) {
    const scale = Math.min(maxDim / outW, maxDim / outH);
    outW = Math.max(1, Math.round(outW * scale));
    outH = Math.max(1, Math.round(outH * scale));
    outHotX = Math.max(0, Math.min(outW - 1, Math.round(decoded.hotX * scale)));
    outHotY = Math.max(0, Math.min(outH - 1, Math.round(decoded.hotY * scale)));
  }

  let dataUrl = encodeViaCanvas(decoded.width, decoded.height, decoded.rgba, outW, outH);
  if (!dataUrl) {
    const finalRgba =
      outW === decoded.width && outH === decoded.height
        ? decoded.rgba
        : downscaleRgbaNearest(decoded.rgba, decoded.width, decoded.height, outW, outH);
    const pngBytes = encodeRgbaToPngBytes(outW, outH, finalRgba);
    dataUrl = `data:image/png;base64,${bytesToBase64(pngBytes)}`;
  }

  return `url("${dataUrl}") ${outHotX} ${outHotY}, default`;
}
