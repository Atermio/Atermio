/**
 * OS, process, network socket, disk, mount, and Windows PowerShell structured output parsers.
 */

import type { CellTone, StructuredMetricSummary, StructuredOutputData, StructuredRow } from './types';
import { parseFixedWidthColumns, parseFixedWidthTable, parseHumanSizeToBytes, usagePercentToTone } from './common';

export function parseDfOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex((l) => /^Filesystem\s+/i.test(l.trim()) && /Mounted on/i.test(l));
  if (headerIdx < 0) return null;

  const headerLine = lines[headerIdx].trim();
  const hasType = /\bType\b/i.test(headerLine);
  const hasInodes = /\biused\b/i.test(headerLine) && (/\bifree\b/i.test(headerLine) || /%iused/i.test(headerLine));
  const pctHeader = /\bCapacity\b/i.test(headerLine) ? 'Capacity' : 'Use%';
  const headers = hasInodes
    ? hasType
      ? ['Filesystem', 'Type', 'Size', 'Used', 'Avail', pctHeader, 'iused', 'ifree', '%iused', 'Mounted on']
      : ['Filesystem', 'Size', 'Used', 'Avail', pctHeader, 'iused', 'ifree', '%iused', 'Mounted on']
    : hasType
    ? ['Filesystem', 'Type', 'Size', 'Used', 'Avail', pctHeader, 'Mounted on']
    : ['Filesystem', 'Size', 'Used', 'Avail', pctHeader, 'Mounted on'];
  const minCols = headers.length;
  const pctCol = hasType ? 5 : 4;
  // Number of columns strictly following the capacity/use% token before Mounted on (plus 1 for Mounted on itself)
  const afterPctCols = hasInodes ? 4 : 1;

  const isPctOrDash = (tok: string): boolean => /^(?:\d+(?:\.\d+)?%|-|N\/A)$/i.test(tok);
  const isSizeOrNum = (tok: string): boolean =>
    /^(?:\d+(?:\.\d+)?(?:[kmgtpe]i?b?|bi?)?|-|N\/A)$/i.test(tok);

  const rows: StructuredRow[] = [];
  let alertCount = 0;

  // Handle wrapped filesystem lines (long LVM/NFS paths split across 2 lines)
  for (let i = headerIdx + 1; i < lines.length; i++) {
    let line = lines[i].trim();
    if (!line) continue;
    let parts = line.split(/\s+/);
    if (parts.length === 1 && i + 1 < lines.length) {
      const nextTrim = lines[i + 1].trim();
      if (nextTrim && nextTrim.split(/\s+/).length >= minCols - 1) {
        line = `${line} ${nextTrim}`;
        parts = line.split(/\s+/);
        i++;
      }
    }
    if (parts.length < minCols) continue;

    // Anchor on the numeric Size/Used/Avail/Pct (and optional iused/ifree/%iused) tuple so
    // filesystems with spaces (e.g. macOS `map auto_home`, SMB shares) AND mount points with
    // spaces (e.g. `/Volumes/My External Drive`) are both preserved accurately.
    let anchorPctIdx = -1;
    let fallbackPctIdx = -1;
    const minAnchorIdx = hasType ? 5 : 4;
    const maxAnchorIdx = parts.length - 1 - afterPctCols;
    for (let idx = minAnchorIdx; idx <= maxAnchorIdx; idx++) {
      if (
        !isPctOrDash(parts[idx]) ||
        !isSizeOrNum(parts[idx - 1]) ||
        !isSizeOrNum(parts[idx - 2]) ||
        !isSizeOrNum(parts[idx - 3])
      ) {
        continue;
      }
      if (
        hasInodes &&
        (!isSizeOrNum(parts[idx + 1]) ||
          !isSizeOrNum(parts[idx + 2]) ||
          !isPctOrDash(parts[idx + 3]))
      ) {
        continue;
      }
      if (fallbackPctIdx < 0) fallbackPctIdx = idx;
      if (parts[idx + afterPctCols]?.startsWith('/')) {
        anchorPctIdx = idx;
        break;
      }
    }
    if (anchorPctIdx < 0) anchorPctIdx = fallbackPctIdx;

    let fixed: string[];
    if (anchorPctIdx >= minAnchorIdx) {
      const leftStop = hasType ? anchorPctIdx - 4 : anchorPctIdx - 3;
      const fsName = parts.slice(0, leftStop).join(' ');
      const mountPoint = parts.slice(anchorPctIdx + afterPctCols).join(' ');
      fixed = [fsName];
      if (hasType) fixed.push(parts[anchorPctIdx - 4]);
      fixed.push(
        parts[anchorPctIdx - 3],
        parts[anchorPctIdx - 2],
        parts[anchorPctIdx - 1],
        parts[anchorPctIdx]
      );
      if (hasInodes) {
        fixed.push(parts[anchorPctIdx + 1], parts[anchorPctIdx + 2], parts[anchorPctIdx + 3]);
      }
      fixed.push(mountPoint);
    } else {
      // Fallback: classic positional split preserving spaces in mount point
      fixed = parts.slice(0, minCols - 1);
      fixed.push(parts.slice(minCols - 1).join(' '));
    }

    const pctMatch = fixed[pctCol].match(/^(\d+(?:\.\d+)?)%$/);
    const pct = pctMatch ? Math.min(100, Math.max(0, parseFloat(pctMatch[1]))) : undefined;
    const tone: CellTone = pct !== undefined ? usagePercentToTone(pct) : 'default';
    if (tone === 'error' || tone === 'warn') alertCount++;

    rows.push({
      cells: fixed,
      usagePercent: pct,
      tone,
    });
  }

  if (rows.length === 0) return null;
  return {
    kind: 'df',
    headers,
    rows,
    alertCount,
  };
}

export function parseFreeOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) => /\btotal\b/i.test(l) && /\bused\b/i.test(l) && /\bfree\b/i.test(l)
  );
  if (headerIdx < 0) return null;

  const headerTokens = lines[headerIdx].trim().split(/\s+/);
  const headers = ['Resource', ...headerTokens];
  const rows: StructuredRow[] = [];
  const metrics: StructuredMetricSummary[] = [];
  let alertCount = 0;

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^([A-Za-z]+):\s+(.+)$/);
    if (!m) continue;
    const label = m[1];
    const values = m[2].split(/\s+/);
    if (values.length < 2) continue;

    const padded = [label, ...values];
    while (padded.length < headers.length) padded.push('—');

    const totalB = parseHumanSizeToBytes(values[0]);
    const usedB = parseHumanSizeToBytes(values[1]);
    let pct = 0;
    if (totalB && totalB > 0 && usedB !== null) {
      pct = Math.min(100, Math.max(0, Math.round((usedB / totalB) * 100)));
    }
    const tone: CellTone = totalB && totalB > 0 ? usagePercentToTone(pct) : 'muted';
    if (tone === 'error' || tone === 'warn') alertCount++;

    const availIdx = headerTokens.findIndex((h) => /^avail/i.test(h));
    metrics.push({
      label,
      totalText: values[0],
      usedText: values[1],
      availText: availIdx >= 0 && values[availIdx] ? values[availIdx] : values[2],
      usagePercent: pct,
      tone,
    });

    rows.push({
      cells: padded.slice(0, headers.length),
      usagePercent: totalB && totalB > 0 ? pct : undefined,
      tone,
    });
  }

  if (rows.length === 0) return null;
  return {
    kind: 'free',
    headers,
    rows,
    metrics,
    alertCount,
  };
}

export function parseSocketsOutput(lines: string[]): StructuredOutputData | null {
  const ssHeaderIdx = lines.findIndex(
    (l) => /\bNetid\b/i.test(l) && /\bState\b/i.test(l) && /Local Address/i.test(l)
  );
  if (ssHeaderIdx >= 0) {
    const headers = ['Netid', 'State', 'Local Address:Port', 'Peer Address:Port', 'Process'];
    const rows: StructuredRow[] = [];
    for (let i = ssHeaderIdx + 1; i < lines.length; i++) {
      const parts = lines[i].trim().split(/\s+/);
      if (parts.length < 5) continue;
      // Standard `ss -tulnp`: Netid State Recv-Q Send-Q Local Peer [Process...]
      const netid = parts[0];
      const state = parts[1];
      const localAddr = parts[4];
      const peerAddr = parts[5] || '*:*';
      const processInfo = parts.length > 6 ? parts.slice(6).join(' ') : '—';
      const tone: CellTone =
        state.toUpperCase() === 'LISTEN'
          ? 'ok'
          : state.toUpperCase().startsWith('ESTAB')
          ? 'info'
          : 'muted';
      rows.push({
        cells: [netid, state, localAddr, peerAddr, processInfo],
        tone,
        statusCol: 1,
      });
    }
    if (rows.length > 0) {
      return { kind: 'sockets', headers, rows, alertCount: 0 };
    }
  }

  const netstatHeaderIdx = lines.findIndex(
    (l) => /^Proto\s+/i.test(l.trim()) && /Local Address/i.test(l)
  );
  if (netstatHeaderIdx >= 0) {
    const headerLine = lines[netstatHeaderIdx];
    const isWindowsNetstat = !/Recv-Q/i.test(headerLine);
    const hasPidCol = /\bPID\b/i.test(headerLine);
    const headers = isWindowsNetstat
      ? hasPidCol
        ? ['Proto', 'Local Address', 'Foreign Address', 'State', 'PID']
        : ['Proto', 'Local Address', 'Foreign Address', 'State']
      : ['Proto', 'Local Address', 'Foreign Address', 'State', 'PID / Program'];
    const rows: StructuredRow[] = [];
    for (let i = netstatHeaderIdx + 1; i < lines.length; i++) {
      const parts = lines[i].trim().split(/\s+/);
      if (parts.length < 3) continue;
      const proto = parts[0];
      if (!/^(tcp|udp|raw)/i.test(proto)) continue;

      let localAddr: string;
      let foreignAddr: string;
      let state = '—';
      let proc = '—';

      if (isWindowsNetstat) {
        localAddr = parts[1] || '—';
        foreignAddr = parts[2] || '—';
        if (parts.length >= 5) {
          state = parts[3];
          proc = parts[4];
        } else if (parts.length === 4) {
          if (/^\d+$/.test(parts[3])) {
            proc = parts[3];
          } else {
            state = parts[3];
          }
        }
      } else {
        if (parts.length < 5) continue;
        localAddr = parts[3];
        foreignAddr = parts[4];
        if (parts.length >= 7) {
          state = parts[5];
          proc = parts.slice(6).join(' ');
        } else if (parts.length === 6) {
          if (/^[A-Z_]+$/.test(parts[5])) {
            state = parts[5];
          } else {
            proc = parts[5];
          }
        }
      }

      const stU = state.toUpperCase();
      const tone: CellTone =
        stU === 'LISTEN' || stU === 'LISTENING'
          ? 'ok'
          : stU.startsWith('ESTAB')
          ? 'info'
          : stU === 'CLOSE_WAIT' || stU === 'SYN_RECV'
          ? 'warn'
          : 'muted';
      rows.push({
        cells: headers.length === 4 ? [proto, localAddr, foreignAddr, state] : [proto, localAddr, foreignAddr, state, proc],
        tone,
        statusCol: 3,
      });
    }
    if (rows.length > 0) {
      return { kind: 'sockets', headers, rows, alertCount: 0 };
    }
  }

  return null;
}

export function parsePsOutput(lines: string[]): StructuredOutputData | null {
  // 1. BSD-style `ps aux`
  const auxIdx = lines.findIndex((l) => /^USER\s+PID\s+%CPU\s+%MEM\b/i.test(l.trim()));
  if (auxIdx >= 0) {
    const headers = ['USER', 'PID', '%CPU', '%MEM', 'RSS', 'STAT', 'TIME', 'COMMAND'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = auxIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 11 || !/^\d+$/.test(parts[1])) continue;
      const user = parts[0];
      const pid = parts[1];
      const cpu = parts[2];
      const mem = parts[3];
      const rss = parts[5];
      const stat = parts[7];
      const time = parts[9];
      const commandText = parts.slice(10).join(' ');
      const cpuNum = parseFloat(cpu);
      const memNum = parseFloat(mem);
      let tone: CellTone = 'default';
      if (stat.startsWith('Z') || (!Number.isNaN(cpuNum) && cpuNum >= 80) || (!Number.isNaN(memNum) && memNum >= 50)) {
        tone = 'error';
        alertCount++;
      } else if (
        stat.startsWith('D') ||
        (!Number.isNaN(cpuNum) && cpuNum >= 40) ||
        (!Number.isNaN(memNum) && memNum >= 25)
      ) {
        tone = 'warn';
        alertCount++;
      } else if (stat.startsWith('R')) {
        tone = 'ok';
      }
      rows.push({
        cells: [user, pid, cpu, mem, rss, stat, time, commandText],
        tone,
        statusCol: 5,
      });
    }
    if (rows.length > 0) {
      return { kind: 'ps', headers, rows, alertCount };
    }
  }

  // 2. SysV-style `ps -ef`
  const efIdx = lines.findIndex(
    (l) => /^UID\s+PID\s+PPID\s+C\b/i.test(l.trim()) && /\bCMD\b/i.test(l)
  );
  if (efIdx >= 0) {
    const headers = ['UID', 'PID', 'PPID', 'C', 'STIME', 'TIME', 'CMD'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = efIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 8 || !/^\d+$/.test(parts[1])) continue;
      const uid = parts[0];
      const pid = parts[1];
      const ppid = parts[2];
      const cpu = parts[3];
      const stime = parts[4];
      const time = parts[6];
      const cmd = parts.slice(7).join(' ');
      const cpuNum = parseFloat(cpu);
      let tone: CellTone = 'default';
      if (/<defunct>/i.test(cmd) || (!Number.isNaN(cpuNum) && cpuNum >= 80)) {
        tone = 'error';
        alertCount++;
      } else if (!Number.isNaN(cpuNum) && cpuNum >= 40) {
        tone = 'warn';
        alertCount++;
      }
      rows.push({
        cells: [uid, pid, ppid, cpu, stime, time, cmd],
        tone,
      });
    }
    if (rows.length > 0) {
      return { kind: 'ps', headers, rows, alertCount };
    }
  }

  return null;
}

const SYSTEMD_LOAD_STATES = new Set([
  'loaded',
  'not-found',
  'bad-setting',
  'error',
  'masked',
  'stub',
  'merged',
]);

export function parseSystemctlOutput(lines: string[]): StructuredOutputData | null {
  // 1. `systemctl list-timers` (`NEXT  LEFT  LAST  PASSED  UNIT  ACTIVATES`)
  const timerHeaderIdx = lines.findIndex(
    (l) => /^NEXT\s+LEFT\s+LAST\s+PASSED\s+UNIT\b/i.test(l.trim())
  );
  if (timerHeaderIdx >= 0) {
    const bodyLines: string[] = [];
    for (let i = timerHeaderIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      if (/^(?:\d+\s+timers\s+listed|Pass\s+--all)/i.test(trimmed)) break;
      bodyLines.push(lines[i]);
    }
    const parsed = parseFixedWidthTable(lines[timerHeaderIdx], bodyLines);
    if (parsed) {
      const nextIdx = parsed.headers.findIndex((h) => /^NEXT$/i.test(h));
      const rows: StructuredRow[] = parsed.rawRows.map((cells) => {
        const nextVal = (nextIdx >= 0 ? cells[nextIdx] : '').trim().toLowerCase();
        const isScheduled = Boolean(nextVal && nextVal !== 'n/a' && nextVal !== '-' && nextVal !== '—');
        return {
          cells,
          tone: isScheduled ? 'ok' : 'muted',
          statusCol: nextIdx >= 0 ? nextIdx : undefined,
        };
      });
      if (rows.length > 0) {
        return { kind: 'systemctl', headers: parsed.headers, rows, alertCount: 0 };
      }
    }
  }

  // 2. `systemctl list-units` / `systemctl --failed`
  const headerIdx = lines.findIndex((l) => /^UNIT\s+LOAD\s+ACTIVE\s+SUB\b/i.test(l.trim()));
  if (headerIdx < 0) return null;

  const headers = ['UNIT', 'LOAD', 'ACTIVE', 'SUB', 'DESCRIPTION'];
  const rows: StructuredRow[] = [];
  let alertCount = 0;

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (
      /^(?:Legend:|LOAD\s*=|ACTIVE\s*=|SUB\s*=|\d+\s+loaded\s+units\s+listed|To show all)/i.test(
        trimmed
      )
    ) {
      break;
    }
    const cleaned = trimmed.replace(/^[●×*•]\s*/, '');
    const parts = cleaned.split(/\s+/);
    if (parts.length < 4) continue;
    const loadLower = parts[1].toLowerCase();
    if (!SYSTEMD_LOAD_STATES.has(loadLower)) continue;

    const unit = parts[0];
    const load = parts[1];
    const active = parts[2];
    const sub = parts[3];
    const desc = parts.slice(4).join(' ') || '—';

    const activeL = active.toLowerCase();
    const subL = sub.toLowerCase();
    let tone: CellTone;
    if (
      activeL === 'failed' ||
      subL === 'failed' ||
      loadLower === 'error' ||
      loadLower === 'not-found' ||
      loadLower === 'bad-setting'
    ) {
      tone = 'error';
      alertCount++;
    } else if (
      activeL === 'activating' ||
      activeL === 'deactivating' ||
      activeL === 'reloading' ||
      subL === 'auto-restart'
    ) {
      tone = 'warn';
      alertCount++;
    } else if (activeL === 'active') {
      tone = 'ok';
    } else {
      tone = 'muted';
    }

    rows.push({
      cells: [unit, load, active, sub, desc],
      tone,
      statusCol: 2,
    });
  }

  if (rows.length === 0) return null;
  return { kind: 'systemctl', headers, rows, alertCount };
}

export function parseIpAddrOutput(lines: string[], cmdLower: string): StructuredOutputData | null {
  // 1. Full `ip addr` / `ip a` multi-line interface stanzas (`1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 ...`)
  const hasFullStanzas = lines.some((l) => /^\d+:\s+[^:\s]+:\s+<[^>]*>/.test(l.trim()));
  if (hasFullStanzas) {
    const headers = ['Interface', 'State', 'IPv4', 'IPv6', 'MAC / MTU'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;

    let curName = '';
    let curState = 'UNKNOWN';
    let curMtu = '';
    let curMac = '';
    let curIpv4: string[] = [];
    let curIpv6: string[] = [];

    const flush = () => {
      if (!curName) return;
      const stU = curState.toUpperCase();
      let tone: CellTone = 'muted';
      if (stU === 'UP') {
        tone = 'ok';
      } else if (stU === 'DOWN' || stU === 'LOWERLAYERDOWN') {
        tone = 'warn';
        alertCount++;
      } else if (stU === 'UNKNOWN' && curName === 'lo') {
        tone = 'info';
      }
      const macMtu = [curMac, curMtu ? `mtu ${curMtu}` : ''].filter(Boolean).join(' · ') || '—';
      rows.push({
        cells: [
          curName,
          curState,
          curIpv4.length > 0 ? curIpv4.join(', ') : '—',
          curIpv6.length > 0 ? curIpv6.join(', ') : '—',
          macMtu,
        ],
        tone,
        statusCol: 1,
      });
    };

    for (const line of lines) {
      const trimmed = line.trim();
      const hdr = trimmed.match(/^\d+:\s+([^:\s]+):\s+<([^>]*)>(.*)$/);
      if (hdr) {
        flush();
        curName = hdr[1];
        const rest = hdr[3] || '';
        const stM = rest.match(/\bstate\s+(\S+)/i);
        curState = stM ? stM[1] : /\bUP\b/.test(hdr[2]) ? 'UP' : 'DOWN';
        const mtuM = rest.match(/\bmtu\s+(\d+)/i);
        curMtu = mtuM ? mtuM[1] : '';
        curMac = '';
        curIpv4 = [];
        curIpv6 = [];
        continue;
      }
      if (!curName) continue;
      const linkM = trimmed.match(/^link\/\S+\s+([0-9a-f]{2}(?::[0-9a-f]{2}){5})/i);
      if (linkM && !curMac) {
        curMac = linkM[1];
        continue;
      }
      const inet4M = trimmed.match(/^inet\s+(\S+)/);
      if (inet4M) {
        curIpv4.push(inet4M[1]);
        continue;
      }
      const inet6M = trimmed.match(/^inet6\s+(\S+)/);
      if (inet6M) {
        curIpv6.push(inet6M[1]);
      }
    }
    flush();

    if (rows.length > 0) {
      return { kind: 'ip_addr', headers, rows, alertCount };
    }
  }

  // 2. Brief `ip -br addr` / `ip -br a` / `ip -br link`
  if (/\bip\b/.test(cmdLower) && /(?:-br\b|--brief\b)/.test(cmdLower)) {
    const headers = ['Interface', 'State', 'IPv4', 'IPv6 / MAC'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      const m = trimmed.match(
        /^([A-Za-z0-9_.:@-]+)\s+(UP|DOWN|UNKNOWN|LOWERLAYERDOWN|DORMANT|TESTING|NOTPRESENT)(?:\s+(.*))?$/
      );
      if (!m) continue;
      const iface = m[1];
      const state = m[2];
      const extras = (m[3] || '').trim() ? (m[3] || '').trim().split(/\s+/) : [];
      const ipv4s: string[] = [];
      const others: string[] = [];
      for (const tok of extras) {
        if (/^\d{1,3}(?:\.\d{1,3}){3}(?:\/\d+)?$/.test(tok)) {
          ipv4s.push(tok);
        } else if (!tok.startsWith('<')) {
          others.push(tok);
        }
      }
      let tone: CellTone = 'muted';
      if (state === 'UP') {
        tone = 'ok';
      } else if (state === 'DOWN' || state === 'LOWERLAYERDOWN') {
        tone = 'warn';
        alertCount++;
      } else if (state === 'UNKNOWN' && iface === 'lo') {
        tone = 'info';
      }
      rows.push({
        cells: [
          iface,
          state,
          ipv4s.length > 0 ? ipv4s.join(', ') : '—',
          others.length > 0 ? others.join(', ') : '—',
        ],
        tone,
        statusCol: 1,
      });
    }
    if (rows.length > 0) {
      return { kind: 'ip_addr', headers, rows, alertCount };
    }
  }

  return null;
}

export function parseLsblkOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex((l) => {
    const t = l.trim();
    return (
      /^NAME\s+/i.test(t) &&
      (/\bMAJ:MIN\b/i.test(t) || /\bFSTYPE\b/i.test(t) || (/\bSIZE\b/i.test(t) && /\bTYPE\b/i.test(t)))
    );
  });
  if (headerIdx < 0) return null;

  const headerLine = lines[headerIdx];

  // 1. Standard `lsblk` (`NAME MAJ:MIN RM SIZE RO TYPE MOUNTPOINT(S)`)
  if (/\bMAJ:MIN\b/i.test(headerLine) && /\bTYPE\b/i.test(headerLine)) {
    const headers = ['NAME', 'MAJ:MIN', 'RM', 'SIZE', 'RO', 'TYPE', 'MOUNTPOINT'];
    const rows: StructuredRow[] = [];
    for (let i = headerIdx + 1; i < lines.length; i++) {
      const m = lines[i].match(
        /^([\s│├└─|`+-]*\S+)\s+(\d+:\d+)\s+([01])\s+(\S+)\s+([01])\s+(\S+)(?:\s+(.*))?$/
      );
      if (!m) continue;
      const devType = m[6].toLowerCase();
      const tone: CellTone =
        devType === 'disk'
          ? 'info'
          : devType === 'lvm' || devType === 'crypt' || devType.startsWith('raid')
          ? 'ok'
          : devType === 'loop' || devType === 'rom'
          ? 'muted'
          : 'default';
      rows.push({
        cells: [m[1].trimEnd(), m[2], m[3], m[4], m[5], m[6], (m[7] || '').trim() || '—'],
        tone,
        statusCol: 5,
      });
    }
    if (rows.length > 0) {
      return { kind: 'lsblk', headers, rows, alertCount: 0 };
    }
  }

  // 2. `lsblk -f` / custom fixed-width `lsblk -o ...`
  const headerCols: Array<{ name: string; start: number }> = [];
  const tokenRe = /\S+/g;
  let tm: RegExpExecArray | null;
  while ((tm = tokenRe.exec(headerLine)) !== null) {
    headerCols.push({ name: tm[0], start: tm.index });
  }
  if (headerCols.length < 3) return null;

  const headers = headerCols.map((c) => c.name);
  const pctCol = headers.findIndex((h) => /^FSUSE%$/i.test(h));
  const typeCol = headers.findIndex((h) => /^TYPE$/i.test(h));
  const rows: StructuredRow[] = [];
  let alertCount = 0;

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cells: string[] = [];
    for (let c = 0; c < headerCols.length; c++) {
      const start = headerCols[c].start;
      const end = c + 1 < headerCols.length ? headerCols[c + 1].start : line.length;
      const raw = start < line.length ? line.slice(start, Math.min(end, line.length)) : '';
      cells.push(c === 0 ? raw.trimEnd() || '—' : raw.trim() || '—');
    }
    if (!cells.some((v) => v !== '—')) continue;
    let tone: CellTone = 'default';
    let usagePercent: number | undefined;
    if (pctCol >= 0) {
      const pm = (cells[pctCol] || '').match(/^(\d+(?:\.\d+)?)%$/);
      if (pm) {
        usagePercent = Math.min(100, Math.max(0, parseFloat(pm[1])));
        tone = usagePercentToTone(usagePercent);
        if (tone === 'error' || tone === 'warn') alertCount++;
      }
    } else if (typeCol >= 0) {
      const dt = (cells[typeCol] || '').toLowerCase();
      tone = dt === 'disk' ? 'info' : dt === 'lvm' ? 'ok' : dt === 'loop' ? 'muted' : 'default';
    }
    rows.push({
      cells,
      usagePercent,
      tone,
      statusCol: typeCol >= 0 ? typeCol : undefined,
    });
  }

  if (rows.length === 0) return null;
  return { kind: 'lsblk', headers, rows, alertCount };
}

export function parseWinServicesOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) => /^Status\s+Name\s+DisplayName\b/i.test(l.trim())
  );
  if (headerIdx < 0) return null;
  const bodyLines = lines
    .slice(headerIdx + 1)
    .filter((l) => !/^[-=\s]+$/.test(l.trim()));
  const parsed = parseFixedWidthTable(lines[headerIdx], bodyLines);
  if (!parsed) return null;
  const statusIdx = parsed.headers.findIndex((h) => /^Status$/i.test(h));
  let alertCount = 0;
  const rows: StructuredRow[] = [];
  for (const cells of parsed.rawRows) {
    const st = (statusIdx >= 0 ? cells[statusIdx] : '').trim();
    const stL = st.toLowerCase();
    if (!st || !/^(?:running|stopped|paused|startpending|stoppending|continuepending|pausepending)$/i.test(st)) {
      continue;
    }
    const tone: CellTone =
      stL === 'running'
        ? 'ok'
        : stL === 'stopped'
        ? 'muted'
        : 'warn';
    if (tone === 'warn') alertCount++;
    rows.push({
      cells,
      tone,
      statusCol: statusIdx >= 0 ? statusIdx : undefined,
    });
  }
  if (rows.length === 0) return null;
  return { kind: 'win_services', headers: parsed.headers, rows, alertCount };
}

export function parseWinProcessesOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) => /\bHandles\b/i.test(l) && /\bWS\(K\)/i.test(l) && /\bId\b/.test(l) && /\bProcessName\b/i.test(l)
  );
  if (headerIdx < 0) return null;

  // PowerShell right-aligned table separator (`-------  ------  ----- ...`) defines exact column bounds
  const sepLine = lines[headerIdx + 1] || '';
  const hasDashes = /^[\s-]+$/.test(sepLine) && sepLine.includes('--');
  const colBounds: Array<{ name: string; start: number; end: number }> = [];

  if (hasDashes) {
    const headerLine = lines[headerIdx];
    const dashRe = /-+/g;
    let m: RegExpExecArray | null;
    const rawSpans: Array<{ start: number; end: number }> = [];
    while ((m = dashRe.exec(sepLine)) !== null) {
      rawSpans.push({ start: m.index, end: m.index + m[0].length });
    }
    for (let i = 0; i < rawSpans.length; i++) {
      const start = i === 0 ? 0 : rawSpans[i - 1].end;
      const end = i === rawSpans.length - 1 ? Math.max(headerLine.length, rawSpans[i].end) : rawSpans[i].end;
      const name = headerLine.slice(start, Math.min(end, headerLine.length)).trim();
      if (name) {
        colBounds.push({ name, start, end: i === rawSpans.length - 1 ? Number.MAX_SAFE_INTEGER : end });
      }
    }
  }
  if (colBounds.length < 4) return null;

  const headers = colBounds.map((c) => c.name);
  const wsIdx = headers.findIndex((h) => /^WS\(K\)$/i.test(h));
  const idIdx = headers.findIndex((h) => /^Id$/i.test(h));
  const rows: StructuredRow[] = [];
  let alertCount = 0;

  for (let i = headerIdx + 2; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cells = colBounds.map((col, idx) => {
      const slice =
        col.start < line.length
          ? line.slice(col.start, idx === colBounds.length - 1 ? line.length : Math.min(col.end, line.length)).trim()
          : '';
      return slice || '—';
    });
    const pid = idIdx >= 0 ? cells[idIdx] : '';
    if (idIdx >= 0 && !/^\d+$/.test(pid)) continue;

    const wsK = wsIdx >= 0 ? parseFloat(cells[wsIdx].replace(/,/g, '')) : NaN;
    let tone: CellTone = 'default';
    if (!Number.isNaN(wsK)) {
      if (wsK >= 2_097_152) {
        tone = 'error';
        alertCount++;
      } else if (wsK >= 1_048_576) {
        tone = 'warn';
        alertCount++;
      } else if (wsK >= 262_144) {
        tone = 'info';
      }
    }
    rows.push({
      cells,
      tone,
      statusCol: wsIdx >= 0 && (tone === 'warn' || tone === 'error') ? wsIdx : undefined,
    });
  }

  if (rows.length === 0) return null;
  return { kind: 'win_processes', headers, rows, alertCount };
}

const PSEUDO_FSTYPES = new Set([
  'proc',
  'sysfs',
  'tmpfs',
  'devtmpfs',
  'devpts',
  'cgroup',
  'cgroup2',
  'securityfs',
  'pstore',
  'efivarfs',
  'bpf',
  'tracefs',
  'debugfs',
  'hugetlbfs',
  'mqueue',
  'autofs',
  'configfs',
  'fusectl',
  'overlay',
  'nsfs',
  'ramfs',
  'rpc_pipefs',
]);

function gradeMountTone(fstype: string, options: string): CellTone {
  const fsL = fstype.toLowerCase();
  const opts = options.toLowerCase().split(',');
  if (opts.includes('ro') && !PSEUDO_FSTYPES.has(fsL) && fsL !== 'squashfs' && fsL !== 'iso9660') {
    return 'warn';
  }
  if (/^(?:nfs|nfs4|cifs|smb|smb3|sshfs|glusterfs|ceph|fuse\.sshfs)/.test(fsL)) {
    return 'info';
  }
  if (PSEUDO_FSTYPES.has(fsL) || fsL === 'squashfs') {
    return 'muted';
  }
  return 'ok';
}

export function parseMountPointsOutput(lines: string[]): StructuredOutputData | null {
  // 1. Linux `findmnt` (`TARGET  SOURCE  FSTYPE  OPTIONS`)
  const fmIdx = lines.findIndex(
    (l) => /^TARGET\s+SOURCE\s+FSTYPE\b/i.test(l.trim())
  );
  if (fmIdx >= 0) {
    const headerLine = lines[fmIdx];
    const cols = parseFixedWidthColumns(headerLine);
    if (cols.length >= 3) {
      const headers = cols.map((c) => c.name);
      const fsIdx = headers.findIndex((h) => /^FSTYPE$/i.test(h));
      const optIdx = headers.findIndex((h) => /^OPTIONS$/i.test(h));
      const rows: StructuredRow[] = [];
      let alertCount = 0;
      for (let i = fmIdx + 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        // Preserve leading tree glyphs on TARGET (col 0) while splitting cleanly on col offsets
        const cells: string[] = [];
        for (let c = 0; c < cols.length; c++) {
          const start = cols[c].start;
          const end = c + 1 < cols.length ? cols[c + 1].start : line.length;
          const raw = start < line.length ? line.slice(start, Math.min(end, line.length)) : '';
          cells.push(c === 0 ? raw.trimEnd() || '—' : raw.trim() || '—');
        }
        if (cells[0] === '—') continue;
        const fstype = fsIdx >= 0 ? cells[fsIdx] : '';
        const options = optIdx >= 0 ? cells[optIdx] : '';
        const tone = gradeMountTone(fstype, options);
        if (tone === 'warn') alertCount++;
        rows.push({
          cells,
          tone,
          statusCol: fsIdx >= 0 ? fsIdx : undefined,
        });
      }
      if (rows.length > 0) {
        return { kind: 'mount_points', headers, rows, alertCount };
      }
    }
  }

  // 2. Classic POSIX `mount` (`<source> on <target> type <fstype> (<options>)`)
  const mountRe = /^(\S+)\s+on\s+(\/\S*)\s+type\s+(\S+)\s+\(([^)]*)\)$/;
  const matchedLines = lines.map((l) => l.trim().match(mountRe)).filter((m): m is RegExpMatchArray => Boolean(m));
  if (matchedLines.length >= 2) {
    const headers = ['TARGET', 'SOURCE', 'FSTYPE', 'OPTIONS'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (const m of matchedLines) {
      const tone = gradeMountTone(m[3], m[4]);
      if (tone === 'warn') alertCount++;
      rows.push({
        cells: [m[2], m[1], m[3], m[4]],
        tone,
        statusCol: 2,
      });
    }
    return { kind: 'mount_points', headers, rows, alertCount };
  }

  return null;
}
