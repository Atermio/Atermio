import { stripTerminalEscapes } from './terminalColorizer';
import type { StructuredOutputData } from './structured/types';
import {
  parseDfOutput,
  parseFreeOutput,
  parseIpAddrOutput,
  parseLsblkOutput,
  parseMountPointsOutput,
  parsePsOutput,
  parseSocketsOutput,
  parseSystemctlOutput,
  parseWinProcessesOutput,
  parseWinServicesOutput,
} from './structured/system';
import {
  parseDockerImagesOutput,
  parseDockerNetworksOutput,
  parseDockerPsOutput,
  parseDockerStatsOutput,
  parseDockerVolumesOutput,
  parseHelmReleasesOutput,
  parseKubectlGetOutput,
  parseKubeTopOutput,
} from './structured/containers';
import {
  parseSwitchArpOutput,
  parseSwitchInterfaceBriefOutput,
  parseSwitchLldpOutput,
  parseSwitchMacOutput,
  parseSwitchNeighborsOutput,
  parseSwitchRouteOutput,
  parseSwitchVlanOutput,
} from './structured/netops';
import { parseSqlAsciiTableOutput } from './structured/sql';

export {
  STRUCTURED_CARD_HINT_DISMISSED_EVENT,
  STRUCTURED_CARD_HINT_DISMISSED_KEY,
  STRUCTURED_CARD_PREFS_EVENT,
  STRUCTURED_CARD_PREFS_KEY,
  dismissStructuredCardHint,
  getStructuredCardPreference,
  getStructuredCardTitleKey,
  isStructuredCardHintDismissed,
  setStructuredCardPreference,
} from './structured/types';
export type {
  CellTone,
  StructuredCardKind,
  StructuredMetricSummary,
  StructuredOutputData,
  StructuredRow,
  StructuredViewMode,
} from './structured/types';
export {
  compareStructuredCells,
  countVlanPorts,
  formatStructuredAsCsv,
  isVlanPortsHeader,
  parseHumanSizeToBytes,
} from './structured/common';
export { buildStructuredRowActions } from './structured/actions';
export type { StructuredActionLabelKey, StructuredRowAction } from './structured/actions';
export {
  analyzeEditableSqlQuery,
  buildLastInsertIdProbe,
  buildSqlMutationPlan,
  buildSqlSchemaProbeQuery,
  buildSqlUpdateStatements,
  classifySqlColumnType,
  dialectSupportsExplicitTransaction,
  formatSqlLiteral,
  formatSqlLiteralTyped,
  getOriginalSqlCell,
  getRequiredInsertColumnIndices,
  getTransactionBeginStatement,
  isActiveReplCompatibleWithSql,
  isSqlColumnRequiredForInsert,
  normalizeSqlDialect,
  parseLastInsertIdOutput,
  parseSqlSchemaProbeOutput,
  quoteSqlIdentifier,
  quoteSqlTable,
  refineInsertRollbackStatements,
  resolvePrimaryKeyHeaderIndices,
  resolveSqlDialect,
  splitSqlStatements,
  suggestSqlKeyColumns,
} from './structured/sqlEdit';
export type {
  SqlCellEdit,
  SqlCellValue,
  SqlColumnCategory,
  SqlColumnSchema,
  SqlEditBlockReason,
  SqlEditDialect,
  SqlEditTargetInfo,
  SqlInsertRollbackMeta,
  SqlMutationPlan,
  SqlTableSchemaMetadata,
  SqlUpdateBuildResult,
  SqlUpdateWarning,
} from './structured/sqlEdit';

/**
 * Pure detector & parser converting high-frequency DevOps & Network Switch command outputs
 * (`df -h`, `free -h`, `docker ps`, `kubectl get`, `ss`/`netstat`, `ps aux`/`ps -ef`,
 * `systemctl list-units`/`--failed`, `display/show interface brief`, `display/show vlan brief`)
 * into structured interactive card data. Returns `null` for non-matching outputs.
 */
export function parseStructuredCommandOutput(
  command: string | undefined,
  rawOutput: string
): StructuredOutputData | null {
  if (!rawOutput || rawOutput.length > 300_000) return null;
  const clean = stripTerminalEscapes(rawOutput, false).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = clean.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length < 2 || lines.length > 1500) return null;

  const cmdLower = (command || '').trim().toLowerCase();

  // Order fast, unambiguous structural detectors first
  if (/\bdf\b/.test(cmdLower) || lines.some((l) => /^Filesystem\s+/i.test(l.trim()))) {
    const df = parseDfOutput(lines);
    if (df) return df;
  }
  if (/\bfree\b/.test(cmdLower) || lines.some((l) => /^Mem:\s+/i.test(l.trim()))) {
    const freeRes = parseFreeOutput(lines);
    if (freeRes) return freeRes;
  }
  if (
    /\b(docker|podman|nerdctl)\s+images?\b/.test(cmdLower) ||
    lines.some(
      (l) =>
        /^REPOSITORY\s+.*\bTAG\b.*IMAGE\s+ID/i.test(l.trim()) ||
        /^IMAGE\s+ID\s+DISK\s+USAGE\b/i.test(l.trim())
    )
  ) {
    const imgs = parseDockerImagesOutput(lines);
    if (imgs) return imgs;
  }
  if (
    /\b(docker|podman|nerdctl)\s+network\s+(?:ls|list)\b/.test(cmdLower) ||
    lines.some((l) => /^NETWORK\s+ID\s+NAME\s+DRIVER\b/i.test(l.trim()))
  ) {
    const nets = parseDockerNetworksOutput(lines);
    if (nets) return nets;
  }
  if (
    /\b(docker|podman|nerdctl)\s+volume\s+(?:ls|list)\b/.test(cmdLower) ||
    lines.some((l) => /^DRIVER\s+VOLUME\s+NAME\b/i.test(l.trim()))
  ) {
    const vols = parseDockerVolumesOutput(lines);
    if (vols) return vols;
  }
  if (
    /\b(docker|podman|nerdctl)\s+stats\b/.test(cmdLower) ||
    lines.some(
      (l) =>
        (/\bCONTAINER\s+ID\b/i.test(l) || /^NAME\s+/i.test(l.trim())) &&
        /\bCPU\s*%/i.test(l) &&
        /\bMEM\s*%/i.test(l)
    )
  ) {
    const stats = parseDockerStatsOutput(lines);
    if (stats) return stats;
  }
  if (
    /\b(docker|podman|nerdctl)\s+(?:compose\s+)?ps\b|\bdocker-compose\s+ps\b/.test(cmdLower) ||
    lines.some(
      (l) =>
        /CONTAINER\s+ID/i.test(l) ||
        (/^NAME\s+/i.test(l.trim()) && /\bIMAGE\b/i.test(l) && /\bSERVICE\b/i.test(l) && /\bSTATUS\b/i.test(l))
    )
  ) {
    const docker = parseDockerPsOutput(lines);
    if (docker) return docker;
  }
  if (
    /\bhelm\s+(?:list|ls)\b/.test(cmdLower) ||
    lines.some((l) => /^NAME\s+NAMESPACE\s+REVISION\b/i.test(l.trim()) && /\bCHART\b/i.test(l))
  ) {
    const helmRes = parseHelmReleasesOutput(lines);
    if (helmRes) return helmRes;
  }
  if (/\b(ss|netstat)\b/.test(cmdLower) || lines.some((l) => /\bNetid\b.*\bState\b/i.test(l))) {
    const sockets = parseSocketsOutput(lines);
    if (sockets) return sockets;
  }
  if (
    /\b(?:get-service|gsv)\b/i.test(cmdLower) ||
    lines.some((l) => /^Status\s+Name\s+DisplayName\b/i.test(l.trim()))
  ) {
    const winSvc = parseWinServicesOutput(lines);
    if (winSvc) return winSvc;
  }
  if (
    /\b(?:get-process|gps)\b/i.test(cmdLower) ||
    lines.some((l) => /\bHandles\b/i.test(l) && /\bWS\(K\)/i.test(l) && /\bProcessName\b/i.test(l))
  ) {
    const winProc = parseWinProcessesOutput(lines);
    if (winProc) return winProc;
  }
  if (
    /\b(?:kubectl|oc|k3s)\s+top\b/.test(cmdLower) ||
    lines.some((l) => /^(?:NAMESPACE\s+)?NAME\s+CPU\(cores\)\s+/i.test(l.trim()) && /MEMORY\(bytes\)/i.test(l))
  ) {
    const kTop = parseKubeTopOutput(lines);
    if (kTop) return kTop;
  }
  if (
    /\b(?:findmnt|mount)\b/.test(cmdLower) ||
    lines.some((l) => /^TARGET\s+SOURCE\s+FSTYPE\b/i.test(l.trim()))
  ) {
    const mnt = parseMountPointsOutput(lines);
    if (mnt) return mnt;
  }
  if (
    /\bsystemctl\b/.test(cmdLower) ||
    lines.some(
      (l) =>
        /^UNIT\s+LOAD\s+ACTIVE\s+SUB\b/i.test(l.trim()) ||
        /^NEXT\s+LEFT\s+LAST\s+PASSED\s+UNIT\b/i.test(l.trim())
    )
  ) {
    const sys = parseSystemctlOutput(lines);
    if (sys) return sys;
  }
  if (
    /\bps\b/.test(cmdLower) ||
    lines.some((l) => /^(?:USER\s+PID\s+%CPU|UID\s+PID\s+PPID\s+C)\b/i.test(l.trim()))
  ) {
    const ps = parsePsOutput(lines);
    if (ps) return ps;
  }
  if (
    /\blsblk\b/.test(cmdLower) ||
    lines.some((l) => /^NAME\s+(?:MAJ:MIN|FSTYPE)\b/i.test(l.trim()))
  ) {
    const blk = parseLsblkOutput(lines);
    if (blk) return blk;
  }
  if (
    /\b(?:lldp|cdp)\b/i.test(cmdLower) ||
    lines.some((l) =>
      /^(?:System\s+Name\s+Local\s+Interface|Local\s+Interface\s+Chassis\s+ID|Local\s+Intf\s+Neighbor\s+Dev|Device\s+ID\s+Local\s+Intrfce)\b/i.test(
        l.trim()
      )
    )
  ) {
    const lldp = parseSwitchLldpOutput(lines);
    if (lldp) return lldp;
  }
  if (
    /\b(?:routing-table|route)\b|\bip\s+r\b/i.test(cmdLower) ||
    lines.some((l) =>
      /^(?:Destination\/Mask\s+Proto\s+Pre|Destination\s+Gateway\s+Genmask\s+Flags)\b/i.test(
        l.trim()
      )
    )
  ) {
    const routeRes = parseSwitchRouteOutput(lines, cmdLower);
    if (routeRes) return routeRes;
  }
  if (
    /\b(?:ospf|bgp)\b/i.test(cmdLower) ||
    lines.some((l) =>
      /^(?:Area\s+Id\s+Interface\s+Neighbor\s+id|Neighbor\s+ID\s+Pri\s+State|Peer\s+(?:V\s+)?AS\s+MsgRcvd|Neighbor\s+V\s+AS\s+MsgRcvd)\b/i.test(
        l.trim()
      )
    )
  ) {
    const swNeigh = parseSwitchNeighborsOutput(lines);
    if (swNeigh) return swNeigh;
  }
  if (
    /\b(?:dis|display|sh|show)\b.*\barp\b|\barp\b|\bip\s+(?:n|neigh|neighbor|neighbour)\b/i.test(
      cmdLower
    ) ||
    lines.some(
      (l) =>
        /^(?:IP\s+address\s+MAC\s+address|Protocol\s+Address\s+Age|Address\s+HWtype\s+HWaddress)\b/i.test(
          l.trim()
        ) ||
        /^[0-9a-f:.]+\s+dev\s+\S+\s+(?:lladdr\s+\S+\s+)?(?:REACHABLE|STALE|DELAY|PROBE|FAILED|INCOMPLETE|PERMANENT)\b/i.test(
          l.trim()
        )
    )
  ) {
    const swArp = parseSwitchArpOutput(lines);
    if (swArp) return swArp;
  }
  if (
    /\bip\b/.test(cmdLower) ||
    lines.some((l) => /^\d+:\s+[^:\s]+:\s+<[^>]*>/.test(l.trim()))
  ) {
    const ipRes = parseIpAddrOutput(lines, cmdLower);
    if (ipRes) return ipRes;
  }
  if (
    /\b(dis|display|sh|show)\b.*\bmac/i.test(cmdLower) ||
    lines.some((l) => /^(?:MAC\s+Address\s+|Vlan\s+Mac\s+Address\s+)/i.test(l.trim()))
  ) {
    const swMac = parseSwitchMacOutput(lines);
    if (swMac) return swMac;
  }
  if (
    /\b(dis|display|sh|show)\b.*\bint/i.test(cmdLower) ||
    lines.some((l) => /^Interface\s+/i.test(l.trim()))
  ) {
    const swIf = parseSwitchInterfaceBriefOutput(lines);
    if (swIf) return swIf;
  }
  if (
    /\b(dis|display|sh|show)\b.*\bvlan/i.test(cmdLower) ||
    lines.some((l) => /^(?:VLAN\s+(?:Name|ID)|VID\s+(?:Type|Status))\b/i.test(l.trim()))
  ) {
    const swVlan = parseSwitchVlanOutput(lines, cmdLower);
    if (swVlan) return swVlan;
  }
  const k8s = parseKubectlGetOutput(lines, cmdLower);
  if (k8s) return k8s;

  const sqlTable = parseSqlAsciiTableOutput(lines);
  if (sqlTable) return sqlTable;

  return null;
}
