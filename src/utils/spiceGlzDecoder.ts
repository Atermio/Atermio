import { Constants } from '@spice-project/spice-html5/src/enums.js';
import type { SpicePalette } from '@spice-project/spice-html5/src/spicetype.js';

const GLZ_MAGIC_BE = 0x20205a4c; // "  ZL" (little-endian "LZ  " written big-endian on wire)
const GLZ_MAGIC_ALT_BE = 0x4c5a2020; // "LZ  "
const GLZ_VERSION_MAJOR = 1;
const GLZ_IMAGE_TYPE_MASK = 0x0f;
const GLZ_IMAGE_TYPE_LOG = 4;
const GLZ_MAX_COPY = 32;
const GLZ_HEADER_BYTES = 33; // magic(4)+ver(4)+typeFlags(1)+w(4)+h(4)+stride(4)+id(8)+winHeadDist(4)
const GLZ_MAX_WINDOW_IMAGES = 256;
const GLZ_MAX_WINDOW_PIXELS = 16 * 1024 * 1024; // 64 MiB hard safety cap in JS heap
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const OPAQUE_ALPHA_BITS = IS_LITTLE_ENDIAN ? 0xff000000 : 0x000000ff;

export interface SpiceGlzHeader {
  magic: number;
  versionMajor: number;
  versionMinor: number;
  type: number;
  topDown: boolean;
  width: number;
  height: number;
  stride: number;
  grossPixels: number;
  imageId: number;
  winHeadDist: number;
}

interface GlzWindowImage {
  id: number;
  width: number;
  height: number;
  grossPixels: number;
  topDown: boolean;
  hasAlpha: boolean;
  winHeadDist: number;
  /** Wire-order (unflipped) RGBA packed Uint32 pixels (0xAABBGGRR on little-endian) */
  pixels: Uint32Array;
}

function packRgbaPixel(r: number, g: number, b: number, a: number): number {
  if (IS_LITTLE_ENDIAN) {
    return ((a & 0xff) << 24) | ((b & 0xff) << 16) | ((g & 0xff) << 8) | (r & 0xff);
  }
  return ((r & 0xff) << 24) | ((g & 0xff) << 16) | ((b & 0xff) << 8) | (a & 0xff);
}

function palettePixelsPerByte(lzType: number): number {
  switch (lzType) {
    case Constants.LZ_IMAGE_TYPE_PLT1_LE:
    case Constants.LZ_IMAGE_TYPE_PLT1_BE:
      return 8;
    case Constants.LZ_IMAGE_TYPE_PLT4_LE:
    case Constants.LZ_IMAGE_TYPE_PLT4_BE:
      return 2;
    case Constants.LZ_IMAGE_TYPE_PLT8:
      return 1;
    default:
      return 0;
  }
}

/**
 * Parses the 33-byte big-endian SPICE GLZ inner header (mirroring `spice-gtk/src/decode-glz.c`).
 */
export function parseSpiceGlzHeader(inBuf: Uint8Array, offset = 0): SpiceGlzHeader | null {
  if (offset + GLZ_HEADER_BYTES > inBuf.byteLength) return null;
  const dv = new DataView(inBuf.buffer, inBuf.byteOffset + offset, GLZ_HEADER_BYTES);
  const magic = dv.getUint32(0, false);
  if (magic !== GLZ_MAGIC_BE && magic !== GLZ_MAGIC_ALT_BE) return null;

  const version = dv.getUint32(4, false);
  const versionMajor = (version >>> 16) & 0xffff;
  const versionMinor = version & 0xffff;
  if (versionMajor !== GLZ_VERSION_MAJOR) return null;

  const typeFlags = dv.getUint8(8);
  const type = typeFlags & GLZ_IMAGE_TYPE_MASK;
  const topDown = (typeFlags >>> GLZ_IMAGE_TYPE_LOG) !== 0;

  const width = dv.getUint32(9, false);
  const height = dv.getUint32(13, false);
  const stride = dv.getUint32(17, false);
  const idHi = dv.getUint32(21, false);
  const idLo = dv.getUint32(25, false);
  const imageId = idHi * 0x100000000 + idLo;
  const winHeadDist = dv.getUint32(29, false);

  if (width === 0 || height === 0 || width > 16384 || height > 16384) return null;

  const ppb = palettePixelsPerByte(type);
  const grossPixels = ppb > 0 ? stride * ppb * height : width * height;
  if (grossPixels <= 0 || grossPixels > 33_554_432) return null;

  return {
    magic,
    versionMajor,
    versionMinor,
    type,
    topDown,
    width,
    height,
    stride,
    grossPixels,
    imageId,
    winHeadDist,
  };
}

/**
 * Per-Display-channel SPICE GLZ cross-frame sliding dictionary window.
 * Stores decoded images in unflipped wire scanline order so cross-frame `pixel_ofs`
 * lookups match `spice-server`'s GLZ encoder memory layout bit-for-bit.
 */
export class SpiceGlzDecoderWindow {
  private readonly images = new Map<number, GlzWindowImage>();
  private totalPixels = 0;

  public get(id: number): GlzWindowImage | undefined {
    return this.images.get(id);
  }

  public size(): number {
    return this.images.size;
  }

  public addAndEvict(img: GlzWindowImage): void {
    const existing = this.images.get(img.id);
    if (existing) {
      this.totalPixels -= existing.grossPixels;
    }
    this.images.set(img.id, img);
    this.totalPixels += img.grossPixels;

    const oldestAllowed = img.id - img.winHeadDist;
    for (const [id, entry] of this.images) {
      if (id < oldestAllowed) {
        this.images.delete(id);
        this.totalPixels -= entry.grossPixels;
      }
    }

    // Hard memory safety bound if a server reports a very large window distance
    if (this.images.size > GLZ_MAX_WINDOW_IMAGES || this.totalPixels > GLZ_MAX_WINDOW_PIXELS) {
      const sortedIds = Array.from(this.images.keys()).sort((a, b) => a - b);
      for (const id of sortedIds) {
        if (this.images.size <= GLZ_MAX_WINDOW_IMAGES && this.totalPixels <= GLZ_MAX_WINDOW_PIXELS) {
          break;
        }
        if (id === img.id) continue;
        const entry = this.images.get(id);
        if (entry) {
          this.images.delete(id);
          this.totalPixels -= entry.grossPixels;
        }
      }
    }
  }

  public clear(): void {
    this.images.clear();
    this.totalPixels = 0;
  }
}

interface GlzMatchToken {
  len: number;
  pixelOfs: number;
  imageDist: number;
  nextIp: number;
}

/**
 * Reads a GLZ match control sequence (`ctrl >= 32`) matching `spice-gtk/src/decode-glz-tmpl.c`.
 */
function readGlzMatch(
  inBuf: Uint8Array,
  ip: number,
  ctrl: number,
  lenBias: number
): GlzMatchToken | null {
  const inLen = inBuf.byteLength;
  let len = ctrl >>> 5;
  let pixelFlag = (ctrl >>> 4) & 0x01;
  let pixelOfs = ctrl & 0x0f;

  if (len === 7) {
    let code = 255;
    while (code === 255) {
      if (ip >= inLen) return null;
      code = inBuf[ip++];
      len += code;
    }
  }

  if (ip + 1 >= inLen) return null;
  pixelOfs += inBuf[ip++] << 4;

  const code2 = inBuf[ip++];
  const imageFlag = (code2 >>> 6) & 0x03;
  let imageDist = 0;

  if (!pixelFlag) {
    imageDist = code2 & 0x3f;
    for (let i = 0; i < imageFlag; i++) {
      if (ip >= inLen) return null;
      imageDist += inBuf[ip++] * Math.pow(2, 6 + 8 * i);
    }
  } else {
    pixelFlag = (code2 >>> 5) & 0x01;
    pixelOfs += (code2 & 0x1f) << 12;
    for (let i = 0; i < imageFlag; i++) {
      if (ip >= inLen) return null;
      imageDist += inBuf[ip++] * Math.pow(2, 8 * i);
    }
    if (pixelFlag) {
      if (ip >= inLen) return null;
      pixelOfs += inBuf[ip++] << 17;
    }
  }

  len += lenBias;
  if (imageDist === 0) {
    pixelOfs += 1;
  }

  return { len, pixelOfs, imageDist, nextIp: ip };
}

function decodeGlzRgbStream(
  window: SpiceGlzDecoderWindow,
  inBuf: Uint8Array,
  startIp: number,
  outPixels: Uint32Array,
  imageId: number,
  lzType: number,
  defaultAlpha: boolean,
  palette?: SpicePalette | null
): number | null {
  const inLen = inBuf.byteLength;
  const totalPixels = outPixels.length;
  const isRgb16 = lzType === Constants.LZ_IMAGE_TYPE_RGB16;
  const isPlt8 = lzType === Constants.LZ_IMAGE_TYPE_PLT8;
  const isPlt4Be = lzType === Constants.LZ_IMAGE_TYPE_PLT4_BE;
  const isPlt4Le = lzType === Constants.LZ_IMAGE_TYPE_PLT4_LE;
  const isPlt1Be = lzType === Constants.LZ_IMAGE_TYPE_PLT1_BE;
  const isPlt1Le = lzType === Constants.LZ_IMAGE_TYPE_PLT1_LE;
  const isPlt = isPlt8 || isPlt4Be || isPlt4Le || isPlt1Be || isPlt1Le;
  const pltScale = isPlt4Be || isPlt4Le ? 2 : isPlt1Be || isPlt1Le ? 8 : 1;
  const lenBias = isPlt ? 2 : isRgb16 ? 1 : 0;
  const alphaVal = defaultAlpha ? 255 : 0;

  let ip = startIp;
  let op = 0;

  while (op < totalPixels && ip < inLen) {
    const ctrl = inBuf[ip++];
    if (ctrl >= GLZ_MAX_COPY) {
      const match = readGlzMatch(inBuf, ip, ctrl, lenBias);
      if (!match) return null;
      ip = match.nextIp;

      const copyLen = Math.min(match.len * pltScale, totalPixels - op);
      const pixelOfs = match.pixelOfs * pltScale;

      if (match.imageDist === 0) {
        let ref = op - pixelOfs;
        if (ref < 0 || copyLen <= 0) return null;
        if (ref === op - 1) {
          outPixels.fill(outPixels[ref], op, op + copyLen);
          op += copyLen;
        } else if (ref + copyLen <= op) {
          outPixels.copyWithin(op, ref, ref + copyLen);
          op += copyLen;
        } else {
          for (let k = 0; k < copyLen; k++) {
            outPixels[op++] = outPixels[ref++];
          }
        }
      } else {
        const refImg = window.get(imageId - match.imageDist);
        if (!refImg || pixelOfs < 0 || pixelOfs + copyLen > refImg.pixels.length) {
          return null;
        }
        if (defaultAlpha && refImg.hasAlpha) {
          // Ensure opaque RGB32/RGB24 frames referencing an earlier RGBA frame keep alpha = 255
          for (let k = 0; k < copyLen; k++) {
            outPixels[op + k] = (refImg.pixels[pixelOfs + k] | OPAQUE_ALPHA_BITS) >>> 0;
          }
        } else {
          outPixels.set(refImg.pixels.subarray(pixelOfs, pixelOfs + copyLen), op);
        }
        op += copyLen;
      }
    } else {
      let litUnits = ctrl + 1;
      if (isPlt) {
        const ents = palette?.ents;
        const numEnts = palette?.num_ents ?? ents?.length ?? 0;
        if (!ents || numEnts <= 0) return null;
        while (litUnits-- > 0 && ip < inLen && op < totalPixels) {
          const b = inBuf[ip++];
          if (isPlt8) {
            const rgb = ents[b % numEnts] ?? 0;
            outPixels[op++] = packRgbaPixel((rgb >>> 16) & 0xff, (rgb >>> 8) & 0xff, rgb & 0xff, 255);
          } else if (isPlt4Be) {
            const c0 = ents[((b >>> 4) & 0x0f) % numEnts] ?? 0;
            outPixels[op++] = packRgbaPixel((c0 >>> 16) & 0xff, (c0 >>> 8) & 0xff, c0 & 0xff, 255);
            if (op < totalPixels) {
              const c1 = ents[(b & 0x0f) % numEnts] ?? 0;
              outPixels[op++] = packRgbaPixel((c1 >>> 16) & 0xff, (c1 >>> 8) & 0xff, c1 & 0xff, 255);
            }
          } else if (isPlt4Le) {
            const c0 = ents[(b & 0x0f) % numEnts] ?? 0;
            outPixels[op++] = packRgbaPixel((c0 >>> 16) & 0xff, (c0 >>> 8) & 0xff, c0 & 0xff, 255);
            if (op < totalPixels) {
              const c1 = ents[((b >>> 4) & 0x0f) % numEnts] ?? 0;
              outPixels[op++] = packRgbaPixel((c1 >>> 16) & 0xff, (c1 >>> 8) & 0xff, c1 & 0xff, 255);
            }
          } else if (isPlt1Be) {
            const fore = ents[1 % numEnts] ?? 0xffffff;
            const back = ents[0] ?? 0;
            for (let bit = 7; bit >= 0 && op < totalPixels; bit--) {
              const c = (b >>> bit) & 1 ? fore : back;
              outPixels[op++] = packRgbaPixel((c >>> 16) & 0xff, (c >>> 8) & 0xff, c & 0xff, 255);
            }
          } else {
            const fore = ents[1 % numEnts] ?? 0xffffff;
            const back = ents[0] ?? 0;
            for (let bit = 0; bit < 8 && op < totalPixels; bit++) {
              const c = (b >>> bit) & 1 ? fore : back;
              outPixels[op++] = packRgbaPixel((c >>> 16) & 0xff, (c >>> 8) & 0xff, c & 0xff, 255);
            }
          }
        }
      } else if (isRgb16) {
        let count = Math.min(litUnits, totalPixels - op);
        while (count-- > 0 && ip + 1 < inLen) {
          const hi = inBuf[ip++];
          const lo = inBuf[ip++];
          let g = ((hi << 6) | (lo >>> 2)) & 0xf8;
          g |= g >>> 5;
          const r = ((hi << 1) & 0xf8) | ((hi >>> 4) & 0x07);
          const b = ((lo << 3) & 0xf8) | ((lo >>> 2) & 0x07);
          outPixels[op++] = packRgbaPixel(r, g, b, 255);
        }
      } else {
        // RGB32 / RGB24 / RGBA literal pixels are encoded on wire as 3 bytes [B, G, R]
        let count = Math.min(litUnits, totalPixels - op);
        while (count-- > 0 && ip + 2 < inLen) {
          const b = inBuf[ip++];
          const g = inBuf[ip++];
          const r = inBuf[ip++];
          outPixels[op++] = packRgbaPixel(r, g, b, alphaVal);
        }
      }
    }
  }

  return ip;
}

function decodeGlzAlphaStream(
  window: SpiceGlzDecoderWindow,
  inBuf: Uint8Array,
  startIp: number,
  outPixels: Uint32Array,
  imageId: number
): number | null {
  const inLen = inBuf.byteLength;
  const totalPixels = outPixels.length;
  const alphaMask = IS_LITTLE_ENDIAN ? 0x00ffffff : 0xffffff00;
  let ip = startIp;
  let op = 0;

  while (op < totalPixels && ip < inLen) {
    const ctrl = inBuf[ip++];
    if (ctrl >= GLZ_MAX_COPY) {
      const match = readGlzMatch(inBuf, ip, ctrl, 2);
      if (!match) return null;
      ip = match.nextIp;

      const copyLen = Math.min(match.len, totalPixels - op);
      if (match.imageDist === 0) {
        let ref = op - match.pixelOfs;
        if (ref < 0 || copyLen <= 0) return null;
        if (ref === op - 1) {
          const refAlphaBits = outPixels[ref] & ~alphaMask;
          for (let k = 0; k < copyLen; k++) {
            outPixels[op] = (outPixels[op] & alphaMask) | refAlphaBits;
            op++;
          }
        } else {
          for (let k = 0; k < copyLen; k++) {
            outPixels[op] = (outPixels[op] & alphaMask) | (outPixels[ref] & ~alphaMask);
            op++;
            ref++;
          }
        }
      } else {
        const refImg = window.get(imageId - match.imageDist);
        if (!refImg || match.pixelOfs < 0 || match.pixelOfs + copyLen > refImg.pixels.length) {
          return null;
        }
        let ref = match.pixelOfs;
        for (let k = 0; k < copyLen; k++) {
          outPixels[op] = (outPixels[op] & alphaMask) | (refImg.pixels[ref] & ~alphaMask);
          op++;
          ref++;
        }
      }
    } else {
      let count = Math.min(ctrl + 1, totalPixels - op);
      while (count-- > 0 && ip < inLen) {
        const a = inBuf[ip++];
        const aBits = IS_LITTLE_ENDIAN ? (a << 24) : a;
        outPixels[op] = (outPixels[op] & alphaMask) | aBits;
        op++;
      }
    }
  }

  return ip;
}

export interface DecodedSpiceGlzResult {
  imageData: ImageData;
  hasAlpha: boolean;
  header: SpiceGlzHeader;
}

/**
 * Decodes a `SPICE_IMAGE_TYPE_GLZ_RGB` compressed payload using the session's
 * cross-frame `SpiceGlzDecoderWindow`, adds the wire-order decoded frame to the
 * dictionary window, evicts frames older than `imageId - winHeadDist`, and returns
 * a ready-to-paint `ImageData`.
 */
export function decodeSpiceGlzToWeb(
  context: CanvasRenderingContext2D,
  window: SpiceGlzDecoderWindow,
  glzBuffer: ArrayBuffer,
  palette?: SpicePalette | null
): DecodedSpiceGlzResult | null {
  const inBuf = new Uint8Array(glzBuffer);
  const header = parseSpiceGlzHeader(inBuf, 0);
  if (!header) return null;

  const isRgba = header.type === Constants.LZ_IMAGE_TYPE_RGBA;
  const supported =
    header.type === Constants.LZ_IMAGE_TYPE_RGB32 ||
    header.type === Constants.LZ_IMAGE_TYPE_RGB24 ||
    isRgba ||
    header.type === Constants.LZ_IMAGE_TYPE_RGB16 ||
    header.type === Constants.LZ_IMAGE_TYPE_PLT8 ||
    header.type === Constants.LZ_IMAGE_TYPE_PLT4_BE ||
    header.type === Constants.LZ_IMAGE_TYPE_PLT4_LE ||
    header.type === Constants.LZ_IMAGE_TYPE_PLT1_BE ||
    header.type === Constants.LZ_IMAGE_TYPE_PLT1_LE;
  if (!supported) return null;

  const decodedPixels = new Uint32Array(header.grossPixels);
  const afterRgb = decodeGlzRgbStream(
    window,
    inBuf,
    GLZ_HEADER_BYTES,
    decodedPixels,
    header.imageId,
    header.type,
    !isRgba,
    palette
  );
  if (afterRgb === null) return null;

  if (isRgba) {
    const afterAlpha = decodeGlzAlphaStream(
      window,
      inBuf,
      afterRgb,
      decodedPixels,
      header.imageId
    );
    if (afterAlpha === null) return null;
  }

  window.addAndEvict({
    id: header.imageId,
    width: header.width,
    height: header.height,
    grossPixels: header.grossPixels,
    topDown: header.topDown,
    hasAlpha: isRgba,
    winHeadDist: header.winHeadDist,
    pixels: decodedPixels,
  });

  const ret = context.createImageData(header.width, header.height);
  const out32 = new Uint32Array(ret.data.buffer, ret.data.byteOffset, header.width * header.height);
  const rowPixels = Math.floor(header.grossPixels / header.height);

  if (header.topDown && rowPixels === header.width) {
    out32.set(decodedPixels);
  } else if (header.topDown) {
    for (let y = 0; y < header.height; y++) {
      out32.set(decodedPixels.subarray(y * rowPixels, y * rowPixels + header.width), y * header.width);
    }
  } else {
    for (let y = 0; y < header.height; y++) {
      const srcRow = (header.height - 1 - y) * rowPixels;
      out32.set(decodedPixels.subarray(srcRow, srcRow + header.width), y * header.width);
    }
  }

  return {
    imageData: ret,
    hasAlpha: isRgba,
    header,
  };
}
