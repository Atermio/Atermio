/**
 * Context-aware interactive row action builders with strict command-injection validation.
 */

import type { StructuredOutputData, StructuredRow } from './types';

export type StructuredActionLabelKey =
  | 'structured_action_logs'
  | 'structured_action_shell'
  | 'structured_action_inspect'
  | 'structured_action_history'
  | 'structured_action_top_space'
  | 'structured_action_describe'
  | 'structured_action_detail'
  | 'structured_action_vlan_detail'
  | 'structured_action_process'
  | 'structured_action_status'
  | 'structured_action_open_files';

export interface StructuredRowAction {
  id: string;
  labelKey: StructuredActionLabelKey;
  command: string;
  /** 'run' executes safe read-only diagnostics immediately; 'fill' prefills the input bar for review. */
  mode: 'run' | 'fill';
}

const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9_.:/@+-]+$/;
const PSEUDO_MOUNT_PATHS = new Set(['/dev', '/dev/shm', '/proc', '/sys', '/run', '/sys/fs/cgroup']);

function isSafeIdentifier(val: string | undefined): val is string {
  return Boolean(val && val !== '—' && SAFE_IDENTIFIER_RE.test(val) && !val.startsWith('-'));
}

function isSafeMountPath(val: string | undefined): val is string {
  if (!val || val === '—' || !val.startsWith('/')) return false;
  if (PSEUDO_MOUNT_PATHS.has(val) || val.startsWith('/run/') || val.startsWith('/sys/')) return false;
  // Reject control chars or shell expansion characters
  return !/[\r\n\t$`|;&><]/.test(val);
}

/**
 * Generates safe, context-aware one-click row actions for a parsed structured card row.
 * Read-only diagnostic queries use `mode: 'run'`; interactive shells or mutating actions
 * strictly use `mode: 'fill'` so the user reviews them before pressing Enter.
 */
export function buildStructuredRowActions(
  data: StructuredOutputData,
  row: StructuredRow,
  originalCommand?: string
): StructuredRowAction[] {
  const cmdLower = (originalCommand || '').trim().toLowerCase();

  if (data.kind === 'docker_ps') {
    const nameIdx = data.headers.findIndex((h) => /^NAMES?$/i.test(h));
    const idIdx = data.headers.findIndex((h) => /CONTAINER\s+ID/i.test(h));
    const rawTarget =
      (nameIdx >= 0 ? row.cells[nameIdx] : '') || (idIdx >= 0 ? row.cells[idIdx] : '');
    const target = rawTarget.split(',')[0].trim();
    if (!isSafeIdentifier(target)) return [];
    const bin = /\bpodman\b/.test(cmdLower)
      ? 'podman'
      : /\bnerdctl\b/.test(cmdLower)
      ? 'nerdctl'
      : 'docker';
    const actions: StructuredRowAction[] = [
      {
        id: 'logs',
        labelKey: 'structured_action_logs',
        command: `${bin} logs --tail 100 ${target}`,
        mode: 'run',
      },
    ];
    if (row.tone === 'ok') {
      actions.push({
        id: 'shell',
        labelKey: 'structured_action_shell',
        command: `${bin} exec -it ${target} sh`,
        mode: 'fill',
      });
    } else {
      actions.push({
        id: 'inspect',
        labelKey: 'structured_action_inspect',
        command: `${bin} inspect ${target}`,
        mode: 'run',
      });
    }
    return actions;
  }

  if (data.kind === 'df') {
    const mountIdx = data.headers.findIndex((h) => /Mounted on/i.test(h));
    const mount = mountIdx >= 0 ? row.cells[mountIdx]?.trim() : '';
    if (!isSafeMountPath(mount)) return [];
    const quoted = `'${mount.replace(/'/g, "'\\''")}'`;
    return [
      {
        id: 'top-space',
        labelKey: 'structured_action_top_space',
        command: `du -xh --max-depth=1 ${quoted} 2>/dev/null | sort -hr | head -n 20`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'kubectl') {
    const nsIdx = data.headers.findIndex((h) => /^NAMESPACE$/i.test(h));
    const nameIdx = data.headers.findIndex((h) => /^NAME$/i.test(h));
    const name = nameIdx >= 0 ? row.cells[nameIdx]?.trim() : '';
    if (!isSafeIdentifier(name)) return [];
    const ns = nsIdx >= 0 ? row.cells[nsIdx]?.trim() : '';
    const nsArg = isSafeIdentifier(ns) ? `-n ${ns} ` : '';
    const hasRestarts = data.headers.some((h) => /^RESTARTS$/i.test(h));
    const hasRoles = data.headers.some((h) => /^ROLES$/i.test(h));
    const hasClusterIp = data.headers.some((h) => /^CLUSTER-IP$/i.test(h));

    if (hasRestarts || /\b(po|pod|pods)\b/.test(cmdLower)) {
      return [
        {
          id: 'logs',
          labelKey: 'structured_action_logs',
          command: `kubectl logs --tail=100 ${nsArg}${name}`,
          mode: 'run',
        },
        {
          id: 'describe',
          labelKey: 'structured_action_describe',
          command: `kubectl describe pod ${nsArg}${name}`,
          mode: 'run',
        },
      ];
    }
    if (hasRoles) {
      return [
        {
          id: 'describe',
          labelKey: 'structured_action_describe',
          command: `kubectl describe node ${name}`,
          mode: 'run',
        },
      ];
    }
    if (hasClusterIp) {
      return [
        {
          id: 'describe',
          labelKey: 'structured_action_describe',
          command: `kubectl describe svc ${nsArg}${name}`,
          mode: 'run',
        },
      ];
    }
    return [];
  }

  if (data.kind === 'sockets') {
    const lastHeader = data.headers[data.headers.length - 1] || '';
    const isWinPidCol = /^PID$/i.test(lastHeader);
    const procCell = row.cells[row.cells.length - 1] || '';
    if (isWinPidCol && /^\d+$/.test(procCell.trim()) && procCell.trim() !== '0') {
      return [
        {
          id: 'proc',
          labelKey: 'structured_action_process',
          command: `Get-Process -Id ${procCell.trim()} | Format-Table Id,ProcessName,CPU,WorkingSet -AutoSize`,
          mode: 'run',
        },
      ];
    }
    const pidMatch = procCell.match(/pid=(\d+)/i) || procCell.match(/^(\d+)\//);
    if (pidMatch && pidMatch[1]) {
      return [
        {
          id: 'proc',
          labelKey: 'structured_action_process',
          command: `ps -fp ${pidMatch[1]}`,
          mode: 'run',
        },
      ];
    }
    const localIdx = data.headers.findIndex((h) => /Local Address/i.test(h));
    const localCell = localIdx >= 0 ? row.cells[localIdx] || '' : '';
    const portMatch = localCell.match(/:(\d+)$/);
    if (portMatch && portMatch[1] && !isWinPidCol) {
      return [
        {
          id: 'port',
          labelKey: 'structured_action_process',
          command: `ss -tunap | grep ':${portMatch[1]}\\b'`,
          mode: 'run',
        },
      ];
    }
    return [];
  }

  if (data.kind === 'switch_if') {
    const iface = row.cells[0]?.trim();
    if (!isSafeIdentifier(iface)) return [];
    const isCisco =
      /\b(sh|show)\b/.test(cmdLower) ||
      data.headers.some((h) => /IP-Address/i.test(h));
    const detailCmd = isCisco ? `show interface ${iface}` : `display interface ${iface}`;
    return [
      {
        id: 'detail',
        labelKey: 'structured_action_detail',
        command: detailCmd,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'switch_vlan') {
    const vid = row.cells[0]?.trim();
    if (!vid || !/^\d{1,4}$/.test(vid)) return [];
    const isCisco =
      /\b(sh|show)\b/.test(cmdLower) ||
      data.headers.some((h) => /^VLAN$/i.test(h));
    return [
      {
        id: 'vlan-detail',
        labelKey: 'structured_action_vlan_detail',
        command: isCisco ? `show vlan id ${vid}` : `display vlan ${vid}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'ps') {
    const pidIdx = data.headers.findIndex((h) => /^PID$/i.test(h));
    const pid = pidIdx >= 0 ? row.cells[pidIdx]?.trim() : '';
    if (!pid || !/^\d+$/.test(pid)) return [];
    return [
      {
        id: 'proc-detail',
        labelKey: 'structured_action_process',
        command: `ps -fp ${pid} -o pid,ppid,user,%cpu,%mem,etime,cmd`,
        mode: 'run',
      },
      {
        id: 'open-files',
        labelKey: 'structured_action_open_files',
        command: `lsof -p ${pid} 2>/dev/null | head -n 40`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'systemctl') {
    const unitIdx = data.headers.findIndex((h) => /^UNIT$/i.test(h));
    const unit = (unitIdx >= 0 ? row.cells[unitIdx] : row.cells[0])?.trim();
    if (!isSafeIdentifier(unit) || unit.includes('…') || unit.endsWith('...')) return [];
    return [
      {
        id: 'status',
        labelKey: 'structured_action_status',
        command: `systemctl status ${unit} --no-pager -l`,
        mode: 'run',
      },
      {
        id: 'logs',
        labelKey: 'structured_action_logs',
        command: `journalctl -u ${unit} -n 80 --no-pager`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'win_services') {
    const nameIdx = data.headers.findIndex((h) => /^Name$/i.test(h));
    const svcName = nameIdx >= 0 ? row.cells[nameIdx]?.trim() : '';
    if (!svcName || svcName === '—' || !/^[A-Za-z0-9_.:/@ +-]+$/.test(svcName) || svcName.startsWith('-')) {
      return [];
    }
    return [
      {
        id: 'win-svc-detail',
        labelKey: 'structured_action_detail',
        command: `Get-Service -Name '${svcName}' | Format-List Name,DisplayName,Status,StartType,DependentServices`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'ip_addr') {
    const rawIface = row.cells[0]?.trim() || '';
    const iface = rawIface.split('@')[0];
    if (!isSafeIdentifier(iface)) return [];
    return [
      {
        id: 'ip-stats',
        labelKey: 'structured_action_detail',
        command: `ip -s addr show dev ${iface}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'lsblk') {
    const mountIdx = data.headers.findIndex((h) => /^MOUNTPOINTS?$/i.test(h));
    const mount = mountIdx >= 0 ? row.cells[mountIdx]?.trim() : '';
    if (isSafeMountPath(mount)) {
      const quoted = `'${mount.replace(/'/g, "'\\''")}'`;
      return [
        {
          id: 'top-space',
          labelKey: 'structured_action_top_space',
          command: `du -xh --max-depth=1 ${quoted} 2>/dev/null | sort -hr | head -n 20`,
          mode: 'run',
        },
      ];
    }
    const typeIdx = data.headers.findIndex((h) => /^TYPE$/i.test(h));
    const devType = typeIdx >= 0 ? (row.cells[typeIdx] || '').toLowerCase() : '';
    const devName = (row.cells[0] || '').replace(/^[\s│├└─|`+-]+/, '').trim();
    if (devType === 'disk' && isSafeIdentifier(devName)) {
      return [
        {
          id: 'blk-inspect',
          labelKey: 'structured_action_inspect',
          command: `lsblk -f /dev/${devName}`,
          mode: 'run',
        },
      ];
    }
    return [];
  }

  if (data.kind === 'switch_mac') {
    const isCisco =
      /\b(sh|show)\b/.test(cmdLower) || data.headers.some((h) => /^VLAN$/i.test(h));
    const portIdx = data.headers.findIndex((h) => /^(?:Port|Ports|Learned-From)$/i.test(h));
    const vlanIdx = data.headers.findIndex((h) => /^VLAN/i.test(h));
    const port = portIdx >= 0 ? row.cells[portIdx]?.trim() : '';
    const rawVlan = vlanIdx >= 0 ? row.cells[vlanIdx]?.trim() : '';
    const vid = rawVlan.split('/')[0].trim();
    const actions: StructuredRowAction[] = [];
    if (isSafeIdentifier(port) && !/^(?:CPU|Drop|Router)$/i.test(port)) {
      actions.push({
        id: 'mac-if',
        labelKey: 'structured_action_detail',
        command: isCisco ? `show interface ${port}` : `display interface ${port}`,
        mode: 'run',
      });
    }
    if (/^\d{1,4}$/.test(vid)) {
      actions.push({
        id: 'mac-vlan',
        labelKey: 'structured_action_vlan_detail',
        command: isCisco ? `show vlan id ${vid}` : `display vlan ${vid}`,
        mode: 'run',
      });
    }
    return actions;
  }

  if (data.kind === 'switch_arp') {
    const ifIdx = data.headers.findIndex((h) => /^Interface$/i.test(h));
    const iface = ifIdx >= 0 ? row.cells[ifIdx]?.trim() : '';
    if (!isSafeIdentifier(iface)) return [];
    const isLinuxArp = data.headers.includes('HWaddress') || data.headers.includes('State');
    const isCisco =
      /\b(sh|show)\b/.test(cmdLower) || data.headers.includes('Protocol');
    return [
      {
        id: 'arp-if',
        labelKey: 'structured_action_detail',
        command: isLinuxArp
          ? `ip -s addr show dev ${iface}`
          : isCisco
          ? `show interface ${iface}`
          : `display interface ${iface}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'docker_images') {
    const idIdx = data.headers.findIndex((h) => /^(?:IMAGE\s+ID|ID)$/i.test(h));
    const imageIdx = data.headers.findIndex((h) => /^IMAGE$/i.test(h));
    const repoIdx = data.headers.findIndex((h) => /^REPOSITORY$/i.test(h));
    const tagIdx = data.headers.findIndex((h) => /^TAG$/i.test(h));
    const modernImage = imageIdx >= 0 ? row.cells[imageIdx]?.trim() : '';
    const repo = repoIdx >= 0 ? row.cells[repoIdx]?.trim() : '';
    const tag = tagIdx >= 0 ? row.cells[tagIdx]?.trim() : '';
    const imgId = idIdx >= 0 ? row.cells[idIdx]?.trim() : '';
    const ref =
      modernImage && !modernImage.includes('<none>')
        ? modernImage
        : repo && repo !== '<none>' && tag && tag !== '<none>'
        ? `${repo}:${tag}`
        : imgId;
    if (!isSafeIdentifier(ref)) return [];
    const bin = /\bpodman\b/.test(cmdLower)
      ? 'podman'
      : /\bnerdctl\b/.test(cmdLower)
      ? 'nerdctl'
      : 'docker';
    return [
      {
        id: 'img-inspect',
        labelKey: 'structured_action_inspect',
        command: `${bin} image inspect ${ref}`,
        mode: 'run',
      },
      {
        id: 'img-history',
        labelKey: 'structured_action_history',
        command: `${bin} history ${ref}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'switch_route') {
    const ifIdx = data.headers.findIndex((h) => /^Interface$/i.test(h));
    const iface = ifIdx >= 0 ? row.cells[ifIdx]?.trim() : '';
    if (!isSafeIdentifier(iface)) return [];
    const isSwitchRoute = data.headers.includes('Destination/Mask');
    return [
      {
        id: 'route-if',
        labelKey: 'structured_action_detail',
        command: isSwitchRoute
          ? `display interface ${iface}`
          : `ip -s addr show dev ${iface}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'switch_lldp') {
    const localIdx = data.headers.findIndex((h) => /^Local\s+Int/i.test(h));
    const localIf = localIdx >= 0 ? row.cells[localIdx]?.trim() : '';
    if (!isSafeIdentifier(localIf)) return [];
    const isCisco =
      /\b(sh|show)\b/.test(cmdLower) || data.headers.includes('Device ID');
    return [
      {
        id: 'lldp-if',
        labelKey: 'structured_action_detail',
        command: isCisco ? `show interface ${localIf}` : `display interface ${localIf}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'docker_stats') {
    const nameIdx = data.headers.findIndex((h) => /^NAMES?$/i.test(h));
    const idIdx = data.headers.findIndex((h) => /CONTAINER\s+ID/i.test(h));
    const target = (
      (nameIdx >= 0 ? row.cells[nameIdx] : '') ||
      (idIdx >= 0 ? row.cells[idIdx] : '')
    ).trim();
    if (!isSafeIdentifier(target)) return [];
    const bin = /\bpodman\b/.test(cmdLower)
      ? 'podman'
      : /\bnerdctl\b/.test(cmdLower)
      ? 'nerdctl'
      : 'docker';
    return [
      {
        id: 'stats-logs',
        labelKey: 'structured_action_logs',
        command: `${bin} logs --tail 100 ${target}`,
        mode: 'run',
      },
      {
        id: 'stats-inspect',
        labelKey: 'structured_action_inspect',
        command: `${bin} inspect ${target}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'helm_releases') {
    const nameIdx = data.headers.findIndex((h) => /^NAME$/i.test(h));
    const nsIdx = data.headers.findIndex((h) => /^NAMESPACE$/i.test(h));
    const name = nameIdx >= 0 ? row.cells[nameIdx]?.trim() : '';
    if (!isSafeIdentifier(name)) return [];
    const ns = nsIdx >= 0 ? row.cells[nsIdx]?.trim() : '';
    const nsArg = isSafeIdentifier(ns) ? ` -n ${ns}` : '';
    return [
      {
        id: 'helm-status',
        labelKey: 'structured_action_status',
        command: `helm status ${name}${nsArg}`,
        mode: 'run',
      },
      {
        id: 'helm-history',
        labelKey: 'structured_action_history',
        command: `helm history ${name}${nsArg}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'switch_neighbors') {
    const ifIdx = data.headers.findIndex((h) => /^Interface$/i.test(h));
    const isCisco =
      /\b(sh|show)\b/.test(cmdLower) ||
      data.headers.includes('Pri') ||
      data.headers.includes('State/PfxRcd');
    if (ifIdx >= 0) {
      const iface = row.cells[ifIdx]?.trim();
      if (!isSafeIdentifier(iface)) return [];
      return [
        {
          id: 'neigh-if',
          labelKey: 'structured_action_detail',
          command: isCisco ? `show interface ${iface}` : `display interface ${iface}`,
          mode: 'run',
        },
      ];
    }
    const peerIdx = data.headers.findIndex((h) => /^(?:Peer|Neighbor)$/i.test(h));
    const peer = peerIdx >= 0 ? row.cells[peerIdx]?.trim() : '';
    if (!isSafeIdentifier(peer)) return [];
    return [
      {
        id: 'bgp-peer',
        labelKey: 'structured_action_detail',
        command: isCisco
          ? `show ip bgp neighbors ${peer}`
          : `display bgp peer ${peer} verbose`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'docker_networks') {
    const nameIdx = data.headers.findIndex((h) => /^NAME$/i.test(h));
    const idIdx = data.headers.findIndex((h) => /NETWORK\s+ID/i.test(h));
    const target = ((nameIdx >= 0 ? row.cells[nameIdx] : '') || (idIdx >= 0 ? row.cells[idIdx] : '')).trim();
    if (!isSafeIdentifier(target)) return [];
    const bin = /\bpodman\b/.test(cmdLower)
      ? 'podman'
      : /\bnerdctl\b/.test(cmdLower)
      ? 'nerdctl'
      : 'docker';
    return [
      {
        id: 'net-inspect',
        labelKey: 'structured_action_inspect',
        command: `${bin} network inspect ${target}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'docker_volumes') {
    const nameIdx = data.headers.findIndex((h) => /VOLUME\s+NAME/i.test(h));
    const target = nameIdx >= 0 ? row.cells[nameIdx]?.trim() : '';
    if (!isSafeIdentifier(target)) return [];
    const bin = /\bpodman\b/.test(cmdLower)
      ? 'podman'
      : /\bnerdctl\b/.test(cmdLower)
      ? 'nerdctl'
      : 'docker';
    return [
      {
        id: 'vol-inspect',
        labelKey: 'structured_action_inspect',
        command: `${bin} volume inspect ${target}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'win_processes') {
    const idIdx = data.headers.findIndex((h) => /^Id$/i.test(h));
    const pid = idIdx >= 0 ? row.cells[idIdx]?.trim() : '';
    if (!pid || !/^\d+$/.test(pid) || pid === '0') return [];
    return [
      {
        id: 'win-proc-detail',
        labelKey: 'structured_action_process',
        command: `Get-Process -Id ${pid} | Format-List Id,ProcessName,Path,CPU,WorkingSet64,StartTime`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'kube_top') {
    const nsIdx = data.headers.findIndex((h) => /^NAMESPACE$/i.test(h));
    const nameIdx = data.headers.findIndex((h) => /^NAME$/i.test(h));
    const name = nameIdx >= 0 ? row.cells[nameIdx]?.trim() : '';
    if (!isSafeIdentifier(name)) return [];
    const isNode = data.headers.some((h) => /^CPU%$/i.test(h)) || /\b(no|node|nodes)\b/.test(cmdLower);
    if (isNode) {
      return [
        {
          id: 'ktop-node-desc',
          labelKey: 'structured_action_describe',
          command: `kubectl describe node ${name}`,
          mode: 'run',
        },
      ];
    }
    const ns = nsIdx >= 0 ? row.cells[nsIdx]?.trim() : '';
    const nsArg = isSafeIdentifier(ns) ? `-n ${ns} ` : '';
    return [
      {
        id: 'ktop-pod-logs',
        labelKey: 'structured_action_logs',
        command: `kubectl logs --tail=100 ${nsArg}${name}`,
        mode: 'run',
      },
      {
        id: 'ktop-pod-desc',
        labelKey: 'structured_action_describe',
        command: `kubectl describe pod ${nsArg}${name}`,
        mode: 'run',
      },
    ];
  }

  if (data.kind === 'mount_points') {
    const targetIdx = data.headers.findIndex((h) => /^TARGET$/i.test(h));
    const rawTarget = (targetIdx >= 0 ? row.cells[targetIdx] : row.cells[0]) || '';
    const cleanTarget = rawTarget.replace(/^[\s│├└─|`+-]+/, '').trim();
    if (!isSafeMountPath(cleanTarget)) return [];
    const quoted = `'${cleanTarget.replace(/'/g, "'\\''")}'`;
    return [
      {
        id: 'mnt-top-space',
        labelKey: 'structured_action_top_space',
        command: `du -xh --max-depth=1 ${quoted} 2>/dev/null | sort -hr | head -n 20`,
        mode: 'run',
      },
    ];
  }

  return [];
}
