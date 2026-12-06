/**
 * Pure-frontend NetOps & DevOps calculation and codec utilities
 * (CIDR/Subnet calculator, MAC format converter + OUI vendor lookup, Base64/URL/Hex/JSON/Password/Cron)
 */

export interface SubnetInfo {
  input: string;
  ip: string;
  prefix: number;
  networkAddress: string;
  broadcastAddress: string;
  subnetMask: string;
  wildcardMask: string;
  firstUsable: string;
  lastUsable: string;
  totalAddresses: number;
  usableHosts: number;
  ipClass: string;
  scope: 'Private' | 'Loopback' | 'Link-Local' | 'CGNAT' | 'Public' | 'Multicast';
  binaryIp: string;
  binaryMask: string;
}

export interface MacConversionResult {
  valid: boolean;
  colonUpper: string;
  colonLower: string;
  hyphenUpper: string;
  ciscoDot: string;
  huaweiHyphen: string;
  plainHex: string;
  oui: string;
  vendor: string;
  isMulticast: boolean;
  isLocallyAdministered: boolean;
}

function ipToUint32(ip: string): number | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = parseInt(p, 10);
    if (n < 0 || n > 255) return null;
    val = ((val << 8) | n) >>> 0;
  }
  return val;
}

function uint32ToIp(n: number): string {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function uint32ToBinaryDotted(n: number): string {
  return [
    ((n >>> 24) & 255).toString(2).padStart(8, '0'),
    ((n >>> 16) & 255).toString(2).padStart(8, '0'),
    ((n >>> 8) & 255).toString(2).padStart(8, '0'),
    (n & 255).toString(2).padStart(8, '0'),
  ].join('.');
}

function maskToPrefix(maskStr: string): number | null {
  const m = ipToUint32(maskStr);
  if (m === null) return null;
  if (m === 0) return 0;
  // Verify contiguous leading 1s
  const inv = (~m) >>> 0;
  if (((inv + 1) & inv) !== 0) return null;
  let prefix = 0;
  let tmp = m;
  while ((tmp & 0x80000000) !== 0) {
    prefix++;
    tmp = (tmp << 1) >>> 0;
  }
  return prefix;
}

export function calculateSubnet(rawInput: string): SubnetInfo | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  let ipStr = trimmed;
  let prefix = 24;

  if (trimmed.includes('/')) {
    const [left, right] = trimmed.split('/');
    ipStr = left.trim();
    const rightTrim = (right || '').trim();
    if (rightTrim.includes('.')) {
      const p = maskToPrefix(rightTrim);
      if (p === null) return null;
      prefix = p;
    } else {
      if (!/^\d{1,2}$/.test(rightTrim)) return null;
      prefix = parseInt(rightTrim, 10);
      if (prefix < 0 || prefix > 32) return null;
    }
  } else if (trimmed.includes(' ')) {
    const parts = trimmed.split(/\s+/);
    ipStr = parts[0];
    const p = maskToPrefix(parts[1] || '');
    if (p === null) return null;
    prefix = p;
  }

  const ipNum = ipToUint32(ipStr);
  if (ipNum === null) return null;

  const maskNum = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  const wildcardNum = (~maskNum) >>> 0;
  const netNum = (ipNum & maskNum) >>> 0;
  const bcastNum = (netNum | wildcardNum) >>> 0;
  const totalAddresses = Math.pow(2, 32 - prefix);

  let usableHosts = Math.max(0, totalAddresses - 2);
  let firstUsableNum = (netNum + 1) >>> 0;
  let lastUsableNum = (bcastNum - 1) >>> 0;
  if (prefix === 32) {
    usableHosts = 1;
    firstUsableNum = netNum;
    lastUsableNum = netNum;
  } else if (prefix === 31) {
    usableHosts = 2;
    firstUsableNum = netNum;
    lastUsableNum = bcastNum;
  }

  const firstOctet = (ipNum >>> 24) & 255;
  const secondOctet = (ipNum >>> 16) & 255;
  const ipClass =
    firstOctet < 128 ? 'A' : firstOctet < 192 ? 'B' : firstOctet < 224 ? 'C' : firstOctet < 240 ? 'D' : 'E';

  let scope: SubnetInfo['scope'] = 'Public';
  if (
    firstOctet === 10 ||
    (firstOctet === 172 && secondOctet >= 16 && secondOctet <= 31) ||
    (firstOctet === 192 && secondOctet === 168)
  ) {
    scope = 'Private';
  } else if (firstOctet === 127) {
    scope = 'Loopback';
  } else if (firstOctet === 169 && secondOctet === 254) {
    scope = 'Link-Local';
  } else if (firstOctet === 100 && secondOctet >= 64 && secondOctet <= 127) {
    scope = 'CGNAT';
  } else if (firstOctet >= 224 && firstOctet <= 239) {
    scope = 'Multicast';
  }

  return {
    input: trimmed,
    ip: uint32ToIp(ipNum),
    prefix,
    networkAddress: uint32ToIp(netNum),
    broadcastAddress: uint32ToIp(bcastNum),
    subnetMask: uint32ToIp(maskNum),
    wildcardMask: uint32ToIp(wildcardNum),
    firstUsable: uint32ToIp(firstUsableNum),
    lastUsable: uint32ToIp(lastUsableNum),
    totalAddresses,
    usableHosts,
    ipClass,
    scope,
    binaryIp: uint32ToBinaryDotted(ipNum),
    binaryMask: uint32ToBinaryDotted(maskNum),
  };
}

export function splitSubnet(base: SubnetInfo, targetPrefix: number, limit = 32): Array<{ cidr: string; range: string; broadcast: string }> {
  if (targetPrefix <= base.prefix || targetPrefix > 32) return [];
  const netNum = ipToUint32(base.networkAddress);
  if (netNum === null) return [];
  const step = Math.pow(2, 32 - targetPrefix);
  const count = Math.min(limit, Math.pow(2, targetPrefix - base.prefix));
  const out: Array<{ cidr: string; range: string; broadcast: string }> = [];
  for (let i = 0; i < count; i++) {
    const start = (netNum + i * step) >>> 0;
    const bcast = (start + step - 1) >>> 0;
    const first = targetPrefix >= 31 ? start : (start + 1) >>> 0;
    const last = targetPrefix >= 31 ? bcast : (bcast - 1) >>> 0;
    out.push({
      cidr: `${uint32ToIp(start)}/${targetPrefix}`,
      range: `${uint32ToIp(first)} - ${uint32ToIp(last)}`,
      broadcast: uint32ToIp(bcast),
    });
  }
  return out;
}

// Common enterprise network & virtualization OUI vendor prefixes
const COMMON_OUI_VENDORS: Record<string, string> = {
  '00000C': 'Cisco Systems',
  '000142': 'Cisco Systems',
  '001B54': 'Cisco Systems',
  '002699': 'Cisco Systems',
  '3C08F6': 'Cisco Systems',
  '68BDAB': 'Cisco Systems',
  '00E0FC': 'Huawei Technologies',
  '001882': 'Huawei Technologies',
  '00259E': 'Huawei Technologies',
  '4846FB': 'Huawei Technologies',
  '70723C': 'Huawei Technologies',
  'D46AA8': 'Huawei Technologies',
  '000FE2': 'H3C / New H3C Technologies',
  '3822D6': 'H3C / New H3C Technologies',
  '74258A': 'H3C / New H3C Technologies',
  'C4CA2B': 'H3C / New H3C Technologies',
  '00D0F8': 'Ruijie Networks',
  '58696C': 'Ruijie Networks',
  '800588': 'Ruijie Networks',
  '000585': 'Juniper Networks',
  '288A1C': 'Juniper Networks',
  '001C73': 'Arista Networks',
  '28993A': 'Arista Networks',
  '4C5E0C': 'MikroTik',
  'D4CA6D': 'MikroTik',
  '000C29': 'VMware (ESXi / Workstation)',
  '005056': 'VMware (vSphere)',
  '000569': 'VMware',
  '080027': 'Oracle VirtualBox',
  '525400': 'QEMU / KVM / Proxmox',
  '00155D': 'Microsoft Hyper-V',
  'BC2411': 'Proxmox Server Solutions',
  '00163E': 'Xen / Alibaba Cloud ECS',
  '0242AC': 'Docker Container Bridge',
  '001B21': 'Intel Corporate',
  '3C970E': 'Intel / Lenovo',
  'A0369F': 'Intel Ethernet',
  'B49691': 'Intel Ethernet',
  '00E04C': 'Realtek Semiconductor',
  '1866DA': 'Dell Inc.',
  'F01FAF': 'Dell Inc.',
  '3CA82A': 'Hewlett Packard Enterprise',
  '9457A5': 'Hewlett Packard Enterprise',
  '002590': 'Supermicro',
  'AC1F6B': 'Supermicro',
  '0418D6': 'Ubiquiti Networks',
  '788A20': 'Ubiquiti Networks',
  '50C7BF': 'TP-Link',
  'B0BE76': 'TP-Link',
  'B827EB': 'Raspberry Pi Foundation',
  'DC4427': 'Raspberry Pi Trading',
  'E45F01': 'Raspberry Pi Trading',
  '3C22FB': 'Apple Inc.',
  'F01898': 'Apple Inc.',
};

export function convertMacAddress(raw: string): MacConversionResult | null {
  const hex = raw.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (hex.length !== 12) return null;

  const pairs = hex.match(/.{2}/g)!;
  const quads = hex.match(/.{4}/g)!;
  const firstByte = parseInt(pairs[0], 16);
  const oui = hex.slice(0, 6);
  const ouiColon = `${pairs[0]}:${pairs[1]}:${pairs[2]}`;

  return {
    valid: true,
    colonUpper: pairs.join(':'),
    colonLower: pairs.join(':').toLowerCase(),
    hyphenUpper: pairs.join('-'),
    ciscoDot: quads.join('.').toLowerCase(),
    huaweiHyphen: quads.join('-').toLowerCase(),
    plainHex: hex.toLowerCase(),
    oui: ouiColon,
    vendor: COMMON_OUI_VENDORS[oui] || 'Unknown / Private OUI',
    isMulticast: (firstByte & 1) === 1,
    isLocallyAdministered: (firstByte & 2) === 2,
  };
}

export function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function decodeBase64Utf8(b64: string): string {
  const binary = atob(b64.trim());
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export function textToHex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ');
}

export function hexToText(hexStr: string): string {
  const clean = hexStr.replace(/[^0-9a-fA-F]/g, '');
  if (clean.length % 2 !== 0) {
    throw new Error('Hex length must be even');
  }
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < clean.length; i += 2) {
    bytes[i / 2] = parseInt(clean.slice(i, i + 2), 16);
  }
  return new TextDecoder().decode(bytes);
}

export function generateStrongPassword(
  length = 20,
  opts = { upper: true, lower: true, digits: true, symbols: true }
): string {
  let chars = '';
  if (opts.upper) chars += 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  if (opts.lower) chars += 'abcdefghijkmnopqrstuvwxyz';
  if (opts.digits) chars += '23456789';
  if (opts.symbols) chars += '!@#$%^&*-_=+?';
  if (!chars) chars = 'abcdefghijkmnopqrstuvwxyz23456789';

  const arr = new Uint32Array(Math.max(6, Math.min(128, length)));
  crypto.getRandomValues(arr);
  let out = '';
  for (let i = 0; i < arr.length; i++) {
    out += chars[arr[i] % chars.length];
  }
  return out;
}

function parseCronField(field: string, min: number, max: number): Set<number> | null {
  const set = new Set<number>();
  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) return null;
    const [rangePart, stepPart] = trimmed.split('/');
    const step = stepPart ? parseInt(stepPart, 10) : 1;
    if (Number.isNaN(step) || step <= 0) return null;

    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-');
      start = parseInt(a, 10);
      end = parseInt(b, 10);
    } else {
      start = parseInt(rangePart, 10);
      end = stepPart ? max : start;
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start < min || end > max || start > end) {
      return null;
    }
    for (let v = start; v <= end; v += step) {
      set.add(v);
    }
  }
  return set.size > 0 ? set : null;
}

export function computeNextCronRuns(expr: string, count = 5): string[] | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const mins = parseCronField(parts[0], 0, 59);
  const hours = parseCronField(parts[1], 0, 23);
  const doms = parseCronField(parts[2], 1, 31);
  const months = parseCronField(parts[3], 1, 12);
  const dows = parseCronField(parts[4], 0, 7);
  if (!mins || !hours || !doms || !months || !dows) return null;
  if (dows.has(7)) dows.add(0);

  const runs: string[] = [];
  const cur = new Date();
  cur.setSeconds(0, 0);
  cur.setMinutes(cur.getMinutes() + 1);

  // Scan up to 1 year (525600 minutes) safely
  const limit = 525600;
  for (let i = 0; i < limit && runs.length < count; i++) {
    if (
      months.has(cur.getMonth() + 1) &&
      doms.has(cur.getDate()) &&
      dows.has(cur.getDay()) &&
      hours.has(cur.getHours()) &&
      mins.has(cur.getMinutes())
    ) {
      const pad = (n: number) => String(n).padStart(2, '0');
      runs.push(
        `${cur.getFullYear()}-${pad(cur.getMonth() + 1)}-${pad(cur.getDate())} ${pad(cur.getHours())}:${pad(cur.getMinutes())}`
      );
    }
    cur.setMinutes(cur.getMinutes() + 1);
  }
  return runs;
}
