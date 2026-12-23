/**
 * Network switch & routing structured output parsers (H3C Comware, Huawei VRP, Cisco IOS, Linux ip/arp).
 */

import type { CellTone, StructuredOutputData, StructuredRow } from './types';
import { IPV4_RE, isVlanPortsHeader, MAC_TOKEN_RE, parseFixedWidthColumns, parseFixedWidthTable } from './common';

export function parseSwitchInterfaceBriefOutput(lines: string[]): StructuredOutputData | null {
  // 1. Cisco IOS / Ruijie RGOS `show ip interface brief`
  const ciscoHeaderIdx = lines.findIndex(
    (l) => /^Interface\s+/i.test(l.trim()) && /IP-Address/i.test(l) && /\bStatus\b/i.test(l)
  );
  if (ciscoHeaderIdx >= 0) {
    const headers = ['Interface', 'IP-Address', 'OK?', 'Method', 'Status', 'Protocol'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = ciscoHeaderIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      // Preserve multi-word "administratively down" status token
      const normalized = trimmed.replace(/administratively\s+down/i, 'admin-down');
      const parts = normalized.split(/\s+/);
      if (parts.length < 6) continue;
      const iface = parts[0];
      const ip = parts[1];
      const ok = parts[2];
      const method = parts[3];
      const status = parts[4] === 'admin-down' ? 'admin down' : parts[4];
      const proto = parts[5];
      const stL = status.toLowerCase();
      const prL = proto.toLowerCase();
      let tone: CellTone;
      if (stL === 'up' && prL === 'up') {
        tone = 'ok';
      } else if (stL === 'admin down') {
        tone = 'muted';
      } else if (stL === 'up' && prL !== 'up') {
        tone = 'error';
        alertCount++;
      } else {
        tone = 'warn';
        alertCount++;
      }
      rows.push({
        cells: [iface, ip, ok, method, status, proto],
        tone,
        statusCol: 4,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_if', headers, rows, alertCount };
    }
  }

  // 2. H3C Comware / Huawei VRP `display interface brief`
  const h3cHeaderIdx = lines.findIndex((l) => {
    const t = l.trim();
    return (
      /^Interface\s+/i.test(t) &&
      (/\bLink\b/i.test(t) || (/\bPHY\b/i.test(t) && /\bProtocol\b/i.test(t)))
    );
  });
  if (h3cHeaderIdx >= 0) {
    const headerLine = lines[h3cHeaderIdx].trim();
    const isHuaweiPhy = /\bPHY\b/i.test(headerLine) && /\bProtocol\b/i.test(headerLine);
    const hasRouteSection = lines.some((l) => /^Interface\s+Link\s+Protocol\b/i.test(l.trim()));
    const hasBridgeSection = lines.some((l) => /^Interface\s+Link\s+Speed\b/i.test(l.trim()));
    const isDualMode = !isHuaweiPhy && hasRouteSection && hasBridgeSection;
    const isRouteOnly = !isHuaweiPhy && hasRouteSection && !hasBridgeSection;

    const headers = isHuaweiPhy
      ? ['Interface', 'PHY', 'Protocol', 'InUti', 'OutUti', 'inErrors', 'outErrors']
      : isRouteOnly
      ? ['Interface', 'Link', 'Protocol', 'Primary IP', 'Description']
      : isDualMode
      ? ['Interface', 'Link', 'Speed / Proto', 'Duplex / IP', 'Type', 'PVID', 'Description']
      : ['Interface', 'Link', 'Speed', 'Duplex', 'Type', 'PVID', 'Description'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    let sectionMode: 'route' | 'bridge' =
      /^Interface\s+Link\s+Protocol\b/i.test(headerLine) ? 'route' : 'bridge';

    for (let i = h3cHeaderIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^Interface\s+Link\s+Protocol\b/i.test(trimmed)) {
        sectionMode = 'route';
        continue;
      }
      if (/^Interface\s+Link\s+Speed\b/i.test(trimmed)) {
        sectionMode = 'bridge';
        continue;
      }
      if (
        !trimmed ||
        /^[-=]+$/.test(trimmed) ||
        /^Interface\s+/i.test(trimmed) ||
        /^Brief information/i.test(trimmed) ||
        /^(Link:|Protocol:|Speed:|Duplex:|Type:|PHY:|InUti|\*down:)/i.test(trimmed)
      ) {
        continue;
      }
      const parts = trimmed.split(/\s+/);
      if (parts.length < 2) continue;
      // Guard: interface name normally contains a digit, slash, or hyphen (GE1/0/1, Vlan10, Eth-Trunk1, BAGG1, InLoop0)
      if (!/[0-9/]/.test(parts[0])) continue;

      if (isHuaweiPhy) {
        if (parts.length < 3) continue;
        const phy = parts[1];
        const proto = parts[2];
        const phyL = phy.toLowerCase();
        const protoL = proto.toLowerCase();
        let tone: CellTone;
        if (phyL === 'up' && protoL === 'up') {
          tone = 'ok';
        } else if (phyL.startsWith('*') || phyL.includes('adm')) {
          tone = 'muted';
        } else if (phyL === 'up' && protoL !== 'up') {
          tone = 'error';
          alertCount++;
        } else {
          tone = 'warn';
          alertCount++;
        }
        const cells = [
          parts[0],
          phy,
          proto,
          parts[3] || '—',
          parts[4] || '—',
          parts[5] || '—',
          parts[6] || '—',
        ];
        rows.push({ cells, tone, statusCol: 1 });
      } else if (sectionMode === 'route') {
        const link = parts[1];
        const proto = parts[2] || '—';
        const ip = parts[3] || '—';
        const desc = parts.length > 4 ? parts.slice(4).join(' ') : '—';
        const linkL = link.toLowerCase();
        const protoL = proto.toLowerCase();
        let tone: CellTone;
        if (linkL === 'up' && protoL.startsWith('up')) {
          tone = 'ok';
        } else if (linkL === 'adm' || linkL.startsWith('*')) {
          tone = 'muted';
        } else if (linkL === 'up' && !protoL.startsWith('up')) {
          tone = 'error';
          alertCount++;
        } else {
          tone = 'warn';
          alertCount++;
        }
        const cells = isRouteOnly
          ? [parts[0], link, proto, ip, desc]
          : [parts[0], link, proto, ip, 'Route', '—', desc];
        rows.push({ cells, tone, statusCol: 1 });
      } else {
        const link = parts[1];
        const linkL = link.toLowerCase();
        let tone: CellTone;
        if (linkL === 'up') {
          tone = 'ok';
        } else if (linkL === 'adm' || linkL.startsWith('*')) {
          tone = 'muted';
        } else {
          tone = 'warn';
          alertCount++;
        }
        const speed = parts[2] || '—';
        const duplex = parts[3] || '—';
        const type = parts[4] || '—';
        const pvid = parts[5] || '—';
        const desc = parts.length > 6 ? parts.slice(6).join(' ') : '—';
        rows.push({
          cells: [parts[0], link, speed, duplex, type, pvid, desc],
          tone,
          statusCol: 1,
        });
      }
    }
    if (rows.length > 0) {
      return { kind: 'switch_if', headers, rows, alertCount };
    }
  }

  return null;
}

const VLAN_FOOTER_OR_PROMPT_RE =
  /^(?:Total\b|Note\s*:|VID\s*:|U\s*:\s*Up|D\s*:\s*Down|UT\s*:\s*Untagged|TG\s*:\s*Tagged|The total number|Supported\s+(?:Minimum|Maximum)|Default\s+VLAN|Brief\s+information|[<[][^\s\]>]+[>\]])/i;

export function parseSwitchVlanOutput(lines: string[], cmdLower: string): StructuredOutputData | null {
  // Cisco / Ruijie `show vlan brief`
  const ciscoVlanIdx = lines.findIndex(
    (l) => /^VLAN\s+Name\s+Status/i.test(l.trim())
  );
  if (ciscoVlanIdx >= 0) {
    const headers = ['VLAN', 'Name', 'Status', 'Ports'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = ciscoVlanIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^VLAN\s+Type\s+SAID/i.test(trimmed) || VLAN_FOOTER_OR_PROMPT_RE.test(trimmed)) break;
      const m = trimmed.match(/^(\d{1,4})\s+(\S+)\s+(\S+)(?:\s+(.*))?$/);
      if (m) {
        const status = m[3];
        const stL = status.toLowerCase();
        const tone: CellTone =
          stL === 'active' ? 'ok' : stL.includes('suspend') ? 'warn' : 'muted';
        if (tone === 'warn') alertCount++;
        const ports = (m[4] || '').trim().replace(/\s+/g, ' ');
        rows.push({
          cells: [m[1], m[2], status, ports || '—'],
          tone,
          statusCol: 2,
        });
      } else if (rows.length > 0 && !/^\d/.test(trimmed)) {
        // Continuation port list line for previous VLAN
        const prev = rows[rows.length - 1];
        const cont = trimmed.replace(/\s+/g, ' ');
        prev.cells[3] = prev.cells[3] === '—' ? cont : `${prev.cells[3]} ${cont}`;
      }
    }
    if (rows.length > 0) {
      return { kind: 'switch_vlan', headers, rows, alertCount };
    }
  }

  // H3C Comware `display vlan brief` / Huawei VRP `display vlan` tabular summary
  const h3cVlanIdx = lines.findIndex(
    (l) => /^VLAN\s+ID\s+/i.test(l.trim()) || /^VID\s+(?:Type|Status)\b/i.test(l.trim())
  );
  if (h3cVlanIdx >= 0 || /\b(dis|display)\s+vlan\b/.test(cmdLower)) {
    if (h3cVlanIdx >= 0) {
      const cols = parseFixedWidthColumns(lines[h3cVlanIdx]);
      if (cols.length >= 3) {
        const headers = cols.map((c) => c.name);
        const portsCol = headers.findIndex((h) => isVlanPortsHeader(h));
        const statusCol = headers.findIndex((h) => /^status$/i.test(h));
        const mergedRows: string[][] = [];

        for (let i = h3cVlanIdx + 1; i < lines.length; i++) {
          const line = lines[i];
          const trimmed = line.trim();
          if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
          if (
            VLAN_FOOTER_OR_PROMPT_RE.test(trimmed) ||
            /^(?:VID|VLAN\s+ID)\s+/i.test(trimmed)
          ) {
            break;
          }

          const col0End = cols.length > 1 ? cols[1].start : line.length;
          const col0 =
            cols[0].start < line.length
              ? line.slice(cols[0].start, Math.min(col0End, line.length)).trim()
              : '';

          if (/^\d{1,4}$/.test(col0)) {
            const cells: string[] = [];
            for (let c = 0; c < cols.length; c++) {
              const start = cols[c].start;
              const end = c + 1 < cols.length ? cols[c + 1].start : line.length;
              let slice =
                start < line.length ? line.slice(start, Math.min(end, line.length)).trim() : '';
              if (c === portsCol && slice) {
                slice = slice.replace(/\s+/g, ' ');
              }
              cells.push(slice || '—');
            }
            mergedRows.push(cells);
          } else if (mergedRows.length > 0 && !col0 && portsCol >= 0) {
            // Merge indented continuation port lines directly into the preceding VLAN's ports column
            // using the full trimmed line so slight vendor column shifts never bisect a port name.
            const leadSpaces = line.length - line.trimStart().length;
            const contText = trimmed.replace(/\s+/g, ' ');
            const prev = mergedRows[mergedRows.length - 1];
            const looksLikePortLine =
              leadSpaces >= Math.max(4, cols[portsCol].start - 8) ||
              /(?:^(?:UT|TG):|[0-9/])/i.test(contText);
            if (looksLikePortLine) {
              prev[portsCol] = prev[portsCol] === '—' ? contText : `${prev[portsCol]} ${contText}`;
            } else if (cols.length >= 2) {
              prev[1] = prev[1] === '—' ? contText : `${prev[1]} ${contText}`;
            }
          }
        }

        if (mergedRows.length > 0) {
          let alertCount = 0;
          const rows: StructuredRow[] = mergedRows.map((cells) => {
            const st = statusCol >= 0 ? (cells[statusCol] || '').toLowerCase() : '';
            const tone: CellTone =
              st === 'enable' || st === 'active' || st === 'up'
                ? 'ok'
                : st === 'disable' || st === 'down'
                ? 'warn'
                : 'info';
            if (tone === 'warn') alertCount++;
            return { cells, tone, statusCol: statusCol >= 0 ? statusCol : undefined };
          });
          return { kind: 'switch_vlan', headers, rows, alertCount };
        }
      }
    }
  }

  return null;
}

export function parseSwitchMacOutput(lines: string[]): StructuredOutputData | null {
  // 1. H3C Comware / Huawei VRP `display mac-address`
  const hwIdx = lines.findIndex(
    (l) => /^MAC\s+Address\s+/i.test(l.trim()) && /\bVLAN/i.test(l)
  );
  if (hwIdx >= 0) {
    const headerLine = lines[hwIdx].trim();
    const isHuawei = /\bLearned-From\b/i.test(headerLine) || /\bVLAN\/VSI\b/i.test(headerLine);
    const headers = isHuawei
      ? ['MAC Address', 'VLAN/VSI', 'Learned-From', 'Type']
      : ['MAC Address', 'VLAN ID', 'State', 'Port', 'Aging'];
    const rows: StructuredRow[] = [];
    for (let i = hwIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^(?:Total|---|\s*\[|\s*<)/i.test(trimmed)) break;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 4 || !MAC_TOKEN_RE.test(parts[0])) continue;
      if (isHuawei) {
        const typeVal = parts[3] || '—';
        const tl = typeVal.toLowerCase();
        const tone: CellTone =
          tl.includes('blackhole')
            ? 'error'
            : tl.includes('static') || tl.includes('sticky')
            ? 'info'
            : 'ok';
        rows.push({
          cells: [parts[0], parts[1], parts[2], typeVal],
          tone,
          statusCol: 3,
        });
      } else {
        const state = parts[2] || '—';
        const sl = state.toLowerCase();
        const tone: CellTone =
          sl.includes('blackhole')
            ? 'error'
            : sl.includes('static') || sl.includes('config')
            ? 'info'
            : 'ok';
        rows.push({
          cells: [parts[0], parts[1], state, parts[3] || '—', parts[4] || '—'],
          tone,
          statusCol: 2,
        });
      }
    }
    if (rows.length > 0) {
      return { kind: 'switch_mac', headers, rows, alertCount: 0 };
    }
  }

  // 2. Cisco IOS / Ruijie `show mac address-table`
  const ciscoIdx = lines.findIndex(
    (l) => /^Vlan\s+Mac\s+Address\s+Type\s+Ports/i.test(l.trim())
  );
  if (ciscoIdx >= 0) {
    const headers = ['VLAN', 'MAC Address', 'Type', 'Ports'];
    const rows: StructuredRow[] = [];
    for (let i = ciscoIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim().replace(/^\*\s+/, '');
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^Total\s+Mac/i.test(trimmed)) break;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 4 || !MAC_TOKEN_RE.test(parts[1])) continue;
      const typeVal = parts[2];
      const tl = typeVal.toLowerCase();
      const tone: CellTone = tl === 'static' ? 'info' : 'ok';
      rows.push({
        cells: [parts[0], parts[1], typeVal, parts.slice(3).join(' ')],
        tone,
        statusCol: 2,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_mac', headers, rows, alertCount: 0 };
    }
  }

  return null;
}

export function parseSwitchArpOutput(lines: string[]): StructuredOutputData | null {
  // 1. H3C Comware / Huawei VRP `display arp`
  const h3cIdx = lines.findIndex(
    (l) => /^IP\s+address\s+MAC\s+address\b/i.test(l.trim())
  );
  if (h3cIdx >= 0) {
    const headerLine = lines[h3cIdx].trim();
    const hasVlan = /\bVLAN/i.test(headerLine);
    const headers = hasVlan
      ? ['IP Address', 'MAC Address', 'VLAN', 'Interface', 'Aging', 'Type']
      : ['IP Address', 'MAC Address', 'Expire', 'Type', 'Interface', 'VPN/VLAN'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = h3cIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^(?:Total\b|Type:|---)/i.test(trimmed)) break;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 4 || !IPV4_RE.test(parts[0])) continue;
      if (hasVlan) {
        const mac = parts[1];
        const isIncomplete = !MAC_TOKEN_RE.test(mac);
        const typeVal = parts[5] || parts[4] || '—';
        const tone: CellTone = isIncomplete
          ? 'warn'
          : /^S/i.test(typeVal)
          ? 'info'
          : 'ok';
        if (tone === 'warn') alertCount++;
        rows.push({
          cells: [
            parts[0],
            mac,
            parts[2] || '—',
            parts[3] || '—',
            parts.length >= 6 ? parts[4] : '—',
            typeVal,
          ],
          tone,
          statusCol: 5,
        });
      } else {
        const mac = parts[1];
        const isIncomplete = !MAC_TOKEN_RE.test(mac);
        const typeVal = parts[3] || '—';
        const tone: CellTone = isIncomplete
          ? 'warn'
          : /^S/i.test(typeVal)
          ? 'info'
          : 'ok';
        if (tone === 'warn') alertCount++;
        rows.push({
          cells: [
            parts[0],
            mac,
            parts[2] || '—',
            typeVal,
            parts[4] || '—',
            parts[5] || '—',
          ],
          tone,
          statusCol: 3,
        });
      }
    }
    if (rows.length > 0) {
      return { kind: 'switch_arp', headers, rows, alertCount };
    }
  }

  // 2. Cisco IOS `show ip arp`
  const ciscoIdx = lines.findIndex(
    (l) => /^Protocol\s+Address\s+Age/i.test(l.trim()) && /Hardware\s+Addr/i.test(l)
  );
  if (ciscoIdx >= 0) {
    const headers = ['Protocol', 'Address', 'Age (min)', 'MAC Address', 'Type', 'Interface'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = ciscoIdx + 1; i < lines.length; i++) {
      const parts = lines[i].trim().split(/\s+/);
      if (parts.length < 6 || !IPV4_RE.test(parts[1])) continue;
      const mac = parts[3];
      const incomplete = /incomplete/i.test(mac);
      const tone: CellTone = incomplete ? 'warn' : 'ok';
      if (tone === 'warn') alertCount++;
      rows.push({
        cells: [parts[0], parts[1], parts[2], mac, parts[4], parts[5]],
        tone,
        statusCol: 3,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_arp', headers, rows, alertCount };
    }
  }

  // 3. Linux `arp -n`
  const linuxIdx = lines.findIndex(
    (l) => /^Address\s+HWtype\s+HWaddress\b/i.test(l.trim())
  );
  if (linuxIdx >= 0) {
    const headers = ['Address', 'HWtype', 'HWaddress', 'Flags', 'Interface'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = linuxIdx + 1; i < lines.length; i++) {
      const parts = lines[i].trim().split(/\s+/);
      if (parts.length < 3 || !IPV4_RE.test(parts[0])) continue;
      if (parts[1] === '(incomplete)') {
        alertCount++;
        rows.push({
          cells: [parts[0], '—', '(incomplete)', '—', parts[parts.length - 1] || '—'],
          tone: 'warn',
          statusCol: 2,
        });
      } else if (parts.length >= 5) {
        rows.push({
          cells: [parts[0], parts[1], parts[2], parts[3], parts[parts.length - 1]],
          tone: 'ok',
          statusCol: 3,
        });
      }
    }
    if (rows.length > 0) {
      return { kind: 'switch_arp', headers, rows, alertCount };
    }
  }

  // 4. Modern Linux `ip neigh` / `ip n` (`10.0.2.1 dev eth0 lladdr 00:50:... REACHABLE`)
  const neighLines = lines.filter((l) =>
    /^(?:[0-9a-f:.]+)\s+dev\s+\S+\s+/i.test(l.trim())
  );
  if (neighLines.length >= 1) {
    const headers = ['IP Address', 'MAC Address', 'State', 'Interface'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (const line of neighLines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const ip = parts[0];
      const devIdx = parts.indexOf('dev');
      const iface = devIdx >= 0 && parts[devIdx + 1] ? parts[devIdx + 1] : '—';
      const llIdx = parts.indexOf('lladdr');
      const mac = llIdx >= 0 && parts[llIdx + 1] ? parts[llIdx + 1] : '—';
      const state = parts[parts.length - 1];
      if (!/^(?:REACHABLE|STALE|DELAY|PROBE|FAILED|INCOMPLETE|PERMANENT|NOARP|NONE)$/i.test(state)) {
        continue;
      }
      const stUpper = state.toUpperCase();
      let tone: CellTone = 'info';
      if (stUpper === 'REACHABLE' || stUpper === 'PERMANENT') {
        tone = 'ok';
      } else if (stUpper === 'FAILED' || stUpper === 'INCOMPLETE') {
        tone = 'warn';
        alertCount++;
      }
      rows.push({
        cells: [ip, mac, state, iface],
        tone,
        statusCol: 2,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_arp', headers, rows, alertCount };
    }
  }

  return null;
}

export function parseSwitchNeighborsOutput(lines: string[]): StructuredOutputData | null {
  // 1. H3C / Huawei OSPF `display ospf peer brief`
  const hwOspfIdx = lines.findIndex((l) =>
    /^Area\s+Id\s+Interface\s+Neighbor\s+id\s+State\b/i.test(l.trim())
  );
  if (hwOspfIdx >= 0) {
    const headers = ['Area ID', 'Interface', 'Neighbor ID', 'State'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = hwOspfIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^(?:Total|OSPF\s+Process)/i.test(trimmed)) break;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 4 || !IPV4_RE.test(parts[0]) || !IPV4_RE.test(parts[2])) continue;
      const state = parts.slice(3).join(' ');
      const stLower = state.toLowerCase();
      const tone: CellTone =
        stLower.startsWith('full') || stLower.startsWith('2-way') || stLower.startsWith('2way')
          ? 'ok'
          : stLower.includes('down') || stLower.includes('init')
          ? 'error'
          : 'warn';
      if (tone === 'error' || tone === 'warn') alertCount++;
      rows.push({
        cells: [parts[0], parts[1], parts[2], state],
        tone,
        statusCol: 3,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_neighbors', headers, rows, alertCount };
    }
  }

  // 2. Cisco OSPF `show ip ospf neighbor`
  const ciscoOspfIdx = lines.findIndex((l) =>
    /^Neighbor\s+ID\s+Pri\s+State\s+Dead\s+Time\s+Address\s+Interface\b/i.test(l.trim())
  );
  if (ciscoOspfIdx >= 0) {
    const parsed = parseFixedWidthTable(lines[ciscoOspfIdx], lines.slice(ciscoOspfIdx + 1));
    if (parsed) {
      const stateIdx = parsed.headers.findIndex((h) => /^State$/i.test(h));
      let alertCount = 0;
      const rows: StructuredRow[] = [];
      for (const cells of parsed.rawRows) {
        if (!IPV4_RE.test(cells[0] || '')) continue;
        const stLower = (stateIdx >= 0 ? cells[stateIdx] : '').toLowerCase();
        const tone: CellTone =
          stLower.startsWith('full') || stLower.startsWith('2way') || stLower.startsWith('2-way')
            ? 'ok'
            : stLower.includes('down') || stLower.includes('init')
            ? 'error'
            : 'warn';
        if (tone === 'error' || tone === 'warn') alertCount++;
        rows.push({
          cells,
          tone,
          statusCol: stateIdx >= 0 ? stateIdx : undefined,
        });
      }
      if (rows.length > 0) {
        return { kind: 'switch_neighbors', headers: parsed.headers, rows, alertCount };
      }
    }
  }

  // 3. H3C / Huawei BGP `display bgp peer`
  const hwBgpIdx = lines.findIndex(
    (l) => /^Peer\s+(?:V\s+)?AS\s+MsgRcvd\s+MsgSent\b/i.test(l.trim()) && /\bState\b/i.test(l)
  );
  if (hwBgpIdx >= 0) {
    const headerTokens = lines[hwBgpIdx].trim().split(/\s+/);
    const stateIdx = headerTokens.findIndex((h) => /^State$/i.test(h));
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = hwBgpIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^(?:Total|BGP\s+local)/i.test(trimmed)) break;
      const parts = trimmed.split(/\s+/);
      if (parts.length < headerTokens.length || !/^[0-9a-f:.]+$/i.test(parts[0])) continue;
      const cells = parts.slice(0, headerTokens.length);
      const st = stateIdx >= 0 ? cells[stateIdx] : '';
      const stLower = st.toLowerCase();
      const tone: CellTone =
        stLower === 'established'
          ? 'ok'
          : stLower.includes('idle') || stLower.includes('active')
          ? 'error'
          : 'warn';
      if (tone === 'error' || tone === 'warn') alertCount++;
      rows.push({
        cells,
        tone,
        statusCol: stateIdx >= 0 ? stateIdx : undefined,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_neighbors', headers: headerTokens, rows, alertCount };
    }
  }

  // 4. Cisco BGP `show ip bgp summary`
  const ciscoBgpIdx = lines.findIndex(
    (l) => /^Neighbor\s+V\s+AS\s+MsgRcvd\s+MsgSent\b/i.test(l.trim()) && /State\/PfxRcd/i.test(l)
  );
  if (ciscoBgpIdx >= 0) {
    const headers = ['Neighbor', 'V', 'AS', 'MsgRcvd', 'MsgSent', 'TblVer', 'InQ', 'OutQ', 'Up/Down', 'State/PfxRcd'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (let i = ciscoBgpIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 10 || !/^[0-9a-f:.]+$/i.test(parts[0])) continue;
      const stateVal = parts.slice(9).join(' ');
      let tone: CellTone;
      if (/^\d+$/.test(stateVal)) {
        tone = 'ok';
      } else if (/\(Admin\)/i.test(stateVal)) {
        tone = 'muted';
      } else if (/Idle|Active/i.test(stateVal)) {
        tone = 'error';
        alertCount++;
      } else {
        tone = 'warn';
        alertCount++;
      }
      rows.push({
        cells: [...parts.slice(0, 9), stateVal],
        tone,
        statusCol: 9,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_neighbors', headers, rows, alertCount };
    }
  }

  return null;
}

export function parseSwitchRouteOutput(lines: string[], cmdLower: string): StructuredOutputData | null {
  // 1. H3C Comware / Huawei VRP `display ip routing-table`
  const hwIdx = lines.findIndex(
    (l) => /^Destination\/Mask\s+Proto\s+Pre\b/i.test(l.trim()) && /\bNextHop\b/i.test(l)
  );
  if (hwIdx >= 0) {
    const headerLine = lines[hwIdx].trim();
    const hasFlags = /\bFlags\b/i.test(headerLine);
    const headers = hasFlags
      ? ['Destination/Mask', 'Proto', 'Pre', 'Cost', 'Flags', 'NextHop', 'Interface']
      : ['Destination/Mask', 'Proto', 'Pre', 'Cost', 'NextHop', 'Interface'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;

    for (let i = hwIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^(?:Summary|Total|Flags:|Routing Tables:)/i.test(trimmed)) break;
      const parts = trimmed.split(/\s+/);
      if (hasFlags && parts.length >= 7 && /^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(parts[0])) {
        const proto = parts[1];
        const pl = proto.toLowerCase();
        const isBlackhole = /null0/i.test(parts[6]) || pl.includes('blackhole');
        const tone: CellTone = isBlackhole
          ? 'warn'
          : pl === 'direct'
          ? 'info'
          : 'ok';
        if (tone === 'warn') alertCount++;
        rows.push({
          cells: [parts[0], proto, parts[2], parts[3], parts[4], parts[5], parts[6]],
          tone,
          statusCol: 1,
        });
      } else if (!hasFlags && parts.length >= 6 && /^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(parts[0])) {
        const proto = parts[1];
        const pl = proto.toLowerCase();
        const isBlackhole = /null0/i.test(parts[5]) || pl.includes('blackhole');
        const tone: CellTone = isBlackhole
          ? 'warn'
          : pl === 'direct'
          ? 'info'
          : 'ok';
        if (tone === 'warn') alertCount++;
        rows.push({
          cells: [parts[0], proto, parts[2], parts[3], parts[4], parts[5]],
          tone,
          statusCol: 1,
        });
      }
    }
    if (rows.length > 0) {
      return { kind: 'switch_route', headers, rows, alertCount };
    }
  }

  // 2. Linux `route -n`
  const routeNIdx = lines.findIndex(
    (l) => /^Destination\s+Gateway\s+Genmask\s+Flags\b/i.test(l.trim())
  );
  if (routeNIdx >= 0) {
    const headers = ['Destination', 'Gateway', 'Genmask', 'Flags', 'Metric', 'Interface'];
    const rows: StructuredRow[] = [];
    for (let i = routeNIdx + 1; i < lines.length; i++) {
      const parts = lines[i].trim().split(/\s+/);
      if (parts.length < 8 || !IPV4_RE.test(parts[0])) continue;
      const flags = parts[3];
      const tone: CellTone = flags.includes('G') ? 'ok' : 'info';
      rows.push({
        cells: [parts[0], parts[1], parts[2], flags, parts[4], parts[7]],
        tone,
        statusCol: 3,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_route', headers, rows, alertCount: 0 };
    }
  }

  // 3. Linux `ip route` / `ip r`
  const looksLikeIpRoute =
    (/\bip\b/.test(cmdLower) && /\b(?:r|ro|route)\b/.test(cmdLower)) ||
    lines.every((l) =>
      /^(?:default|\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?|blackhole|unreachable|prohibit|local|broadcast)\s+/.test(
        l.trim()
      )
    );
  if (looksLikeIpRoute) {
    const headers = ['Destination', 'NextHop / Via', 'Interface', 'Proto', 'Src / Metric'];
    const rows: StructuredRow[] = [];
    let alertCount = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      const parts = trimmed.split(/\s+/);
      if (parts.length < 2) continue;
      let dest = parts[0];
      let idx = 1;
      let routeType = '';
      if (/^(?:blackhole|unreachable|prohibit|local|broadcast)$/i.test(dest) && parts.length >= 2) {
        routeType = dest;
        dest = parts[1];
        idx = 2;
      }
      if (dest !== 'default' && !/^\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?$/.test(dest)) continue;
      let via = '—';
      let dev = '—';
      let proto = routeType || '—';
      const extras: string[] = [];
      while (idx < parts.length) {
        const key = parts[idx];
        const val = parts[idx + 1];
        if (key === 'via' && val) {
          via = val;
          idx += 2;
        } else if (key === 'dev' && val) {
          dev = val;
          idx += 2;
        } else if (key === 'proto' && val) {
          proto = val;
          idx += 2;
        } else if ((key === 'src' || key === 'metric') && val) {
          extras.push(`${key} ${val}`);
          idx += 2;
        } else {
          idx += 1;
        }
      }
      if (via === '—' && dev === '—' && !routeType) continue;
      const isAlert = /^(?:blackhole|unreachable|prohibit)$/i.test(routeType);
      const tone: CellTone = isAlert ? 'warn' : dest === 'default' ? 'ok' : 'info';
      if (isAlert) alertCount++;
      rows.push({
        cells: [dest, via, dev, proto, extras.join(' · ') || '—'],
        tone,
        statusCol: 3,
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_route', headers, rows, alertCount };
    }
  }

  return null;
}

const LLDP_KNOWN_HEADER_RE =
  /System\s+Name|Local\s+Interface|Local\s+Intf|Chassis\s+ID|Port\s+ID|Neighbor\s+Dev|Neighbor\s+Intf|Exptime\(s\)|Holdtime|Capability/gi;

export function parseSwitchLldpOutput(lines: string[]): StructuredOutputData | null {
  // 1. H3C `display lldp neighbor-information list` or Huawei `display lldp neighbor brief`
  const hwIdx = lines.findIndex((l) => {
    const t = l.trim();
    return (
      (/^System\s+Name\s+Local\s+Interface\b/i.test(t) && /\bPort\s+ID\b/i.test(t)) ||
      (/^Local\s+Interface\s+Chassis\s+ID\b/i.test(t) && /\bPort\s+ID\b/i.test(t)) ||
      (/^Local\s+Intf\s+Neighbor\s+Dev\b/i.test(t) && /\bNeighbor\s+Intf\b/i.test(t))
    );
  });
  if (hwIdx >= 0) {
    // Match known multi-word LLDP column headers explicitly so adjacent columns separated by a
    // single space (e.g. H3C `Local Interface Chassis ID`) never merge into one column.
    const headerLine = lines[hwIdx];
    const cols: Array<{ name: string; start: number }> = [];
    LLDP_KNOWN_HEADER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = LLDP_KNOWN_HEADER_RE.exec(headerLine)) !== null) {
      cols.push({ name: m[0].replace(/\s+/g, ' ').trim(), start: m.index });
    }
    if (cols.length >= 3) {
      const headers = cols.map((c) => c.name);
      const rows: StructuredRow[] = [];
      for (let i = hwIdx + 1; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
        if (/^Total\b/i.test(trimmed)) break;
        const cells: string[] = [];
        for (let c = 0; c < cols.length; c++) {
          const start = cols[c].start;
          const end = c + 1 < cols.length ? cols[c + 1].start : line.length;
          const slice =
            start < line.length ? line.slice(start, Math.min(end, line.length)).trim() : '';
          cells.push(slice || '—');
        }
        if (cells.some((v) => v !== '—')) {
          rows.push({ cells, tone: 'ok' });
        }
      }
      if (rows.length > 0) {
        return { kind: 'switch_lldp', headers, rows, alertCount: 0 };
      }
    }
  }

  // 2. Cisco `show lldp neighbors` / `show cdp neighbors`
  const ciscoIdx = lines.findIndex(
    (l) => /^Device\s+ID\s+Local\s+Intrfce\b/i.test(l.trim()) && /\bPort\s+ID\b/i.test(l)
  );
  if (ciscoIdx >= 0) {
    const headers = ['Device ID', 'Local Interface', 'Holdtime', 'Capability', 'Port ID'];
    const rows: StructuredRow[] = [];
    for (let i = ciscoIdx + 1; i < lines.length; i++) {
      let trimmed = lines[i].trim();
      if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
      if (/^Total\s+(?:entries|cdp)/i.test(trimmed)) break;
      let parts = trimmed.split(/\s+/);
      // Cisco wraps long Device ID onto its own line before Local Intrfce on the next line
      if (parts.length === 1 && i + 1 < lines.length) {
        const nextTrim = lines[i + 1].trim();
        if (nextTrim && nextTrim.split(/\s+/).length >= 4) {
          trimmed = `${trimmed} ${nextTrim}`;
          parts = trimmed.split(/\s+/);
          i++;
        }
      }
      if (parts.length < 5) continue;
      const deviceId = parts[0];
      let localIf = parts[1];
      let idx = 2;
      if (/^[A-Za-z]+$/.test(localIf) && parts[idx] && /^\d/.test(parts[idx])) {
        localIf = `${localIf}${parts[idx]}`;
        idx++;
      }
      const hold = parts[idx] || '—';
      const portId = parts[parts.length - 1] || '—';
      const cap = parts.slice(idx + 1, parts.length - 1).join(' ') || '—';
      rows.push({
        cells: [deviceId, localIf, hold, cap, portId],
        tone: 'ok',
      });
    }
    if (rows.length > 0) {
      return { kind: 'switch_lldp', headers, rows, alertCount: 0 };
    }
  }

  return null;
}
