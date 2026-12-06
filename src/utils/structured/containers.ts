/**
 * Container & orchestrator structured output parsers (Docker, Podman, nerdctl, Kubernetes, Helm).
 */

import type { CellTone, StructuredOutputData, StructuredRow } from './types';
import { parseFixedWidthTable, parseHumanSizeToBytes, usagePercentToTone } from './common';

export function parseDockerPsOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) =>
      (/CONTAINER\s+ID/i.test(l) && /\bIMAGE\b/i.test(l) && /\bSTATUS\b/i.test(l)) ||
      (/^NAME\s+/i.test(l.trim()) &&
        /\bIMAGE\b/i.test(l) &&
        /\bSTATUS\b/i.test(l) &&
        (/\bSERVICE\b/i.test(l) || /\bCREATED\b/i.test(l) || /\bPORTS\b/i.test(l)))
  );
  if (headerIdx < 0) return null;

  const parsed = parseFixedWidthTable(lines[headerIdx], lines.slice(headerIdx + 1));
  if (!parsed) return null;

  const statusCol = parsed.headers.findIndex((h) => /^STATUS$/i.test(h));
  let alertCount = 0;

  const rows: StructuredRow[] = parsed.rawRows.map((cells) => {
    const statusText = statusCol >= 0 ? (cells[statusCol] || '') : '';
    const lower = statusText.toLowerCase();
    let tone: CellTone = 'default';
    if (lower.startsWith('up')) {
      tone = lower.includes('unhealthy') ? 'error' : 'ok';
    } else if (lower.includes('restarting') || lower.includes('paused')) {
      tone = 'warn';
    } else if (lower.startsWith('exited (0)') || lower.startsWith('created')) {
      tone = 'muted';
    } else if (lower.startsWith('exited') || lower.includes('dead')) {
      tone = 'error';
    }
    if (tone === 'error' || tone === 'warn') alertCount++;
    return {
      cells,
      tone,
      statusCol: statusCol >= 0 ? statusCol : undefined,
    };
  });

  return {
    kind: 'docker_ps',
    headers: parsed.headers,
    rows,
    alertCount,
  };
}

export function parseKubectlGetOutput(lines: string[], cmdLower: string): StructuredOutputData | null {
  const headerIdx = lines.findIndex((l) => {
    const trimmed = l.trim();
    return (
      /^(?:NAMESPACE\s+)?NAME\s+/i.test(trimmed) &&
      (/\bREADY\b/i.test(trimmed) ||
        /\bSTATUS\b/i.test(trimmed) ||
        /\bCLUSTER-IP\b/i.test(trimmed) ||
        /\bROLES\b/i.test(trimmed) ||
        /\bAGE\b/i.test(trimmed))
    );
  });
  if (headerIdx < 0) return null;
  // Guard: require kubectl/oc/k9s/k3s command OR strong Kubernetes columns so unrelated tables never mis-trigger
  const headerLine = lines[headerIdx];
  const strongK8sHeader =
    /\bRESTARTS\b/i.test(headerLine) ||
    /\bCLUSTER-IP\b/i.test(headerLine) ||
    /\bROLES\b/i.test(headerLine) ||
    (/\bREADY\b/i.test(headerLine) && /\bSTATUS\b/i.test(headerLine));
  if (!strongK8sHeader && !/\b(kubectl|oc|k3s|microk8s)\b/.test(cmdLower)) {
    return null;
  }

  const parsed = parseFixedWidthTable(headerLine, lines.slice(headerIdx + 1));
  if (!parsed) return null;

  const statusCol = parsed.headers.findIndex((h) => /^STATUS$/i.test(h));
  let alertCount = 0;

  const rows: StructuredRow[] = parsed.rawRows.map((cells) => {
    const st = statusCol >= 0 ? (cells[statusCol] || '').toLowerCase() : '';
    let tone: CellTone = 'default';
    if (
      st === 'running' ||
      st === 'ready' ||
      st === 'active' ||
      st === 'bound' ||
      st === 'completed' ||
      st === 'succeeded'
    ) {
      tone = 'ok';
    } else if (
      st.includes('pending') ||
      st.includes('creating') ||
      st.includes('init') ||
      st.includes('terminating')
    ) {
      tone = 'warn';
    } else if (
      st.includes('error') ||
      st.includes('crash') ||
      st.includes('backoff') ||
      st.includes('oom') ||
      st.includes('evicted') ||
      st.includes('failed') ||
      st.includes('notready') ||
      st.includes('unknown')
    ) {
      tone = 'error';
    }
    if (tone === 'error' || tone === 'warn') alertCount++;
    return {
      cells,
      tone,
      statusCol: statusCol >= 0 ? statusCol : undefined,
    };
  });

  return {
    kind: 'kubectl',
    headers: parsed.headers,
    rows,
    alertCount,
  };
}

export function parseDockerStatsOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) =>
      (/\bCONTAINER\s+ID\b/i.test(l) || /^NAME\s+/i.test(l.trim())) &&
      /\bCPU\s*%/i.test(l) &&
      /\bMEM\s*%/i.test(l)
  );
  if (headerIdx < 0) return null;

  const parsed = parseFixedWidthTable(lines[headerIdx], lines.slice(headerIdx + 1));
  if (!parsed) return null;

  const cpuIdx = parsed.headers.findIndex((h) => /^CPU\s*%$/i.test(h));
  const memIdx = parsed.headers.findIndex((h) => /^MEM\s*%$/i.test(h));
  let alertCount = 0;

  const rows: StructuredRow[] = parsed.rawRows.map((cells) => {
    const cpuVal = cpuIdx >= 0 ? parseFloat((cells[cpuIdx] || '').replace('%', '')) : NaN;
    const memVal = memIdx >= 0 ? parseFloat((cells[memIdx] || '').replace('%', '')) : NaN;
    const memPct = Number.isNaN(memVal) ? undefined : Math.min(100, Math.max(0, memVal));
    const peak = Math.max(Number.isNaN(cpuVal) ? 0 : cpuVal, Number.isNaN(memVal) ? 0 : memVal);
    const tone: CellTone = usagePercentToTone(peak);
    if (tone === 'error' || tone === 'warn') alertCount++;
    return {
      cells,
      usagePercent: memPct,
      tone,
    };
  });

  return { kind: 'docker_stats', headers: parsed.headers, rows, alertCount };
}

export function parseDockerNetworksOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) => /^NETWORK\s+ID\s+NAME\s+DRIVER\b/i.test(l.trim())
  );
  if (headerIdx < 0) return null;
  const parsed = parseFixedWidthTable(lines[headerIdx], lines.slice(headerIdx + 1));
  if (!parsed) return null;
  const driverIdx = parsed.headers.findIndex((h) => /^DRIVER$/i.test(h));
  const rows: StructuredRow[] = parsed.rawRows.map((cells) => {
    const drv = (driverIdx >= 0 ? cells[driverIdx] : '').toLowerCase();
    const tone: CellTone =
      drv === 'overlay' || drv === 'macvlan' || drv === 'ipvlan'
        ? 'info'
        : drv === 'bridge' || drv === 'host'
        ? 'ok'
        : 'muted';
    return {
      cells,
      tone,
      statusCol: driverIdx >= 0 ? driverIdx : undefined,
    };
  });
  return { kind: 'docker_networks', headers: parsed.headers, rows, alertCount: 0 };
}

export function parseDockerVolumesOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) => /^DRIVER\s+VOLUME\s+NAME\b/i.test(l.trim())
  );
  if (headerIdx < 0) return null;
  const headers = ['DRIVER', 'VOLUME NAME'];
  const rows: StructuredRow[] = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const parts = lines[i].trim().split(/\s+/);
    if (parts.length < 2) continue;
    const drv = parts[0];
    const name = parts.slice(1).join(' ');
    rows.push({
      cells: [drv, name],
      tone: drv.toLowerCase() === 'local' ? 'ok' : 'info',
      statusCol: 0,
    });
  }
  if (rows.length === 0) return null;
  return { kind: 'docker_volumes', headers, rows, alertCount: 0 };
}

export function parseKubeTopOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) =>
      /^(?:NAMESPACE\s+)?NAME\s+CPU\(cores\)\s+/i.test(l.trim()) &&
      /MEMORY\(bytes\)/i.test(l)
  );
  if (headerIdx < 0) return null;

  const headerTokens = lines[headerIdx].trim().split(/\s+/);
  const cpuPctIdx = headerTokens.findIndex((h) => /^CPU%$/i.test(h));
  const memPctIdx = headerTokens.findIndex((h) => /^MEMORY%$/i.test(h));
  const cpuCoreIdx = headerTokens.findIndex((h) => /^CPU\(cores\)$/i.test(h));
  const memByteIdx = headerTokens.findIndex((h) => /^MEMORY\(bytes\)$/i.test(h));

  const rows: StructuredRow[] = [];
  let alertCount = 0;

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const parts = lines[i].trim().split(/\s+/);
    if (parts.length < headerTokens.length) continue;
    const cells = parts.slice(0, headerTokens.length);

    let tone: CellTone = 'ok';
    let usagePercent: number | undefined;

    if (memPctIdx >= 0 || cpuPctIdx >= 0) {
      const cpuP = cpuPctIdx >= 0 ? parseFloat((cells[cpuPctIdx] || '').replace('%', '')) : NaN;
      const memP = memPctIdx >= 0 ? parseFloat((cells[memPctIdx] || '').replace('%', '')) : NaN;
      if (!Number.isNaN(memP)) usagePercent = Math.min(100, Math.max(0, memP));
      const peak = Math.max(Number.isNaN(cpuP) ? 0 : cpuP, Number.isNaN(memP) ? 0 : memP);
      tone = usagePercentToTone(peak);
    } else {
      const cpuStr = cpuCoreIdx >= 0 ? cells[cpuCoreIdx] : '';
      const memStr = memByteIdx >= 0 ? cells[memByteIdx] : '';
      const cpuM = cpuStr.match(/^(\d+)m$/i);
      const cpuMilli = cpuM ? parseInt(cpuM[1], 10) : parseFloat(cpuStr) * 1000;
      const memBytes = parseHumanSizeToBytes(memStr) ?? 0;
      if (cpuMilli >= 2000 || memBytes >= 4 * 1024 ** 3) {
        tone = 'error';
      } else if (cpuMilli >= 1000 || memBytes >= 2 * 1024 ** 3) {
        tone = 'warn';
      }
    }
    if (tone === 'error' || tone === 'warn') alertCount++;
    rows.push({
      cells,
      usagePercent,
      tone,
      statusCol: usagePercent === undefined && cpuCoreIdx >= 0 ? cpuCoreIdx : undefined,
    });
  }

  if (rows.length === 0) return null;
  return { kind: 'kube_top', headers: headerTokens, rows, alertCount };
}

export function parseHelmReleasesOutput(lines: string[]): StructuredOutputData | null {
  const headerIdx = lines.findIndex(
    (l) =>
      /^NAME\s+NAMESPACE\s+REVISION\b/i.test(l.trim()) &&
      /\bSTATUS\b/i.test(l) &&
      /\bCHART\b/i.test(l)
  );
  if (headerIdx < 0) return null;

  const headerLine = lines[headerIdx];
  let headers: string[];
  let rawRows: string[][];

  if (headerLine.includes('\t')) {
    headers = headerLine
      .split('\t')
      .map((s) => s.trim())
      .filter(Boolean);
    rawRows = [];
    for (let i = headerIdx + 1; i < lines.length; i++) {
      const cols = lines[i].split('\t').map((s) => s.trim() || '—');
      if (cols.length >= 4) {
        while (cols.length < headers.length) cols.push('—');
        rawRows.push(cols.slice(0, headers.length));
      }
    }
  } else {
    const parsed = parseFixedWidthTable(headerLine, lines.slice(headerIdx + 1));
    if (!parsed) return null;
    headers = parsed.headers;
    rawRows = parsed.rawRows;
  }

  if (rawRows.length === 0) return null;
  const statusCol = headers.findIndex((h) => /^STATUS$/i.test(h));
  let alertCount = 0;

  const rows: StructuredRow[] = rawRows.map((cells) => {
    const st = (statusCol >= 0 ? cells[statusCol] : '').toLowerCase();
    let tone: CellTone = 'default';
    if (st === 'deployed') {
      tone = 'ok';
    } else if (st === 'failed') {
      tone = 'error';
      alertCount++;
    } else if (st.startsWith('pending') || st === 'uninstalling') {
      tone = 'warn';
      alertCount++;
    } else if (st === 'superseded' || st === 'uninstalled') {
      tone = 'muted';
    }
    return {
      cells,
      tone,
      statusCol: statusCol >= 0 ? statusCol : undefined,
    };
  });

  return { kind: 'helm_releases', headers, rows, alertCount };
}

export function parseDockerImagesOutput(lines: string[]): StructuredOutputData | null {
  // 1. Classic Docker / Podman / nerdctl (`REPOSITORY  TAG  IMAGE ID  CREATED  SIZE`)
  const classicIdx = lines.findIndex(
    (l) => /^REPOSITORY\s+/i.test(l.trim()) && /\bTAG\b/i.test(l) && /IMAGE\s+ID/i.test(l)
  );
  if (classicIdx >= 0) {
    const parsed = parseFixedWidthTable(lines[classicIdx], lines.slice(classicIdx + 1));
    if (!parsed) return null;

    const repoIdx = parsed.headers.findIndex((h) => /^REPOSITORY$/i.test(h));
    const tagIdx = parsed.headers.findIndex((h) => /^TAG$/i.test(h));
    let alertCount = 0;

    const rows: StructuredRow[] = parsed.rawRows.map((cells) => {
      const repo = repoIdx >= 0 ? cells[repoIdx] || '' : '';
      const tag = tagIdx >= 0 ? cells[tagIdx] || '' : '';
      const isDangling = repo === '<none>' || tag === '<none>';
      const tone: CellTone = isDangling ? 'warn' : 'ok';
      if (isDangling) alertCount++;
      return {
        cells,
        tone,
        statusCol: tagIdx >= 0 ? tagIdx : undefined,
      };
    });

    return { kind: 'docker_images', headers: parsed.headers, rows, alertCount };
  }

  // 2. Modern Docker CLI v28/v29 containerd image store (`IMAGE  ID  DISK USAGE  CONTENT SIZE  EXTRA`)
  const modernIdx = lines.findIndex(
    (l) =>
      /^IMAGE\s+ID\s+DISK\s+USAGE\b/i.test(l.trim()) ||
      (/^IMAGE\s+ID\s+/i.test(l.trim()) && /CONTENT\s+SIZE/i.test(l))
  );
  if (modernIdx >= 0) {
    const parsed = parseFixedWidthTable(lines[modernIdx], lines.slice(modernIdx + 1));
    if (!parsed) return null;

    const imgIdx = parsed.headers.findIndex((h) => /^IMAGE$/i.test(h));
    const idIdx = parsed.headers.findIndex((h) => /^ID$/i.test(h));
    const extraIdx = parsed.headers.findIndex((h) => /^EXTRA$/i.test(h));
    let alertCount = 0;

    const rows: StructuredRow[] = [];
    for (const cells of parsed.rawRows) {
      const image = imgIdx >= 0 ? cells[imgIdx] || '' : '';
      const idVal = idIdx >= 0 ? (cells[idIdx] || '').trim() : '';
      // Skip any non-row footer or legend lines (valid Docker IDs are hex digests)
      if (idIdx >= 0 && !/^(?:sha256:)?[0-9a-f]{6,}$/i.test(idVal)) continue;
      const extra = extraIdx >= 0 ? (cells[extraIdx] || '').trim() : '';
      const isDangling = image === '<none>' || image.startsWith('<none>:') || image.endsWith(':<none>');
      const inUse = /\bU\b/.test(extra);
      const tone: CellTone = isDangling ? 'warn' : inUse ? 'ok' : 'muted';
      if (isDangling) alertCount++;
      rows.push({
        cells,
        tone,
        statusCol: extraIdx >= 0 && extra && extra !== '—' ? extraIdx : undefined,
      });
    }

    if (rows.length === 0) return null;
    return { kind: 'docker_images', headers: parsed.headers, rows, alertCount };
  }

  return null;
}
