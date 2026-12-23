import { describe, it, expect } from 'vitest';
import {
  domExtendedKeyToSpiceScancode,
  encodeSpiceAtScancode,
  vkToX11Keysym,
} from '../remoteKeyboard';

describe('remoteKeyboard', () => {
  describe('vkToX11Keysym', () => {
    it('maps Left and Right Windows keys to X11 Super_L and Super_R', () => {
      expect(vkToX11Keysym(0x5b, false)).toBe(0xffeb);
      expect(vkToX11Keysym(0x5c, false)).toBe(0xffec);
    });

    it('maps letter chords (Win+R, Win+E, Win+L, Win+D) with shift awareness', () => {
      expect(vkToX11Keysym(0x52, false)).toBe('r'.charCodeAt(0));
      expect(vkToX11Keysym(0x52, true)).toBe('R'.charCodeAt(0));
      expect(vkToX11Keysym(0x45, false)).toBe('e'.charCodeAt(0));
      expect(vkToX11Keysym(0x4c, false)).toBe('l'.charCodeAt(0));
      expect(vkToX11Keysym(0x44, false)).toBe('d'.charCodeAt(0));
    });

    it('maps digits, navigation keys, and function keys', () => {
      expect(vkToX11Keysym(0x31, false)).toBe('1'.charCodeAt(0));
      expect(vkToX11Keysym(0x31, true)).toBe('!'.charCodeAt(0));
      expect(vkToX11Keysym(0x09, false)).toBe(0xff09); // Tab
      expect(vkToX11Keysym(0x25, false)).toBe(0xff51); // Left
      expect(vkToX11Keysym(0x2e, false)).toBe(0xffff); // Delete
      expect(vkToX11Keysym(0x70, false)).toBe(0xffbe); // F1
      expect(vkToX11Keysym(0x7b, false)).toBe(0xffc9); // F12
    });
  });

  describe('encodeSpiceAtScancode', () => {
    it('encodes standard non-extended keys as 1-byte AT Set-1 make/break codes', () => {
      expect(encodeSpiceAtScancode(0x26, false, true)).toBe(0x26); // L down
      expect(encodeSpiceAtScancode(0x26, false, false)).toBe(0xa6); // L up
      expect(encodeSpiceAtScancode(0x13, false, true)).toBe(0x13); // R down
      expect(encodeSpiceAtScancode(0x13, false, false)).toBe(0x93); // R up
    });

    it('encodes extended keys as clean 2-byte little-endian [0xE0, sc] without corrupt 0xDF byte', () => {
      // LWin (0xE0 0x5B make, 0xE0 0xDB break)
      expect(encodeSpiceAtScancode(0x5b, true, true)).toBe(0x00005be0);
      expect(encodeSpiceAtScancode(0x5b, true, false)).toBe(0x0000dbe0);
      // Delete (0xE0 0x53 make, 0xE0 0xD3 break)
      expect(encodeSpiceAtScancode(0x53, true, true)).toBe(0x000053e0);
      expect(encodeSpiceAtScancode(0x53, true, false)).toBe(0x0000d3e0);
      // ArrowLeft (0xE0 0x4B make, 0xE0 0xCB break)
      expect(encodeSpiceAtScancode(0x4b, true, true)).toBe(0x00004be0);
      expect(encodeSpiceAtScancode(0x4b, true, false)).toBe(0x0000cbe0);
    });

    it('returns 0 when scan code is zero', () => {
      expect(encodeSpiceAtScancode(0, false, true)).toBe(0);
      expect(encodeSpiceAtScancode(0, true, false)).toBe(0);
    });
  });

  describe('domExtendedKeyToSpiceScancode', () => {
    it('maps MetaLeft, MetaRight, Delete, and Arrow keys to extended AT scan codes', () => {
      expect(domExtendedKeyToSpiceScancode(91)).toEqual({ scanCode: 0x5b, extended: true });
      expect(domExtendedKeyToSpiceScancode(92)).toEqual({ scanCode: 0x5c, extended: true });
      expect(domExtendedKeyToSpiceScancode(46)).toEqual({ scanCode: 0x53, extended: true });
      expect(domExtendedKeyToSpiceScancode(37)).toEqual({ scanCode: 0x4b, extended: true });
      expect(domExtendedKeyToSpiceScancode(65)).toBeNull();
    });
  });
});
