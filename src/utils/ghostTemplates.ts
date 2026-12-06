import { invoke } from '@tauri-apps/api/core';
import { reportNonFatalError } from './errorHandling';

export type GhostPackTarget = 'linux' | 'switch' | 'all';

export interface GhostCommandPack {
  id: string;
  name: string;
  target: GhostPackTarget;
  sourceType: 'builtin-online' | 'custom-url' | 'local-file';
  sourceUrl?: string;
  presetId?: string;
  enabled: boolean;
  commands: string[];
  updatedAt: number;
}

export interface OnlineGhostPackPreset {
  id: string;
  nameKey: string;
  descKey: string;
  target: GhostPackTarget;
  provider: 'tldr' | 'cheat';
  homepageUrl: string;
  /** Primary CDN URLs (jsDelivr) */
  urls: string[];
  /** Fallback raw GitHub URLs (same length as `urls`) */
  fallbackUrls: string[];
}

interface CommandPackUrlResult {
  url: string;
  ok: boolean;
  text: string | null;
  error: string | null;
}

const STORAGE_KEY_SHARED_HISTORY_LINUX = 'aiterminal_ghost_shared_history_linux';
const STORAGE_KEY_SHARED_HISTORY_SWITCH = 'aiterminal_ghost_shared_history_switch';
const STORAGE_KEY_GHOST_PACKS = 'aiterminal_ghost_command_packs';
const STORAGE_KEY_SNIPPETS = 'aiterminal_snippets';
const MAX_SHARED_HISTORY = 500;
const MAX_COMMANDS_PER_PACK = 2000;

export const GHOST_SOURCES_UPDATED_EVENT = 'aiterminal_ghost_sources_updated';

function notifyGhostSourcesUpdated(): void {
  try {
    window.dispatchEvent(new CustomEvent(GHOST_SOURCES_UPDATED_EVENT));
  } catch (nonFatalErr) {
    reportNonFatalError('ghostTemplates', nonFatalErr);
  }
}

// ---------------------------------------------------------------------------
// 1. Cross-Session Persistent Shared Command History (per Linux / Switch)
// ---------------------------------------------------------------------------

export function getSharedGhostHistory(isSwitch: boolean): string[] {
  const key = isSwitch ? STORAGE_KEY_SHARED_HISTORY_SWITCH : STORAGE_KEY_SHARED_HISTORY_LINUX;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length >= 2);
  } catch {
    return [];
  }
}

export function recordSharedGhostHistory(command: string, isSwitch: boolean): void {
  const cleaned = (command || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  // Skip empty, multiline scripts, trivial 1-char commands, or explicit AI prompts
  if (
    cleaned.length < 3 ||
    cleaned.includes('\n') ||
    cleaned.length > 300 ||
    /^[@/]ai(?:\s|$)/i.test(cleaned) ||
    cleaned.startsWith('? ')
  ) {
    return;
  }
  // Never persist commands that look like inline credentials/secrets
  if (
    /(?:--password(?:=|\s+)|-p\s*\S+|bearer\s+\S+|api[_-]?key[=:]\s*\S+|token[=:]\s*\S+|secret[=:]\s*\S+)/i.test(
      cleaned
    )
  ) {
    return;
  }

  const key = isSwitch ? STORAGE_KEY_SHARED_HISTORY_SWITCH : STORAGE_KEY_SHARED_HISTORY_LINUX;
  try {
    const existing = getSharedGhostHistory(isSwitch).filter((c) => c !== cleaned);
    existing.push(cleaned);
    const trimmed = existing.length > MAX_SHARED_HISTORY
      ? existing.slice(existing.length - MAX_SHARED_HISTORY)
      : existing;
    localStorage.setItem(key, JSON.stringify(trimmed));
    notifyGhostSourcesUpdated();
  } catch (nonFatalErr) {
    reportNonFatalError('ghostTemplates', nonFatalErr);
  }
}

export function clearSharedGhostHistory(isSwitch?: boolean): void {
  try {
    if (isSwitch === undefined) {
      localStorage.removeItem(STORAGE_KEY_SHARED_HISTORY_LINUX);
      localStorage.removeItem(STORAGE_KEY_SHARED_HISTORY_SWITCH);
    } else {
      localStorage.removeItem(
        isSwitch ? STORAGE_KEY_SHARED_HISTORY_SWITCH : STORAGE_KEY_SHARED_HISTORY_LINUX
      );
    }
    notifyGhostSourcesUpdated();
  } catch (nonFatalErr) {
    reportNonFatalError('ghostTemplates', nonFatalErr);
  }
}

// ---------------------------------------------------------------------------
// 2. User Snippets Feed for Ghost Autocomplete
// ---------------------------------------------------------------------------

export function getSnippetGhostCommands(builtinSnippetCommands: string[] = []): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  const pushCmd = (cmd?: string) => {
    if (!cmd) return;
    const trimmed = cmd.replace(/\r\n/g, '\n').trim();
    if (!trimmed || trimmed.includes('\n') || trimmed.length < 2) return;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  };

  // Prioritize user-created custom snippets first
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SNIPPETS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.command === 'string') {
            pushCmd(item.command);
          }
        }
      }
    }
  } catch (nonFatalErr) {
    reportNonFatalError('ghostTemplates', nonFatalErr);
  }

  for (const cmd of builtinSnippetCommands) {
    pushCmd(cmd);
  }

  return result;
}

// ---------------------------------------------------------------------------
// 3. Installed / Imported / Online-Synced Command Packs
// ---------------------------------------------------------------------------

export function getGhostCommandPacks(): GhostCommandPack[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_GHOST_PACKS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is GhostCommandPack =>
        Boolean(p) &&
        typeof p.id === 'string' &&
        typeof p.name === 'string' &&
        Array.isArray(p.commands)
    );
  } catch {
    return [];
  }
}

export function saveGhostCommandPacks(packs: GhostCommandPack[]): void {
  try {
    localStorage.setItem(STORAGE_KEY_GHOST_PACKS, JSON.stringify(packs));
    notifyGhostSourcesUpdated();
  } catch (err) {
    console.error('Failed to save ghost command packs:', err);
  }
}

export function upsertGhostCommandPack(pack: GhostCommandPack): GhostCommandPack[] {
  const list = getGhostCommandPacks().filter((p) => p.id !== pack.id);
  const next = [pack, ...list];
  saveGhostCommandPacks(next);
  return next;
}

export function removeGhostCommandPack(id: string): GhostCommandPack[] {
  const next = getGhostCommandPacks().filter((p) => p.id !== id);
  saveGhostCommandPacks(next);
  return next;
}

export function toggleGhostCommandPack(id: string, enabled: boolean): GhostCommandPack[] {
  const next = getGhostCommandPacks().map((p) => (p.id === id ? { ...p, enabled } : p));
  saveGhostCommandPacks(next);
  return next;
}

function normalizeDedupKey(cmd: string): string {
  return cmd.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function getEnabledPackCommands(isSwitch: boolean): string[] {
  const packs = getGhostCommandPacks();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const pack of packs) {
    if (!pack.enabled) continue;
    if (isSwitch && pack.target === 'linux') continue;
    if (!isSwitch && pack.target === 'switch') continue;
    for (const cmd of pack.commands) {
      if (typeof cmd !== 'string') continue;
      const trimmed = cmd.replace(/\s+/g, ' ').trim();
      const key = trimmed.toLowerCase();
      if (trimmed.length >= 2 && !seen.has(key)) {
        seen.add(key);
        out.push(trimmed);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 4. Universal Parser: tldr (.md), navi (.cheat), cheat/cheatsheets, JSON, TXT
// ---------------------------------------------------------------------------

// Obsolete / legacy printer / floppy / uucp / X11-font commands filtered out when importing
// full command index dictionaries such as jaywcjlove/linux-command `dist/data.json`.
const LEGACY_NON_OPS_COMMANDS = new Set([
  'accept', 'reject', 'cancel', 'cupsdisable', 'cupsenable', 'lp', 'lpadmin', 'lpc', 'lpq', 'lpr',
  'lprm', 'lpstat', 'arj', 'unarj', 'lha', 'compress', 'uncompress', 'eject', 'cdrecord', 'mkbootdisk',
  'lilo', 'grub', 'cu', 'uucico', 'uupick', 'uuto', 'talk', 'mesg', 'write', 'wall', 'elm', 'jed',
  'joe', 'pico', 'ed', 'ex', 'ispell', 'spell', 'beep', 'figlet', 'cal', 'dc', 'mtools', 'rlogin',
  'rsh', 'rcp', 'rexec', 'ftpcount', 'ftpshut', 'ftptop', 'ftpwho', 'nisdomainname', 'ypdomainname',
  'startx', 'xinit', 'xhost', 'xlsatoms', 'xlsclients', 'xlsfonts', 'xrandr', 'xset', 'xauth', 'xclip',
  'gpm', 'protoize', 'unprotoize', 'consoletype', 'runlevel', 'telinit', 'chkconfig', 'ntsysv', 'rcconf',
  'bye', 'dris', 'volname', 'zfore', 'znew', 'true', 'false', 'yes', 'break', 'continue', 'return',
  'shift', 'set', 'unset', 'export', 'local', 'readonly', 'declare', 'builtin', 'command', 'exec',
  'eval', 'shopt', 'trap', 'wait', 'jobs', 'bg', 'fg', 'disown', 'dirs', 'pushd', 'popd', 'alias', 'unalias',
]);

function normalizeTldrPlaceholders(cmd: string): string {
  // Convert tldr `{{path/to/file}}` or `{{[-a|--all]}}` into concise readable CLI forms
  return cmd
    .replace(/\{\{\[([^|\]]+)\|[^\]]+\]\}\}/g, '$1')
    .replace(/\{\{([^}]+)\}\}/g, '<$1>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseCommandPackText(
  rawText: string,
  hint: 'auto' | 'tldr' | 'cheat' | 'navi' | 'json' | 'txt' = 'auto'
): string[] {
  const text = (rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text.trim()) return [];

  const seen = new Set<string>();
  const commands: string[] = [];
  const push = (line: string) => {
    if (commands.length >= MAX_COMMANDS_PER_PACK) return;
    const cleaned = line.replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned.length < 2 || cleaned.length > 260) return;
    if (cleaned.includes('\n')) return;
    const key = normalizeDedupKey(cleaned);
    if (!seen.has(key)) {
      seen.add(key);
      commands.push(cleaned);
    }
  };

  // A. JSON format (`["cmd1", "cmd2"]`, `{ commands: [...] }`, `{ snippets: [{ command }] }`,
  //    or jaywcjlove/linux-command `dist/data.json` dictionary `{ [name]: { n, p, d } }`)
  const trimmed = text.trim();
  if (hint === 'json' || trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string') push(item);
          else if (item && typeof item.command === 'string') push(item.command);
        }
        if (commands.length > 0) return commands;
      } else if (parsed && typeof parsed === 'object') {
        const parsedObj = parsed as { commands?: unknown; snippets?: unknown };
        const arr = Array.isArray(parsedObj.commands)
          ? parsedObj.commands
          : Array.isArray(parsedObj.snippets)
          ? parsedObj.snippets
          : null;
        if (arr) {
          for (const item of arr) {
            if (typeof item === 'string') push(item);
            else if (item && typeof item === 'object' && typeof (item as { command?: unknown }).command === 'string') {
              push((item as { command: string }).command);
            }
          }
          if (commands.length > 0) return commands;
        } else {
          // Detect dictionary schema `{ "7z": { "n": "7z", "p": "/7z", "d": "..." }, ... }`
          const entries = Object.values(parsed as Record<string, { n?: unknown } | null>);
          const looksLikeLinuxCmdIndex =
            entries.length >= 10 &&
            entries.slice(0, 10).every((v) => v && typeof v === 'object' && typeof v.n === 'string');
          if (looksLikeLinuxCmdIndex) {
            for (const entry of entries) {
              const name = String(entry?.n || '').trim();
              if (!name || name.length < 2 || LEGACY_NON_OPS_COMMANDS.has(name.toLowerCase())) {
                continue;
              }
              push(`${name} `);
            }
            if (commands.length > 0) return commands;
          }
        }
      }
    } catch (nonFatalErr) {
      reportNonFatalError('ghostTemplates', nonFatalErr);
    }
  }

  const lines = text.split('\n');

  // B. tldr-pages Markdown format (`# cmd`, `> desc`, `- example:`, `` `command` ``)
  const looksLikeTldr =
    hint === 'tldr' ||
    (lines.some((l) => /^#\s+\S+/.test(l)) && lines.some((l) => /^`[^`]+`\s*$/.test(l.trim())));
  if (looksLikeTldr) {
    for (const line of lines) {
      const m = line.trim().match(/^`([^`]+)`\s*$/);
      if (m && m[1]) {
        push(normalizeTldrPlaceholders(m[1]));
      }
    }
    if (commands.length > 0) return commands;
  }

  // C. Generic Markdown with fenced code blocks (```bash / ```sh / ```)
  if (text.includes('```')) {
    let inFence = false;
    for (const line of lines) {
      const t = line.trim();
      if (t.startsWith('```')) {
        inFence = !inFence;
        continue;
      }
      if (inFence) {
        if (!t || t.startsWith('#') || t.startsWith('//')) continue;
        push(t.replace(/^\$\s+/, ''));
      }
    }
    if (commands.length > 0) return commands;
  }

  // D. navi `.cheat` & `cheat/cheatsheets` & plain `.txt` / `.sh`
  let inFrontmatter = false;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (i === 0 && t === '---') {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (t === '---') inFrontmatter = false;
      continue;
    }
    if (!t) continue;
    // Skip comments, navi tags (`% ...`), navi variable generators (`$ var: ...`), headings
    if (
      t.startsWith('#') ||
      t.startsWith('%') ||
      t.startsWith('//') ||
      t.startsWith(';') ||
      /^\$\s+[a-zA-Z_][a-zA-Z0-9_]*\s*:/.test(t)
    ) {
      continue;
    }
    // Skip lines that look like prose sentences rather than CLI commands
    if (/^(?:To |Note:|See also|Example:|Usage:|Description:)/i.test(t)) {
      continue;
    }
    push(t.replace(/^\$\s+/, ''));
  }

  return commands;
}

// ---------------------------------------------------------------------------
// 5. Built-in Official Open-Source Online Command Pack Presets
// ---------------------------------------------------------------------------

function buildTldrPresetUrls(entries: Array<['linux' | 'common', string]>): {
  urls: string[];
  fallbackUrls: string[];
} {
  return {
    urls: entries.map(
      ([section, name]) =>
        `https://cdn.jsdelivr.net/gh/tldr-pages/tldr@main/pages/${section}/${name}.md`
    ),
    fallbackUrls: entries.map(
      ([section, name]) =>
        `https://raw.githubusercontent.com/tldr-pages/tldr/main/pages/${section}/${name}.md`
    ),
  };
}

function buildCheatPresetUrls(names: string[]): { urls: string[]; fallbackUrls: string[] } {
  return {
    urls: names.map(
      (name) => `https://cdn.jsdelivr.net/gh/cheat/cheatsheets@master/${name}`
    ),
    fallbackUrls: names.map(
      (name) => `https://raw.githubusercontent.com/cheat/cheatsheets/master/${name}`
    ),
  };
}

const TLDR_LINUX_OPS_URLS = buildTldrPresetUrls([
  ['linux', 'systemctl'],
  ['linux', 'journalctl'],
  ['linux', 'ss'],
  ['linux', 'ip'],
  ['linux', 'ip-address'],
  ['linux', 'ip-route'],
  ['linux', 'ip-link'],
  ['linux', 'lsblk'],
  ['linux', 'mount'],
  ['linux', 'free'],
  ['linux', 'iptables'],
  ['linux', 'ufw'],
  ['linux', 'firewall-cmd'],
  ['linux', 'nmcli'],
  ['linux', 'netplan'],
  ['linux', 'sysctl'],
  ['linux', 'lscpu'],
  ['linux', 'lspci'],
  ['linux', 'lsusb'],
  ['linux', 'dmidecode'],
  ['linux', 'strace'],
  ['linux', 'iotop'],
  ['linux', 'ncdu'],
  ['linux', 'fuser'],
  ['linux', 'apt'],
  ['linux', 'dnf'],
  ['linux', 'yum'],
  ['linux', 'dmesg'],
  ['linux', 'ethtool'],
  ['common', 'docker'],
  ['common', 'docker-compose'],
  ['common', 'curl'],
  ['common', 'rsync'],
  ['common', 'tar'],
  ['common', 'find'],
  ['common', 'grep'],
  ['common', 'awk'],
  ['common', 'sed'],
  ['common', 'ssh'],
  ['common', 'scp'],
  ['common', 'lsof'],
  ['common', 'df'],
  ['common', 'du'],
  ['common', 'ps'],
  ['common', 'kill'],
  ['common', 'chmod'],
  ['common', 'chown'],
  ['common', 'crontab'],
  ['common', 'tcpdump'],
  ['common', 'nginx'],
  ['common', 'openssl'],
  ['common', 'tmux'],
  ['common', 'jq'],
  ['common', 'dig'],
  ['common', 'nmap'],
  ['common', 'git'],
]);

const TLDR_K8S_CLOUD_URLS = buildTldrPresetUrls([
  ['common', 'kubectl'],
  ['common', 'kubectl-get'],
  ['common', 'kubectl-logs'],
  ['common', 'kubectl-exec'],
  ['common', 'kubectl-describe'],
  ['common', 'kubectl-apply'],
  ['common', 'kubectl-rollout'],
  ['common', 'kubectl-port-forward'],
  ['common', 'helm'],
  ['common', 'docker-ps'],
  ['common', 'docker-logs'],
  ['common', 'docker-exec'],
  ['common', 'docker-run'],
  ['common', 'docker-build'],
  ['common', 'docker-network'],
  ['common', 'docker-volume'],
  ['common', 'podman'],
  ['common', 'terraform'],
  ['common', 'ansible'],
  ['common', 'ansible-playbook'],
  ['common', 'gh'],
  ['common', 'git-log'],
  ['common', 'git-diff'],
  ['common', 'git-rebase'],
  ['common', 'git-stash'],
  ['common', 'git-checkout'],
  ['common', 'git-reset'],
  ['common', 'python'],
  ['common', 'pip'],
  ['common', 'uv'],
]);

const CHEAT_SYSADMIN_URLS = buildCheatPresetUrls([
  'docker',
  'systemd',
  'ss',
  'ip',
  'tcpdump',
  'iptables',
  'find',
  'tar',
  'rsync',
  'ssh',
  'openssl',
  'curl',
  'awk',
  'sed',
  'grep',
  'lsof',
  'df',
  'du',
  'ps',
  'git',
  'tmux',
  'cron',
  'mysql',
  'psql',
  'jq',
  'nmap',
  'dig',
  'netstat',
  'chmod',
  'xargs',
]);

export const ONLINE_GHOST_PACK_PRESETS: OnlineGhostPackPreset[] = [
  {
    id: 'preset-tldr-linux-ops',
    nameKey: 'ghost_preset_tldr_linux_name',
    descKey: 'ghost_preset_tldr_linux_desc',
    target: 'linux',
    provider: 'tldr',
    homepageUrl: 'https://github.com/tldr-pages/tldr',
    urls: TLDR_LINUX_OPS_URLS.urls,
    fallbackUrls: TLDR_LINUX_OPS_URLS.fallbackUrls,
  },
  {
    id: 'preset-tldr-k8s-cloud',
    nameKey: 'ghost_preset_tldr_k8s_name',
    descKey: 'ghost_preset_tldr_k8s_desc',
    target: 'linux',
    provider: 'tldr',
    homepageUrl: 'https://github.com/tldr-pages/tldr',
    urls: TLDR_K8S_CLOUD_URLS.urls,
    fallbackUrls: TLDR_K8S_CLOUD_URLS.fallbackUrls,
  },
  {
    id: 'preset-cheat-sysadmin',
    nameKey: 'ghost_preset_cheat_sysadmin_name',
    descKey: 'ghost_preset_cheat_sysadmin_desc',
    target: 'linux',
    provider: 'cheat',
    homepageUrl: 'https://github.com/cheat/cheatsheets',
    urls: CHEAT_SYSADMIN_URLS.urls,
    fallbackUrls: CHEAT_SYSADMIN_URLS.fallbackUrls,
  },
];

export async function syncOnlinePresetPack(
  preset: OnlineGhostPackPreset,
  displayName: string
): Promise<{ pack: GhostCommandPack; fetchedCount: number; totalCount: number }> {
  const primaryResults = await invoke<CommandPackUrlResult[]>('hub_fetch_command_pack_urls', {
    urls: preset.urls,
  });

  // Collect any failed indices and retry them via fallback raw.githubusercontent.com URLs
  const failedIndices: number[] = [];
  for (let i = 0; i < primaryResults.length; i++) {
    if (!primaryResults[i]?.ok && preset.fallbackUrls[i]) {
      failedIndices.push(i);
    }
  }

  const finalTexts: string[] = [];
  for (const r of primaryResults) {
    if (r?.ok && r.text) finalTexts.push(r.text);
  }

  if (failedIndices.length > 0) {
    const retryUrls = failedIndices.map((i) => preset.fallbackUrls[i]);
    const retryResults = await invoke<CommandPackUrlResult[]>('hub_fetch_command_pack_urls', {
      urls: retryUrls,
    });
    for (const r of retryResults) {
      if (r?.ok && r.text) finalTexts.push(r.text);
    }
  }

  if (finalTexts.length === 0) {
    const firstErr = primaryResults.find((r) => r?.error)?.error || 'Network error';
    throw new Error(firstErr);
  }

  const seen = new Set<string>();
  const allCommands: string[] = [];
  for (const text of finalTexts) {
    const parsed = parseCommandPackText(text, preset.provider);
    for (const cmd of parsed) {
      if (allCommands.length >= MAX_COMMANDS_PER_PACK) break;
      const key = normalizeDedupKey(cmd);
      if (!seen.has(key)) {
        seen.add(key);
        allCommands.push(cmd);
      }
    }
  }

  const pack: GhostCommandPack = {
    id: preset.id,
    name: displayName,
    target: preset.target,
    sourceType: 'builtin-online',
    sourceUrl: preset.homepageUrl,
    presetId: preset.id,
    enabled: true,
    commands: allCommands,
    updatedAt: Date.now(),
  };

  upsertGhostCommandPack(pack);
  return { pack, fetchedCount: finalTexts.length, totalCount: preset.urls.length };
}

/**
 * Converts GitHub web `blob` URLs (e.g. `https://github.com/owner/repo/blob/master/dist/data.json`)
 * into fast jsDelivr CDN URL + raw.githubusercontent.com fallback automatically.
 */
function resolveRemotePackUrls(rawUrl: string): { primary: string; fallback?: string } {
  const trimmed = rawUrl.trim();
  const ghBlob = trimmed.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i);
  if (ghBlob) {
    const [, owner, repo, branch, filePath] = ghBlob;
    return {
      primary: `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}/${filePath}`,
      fallback: `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filePath}`,
    };
  }
  const ghRaw = trimmed.match(/^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/i);
  if (ghRaw) {
    const [, owner, repo, branch, filePath] = ghRaw;
    return {
      primary: `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}/${filePath}`,
      fallback: trimmed,
    };
  }
  return { primary: trimmed };
}

export async function syncCustomUrlPack(
  url: string,
  name: string,
  target: GhostPackTarget,
  existingId?: string
): Promise<GhostCommandPack> {
  const trimmedUrl = url.trim();
  const { primary, fallback } = resolveRemotePackUrls(trimmedUrl);
  let resList = await invoke<CommandPackUrlResult[]>('hub_fetch_command_pack_urls', {
    urls: [primary],
  });
  let res = resList[0];
  if ((!res || !res.ok || !res.text) && fallback) {
    resList = await invoke<CommandPackUrlResult[]>('hub_fetch_command_pack_urls', {
      urls: [fallback],
    });
    res = resList[0];
  }
  if (!res || !res.ok || !res.text) {
    throw new Error(res?.error || 'Failed to fetch URL');
  }
  const commands = parseCommandPackText(res.text, 'auto');
  if (commands.length === 0) {
    throw new Error('No valid commands parsed from remote content');
  }
  // If re-importing the same URL, update the existing pack in-place instead of creating a duplicate
  const matchedExisting = existingId
    ? getGhostCommandPacks().find((p) => p.id === existingId)
    : getGhostCommandPacks().find(
        (p) => p.sourceUrl && p.sourceUrl.trim().toLowerCase() === trimmedUrl.toLowerCase()
      );
  const pack: GhostCommandPack = {
    id:
      matchedExisting?.id ||
      existingId ||
      `pack-url-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: name.trim() || matchedExisting?.name || trimmedUrl.split('/').pop() || 'Remote Pack',
    target,
    sourceType: 'custom-url',
    sourceUrl: trimmedUrl,
    enabled: matchedExisting ? matchedExisting.enabled : true,
    commands,
    updatedAt: Date.now(),
  };
  upsertGhostCommandPack(pack);
  return pack;
}
