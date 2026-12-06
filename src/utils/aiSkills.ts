import { AiSkill } from '../types';
import { BUILTIN_HUB_SKILLS } from '../data/builtinHubCatalog';
import { reportNonFatalError } from './errorHandling';

const STORAGE_KEY_SKILLS = 'aiterminal_ai_skills';
const STORAGE_KEY_TOOLS_ENABLED = 'aiterminal_ai_tools_enabled';

export const BUILTIN_AI_SKILLS: AiSkill[] = [
  {
    id: 'builtin-perf-triage',
    name: 'Performance & Bottleneck Triage',
    nameZh: '性能瓶颈与负载诊断',
    slashCommand: '/perf-triage',
    description: 'Diagnose CPU spikes, memory leaks, swap thrashing, and disk I/O contention.',
    descriptionZh: '诊断 CPU 飙高、内存泄漏、Swap 抖动及磁盘 I/O 争抢问题。',
    instructions:
      'Focus on low-overhead, non-intrusive performance diagnostics. Prioritize top resource-consuming PIDs, load averages, memory/swap pressure, and disk I/O wait metrics before proposing any service restarts.',
    scope: 'all',
    enabled: true,
    builtIn: true,
  },
  {
    id: 'builtin-net-audit',
    name: 'Network & Switch CLI Audit',
    nameZh: '网络与交换机 CLI 巡检',
    slashCommand: '/net-audit',
    description: 'Inspect routing tables, VLAN trunks, STP state, ACLs, and open listening sockets.',
    descriptionZh: '检查路由表、VLAN Trunk、STP 状态、ACL 及主机监听端口。',
    instructions:
      'Perform structured L2/L3 network diagnostics. On switches/routers (H3C/Huawei/Cisco), inspect interface brief status, VLAN assignments, routing table, and STP state in read-only view first. On hosts, inspect listening sockets (`ss -tulnp` / `Get-NetTCPConnection`) and route rules.',
    scope: 'network',
    enabled: true,
    builtIn: true,
  },
  {
    id: 'builtin-log-forensics',
    name: 'Log & Crash Root-Cause Forensics',
    nameZh: '日志与崩溃根因溯源',
    slashCommand: '/log-forensics',
    description: 'Analyze attached log files, stack traces, systemd journals, and dmesg errors.',
    descriptionZh: '关联分析附件日志、调用栈、systemd 日志及内核 dmesg 报错。',
    instructions:
      'Carefully correlate timestamps, error codes, stack traces, and OOM/kernel events across attached logs and terminal history. Pinpoint the exact root cause and generate a targeted verification or remediation command.',
    scope: 'all',
    enabled: true,
    builtIn: true,
  },
  {
    id: 'builtin-container-k8s',
    name: 'Docker & Kubernetes Diagnostics',
    nameZh: 'Docker 与 Kubernetes 排障',
    slashCommand: '/k8s-debug',
    description: 'Troubleshoot CrashLoopBackOff pods, container networking, mounts, and image pulls.',
    descriptionZh: '排查 Pod CrashLoopBackOff、容器网络、挂载卷及镜像拉取故障。',
    instructions:
      'Inspect container/pod events, exit codes (`Last State` / `OOMKilled`), recent container logs (`--tail=80`), and CNI/service endpoints systematically.',
    scope: 'linux',
    enabled: true,
    builtIn: true,
  },
];

/**
 * Dynamically resolves localized skill title & description for the active UI language.
 * Works both for newly installed skills carrying `nameZh`/`descriptionZh` and for
 * previously installed built-in/Hub skills already persisted in localStorage.
 */
export function getLocalizedSkillText(
  skill: AiSkill,
  lang: string
): { name: string; description: string } {
  const isZh = lang === 'zh-CN' || lang.toLowerCase().startsWith('zh');
  const slashKey = (skill.slashCommand || '').trim().toLowerCase();

  const builtinMatch = BUILTIN_AI_SKILLS.find(
    (b) => b.id === skill.id || b.slashCommand.toLowerCase() === slashKey
  );
  const hubMatch = !builtinMatch
    ? BUILTIN_HUB_SKILLS.find(
        (h) => h.id === skill.id || h.slashCommand.trim().toLowerCase() === slashKey
      )
    : undefined;

  const enName = builtinMatch?.name || hubMatch?.name || skill.name;
  const zhName = skill.nameZh || builtinMatch?.nameZh || hubMatch?.nameZh || skill.name;
  const enDesc = builtinMatch?.description || hubMatch?.description || skill.description;
  const zhDesc =
    skill.descriptionZh || builtinMatch?.descriptionZh || hubMatch?.descriptionZh || skill.description;

  return {
    name: isZh ? zhName : enName,
    description: isZh ? zhDesc : enDesc,
  };
}

export function getSavedAiSkills(): AiSkill[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SKILLS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        // Ensure built-in skills remain available if missing
        const existingIds = new Set(parsed.map((s: AiSkill) => s.id));
        const merged = [...parsed];
        for (const b of BUILTIN_AI_SKILLS) {
          if (!existingIds.has(b.id)) {
            merged.push(b);
          }
        }
        return merged;
      }
    }
  } catch (nonFatalErr) {
    reportNonFatalError('aiSkills', nonFatalErr);
  }
  saveAiSkills(BUILTIN_AI_SKILLS);
  return BUILTIN_AI_SKILLS;
}

export function saveAiSkills(skills: AiSkill[]): void {
  try {
    localStorage.setItem(STORAGE_KEY_SKILLS, JSON.stringify(skills));
    window.dispatchEvent(new CustomEvent('aiterminal_skills_updated'));
  } catch (nonFatalErr) {
    reportNonFatalError('aiSkills', nonFatalErr);
  }
}

export function isAiToolsEnabled(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_TOOLS_ENABLED);
    return raw === null ? true : raw === 'true';
  } catch {
    return true;
  }
}

export function setAiToolsEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY_TOOLS_ENABLED, String(enabled));
  } catch (nonFatalErr) {
    reportNonFatalError('aiSkills', nonFatalErr);
  }
}

/**
 * Matches a leading `/slash-skill` command in user input, returning the resolved skill
 * and cleaned user prompt.
 */
export function resolveSlashSkillFromInput(
  rawInput: string,
  skills: AiSkill[] = getSavedAiSkills()
): { skill: AiSkill | null; remainingPrompt: string } {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith('/')) {
    return { skill: null, remainingPrompt: trimmed };
  }
  const firstSpace = trimmed.indexOf(' ');
  const token = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();
  const rest = firstSpace === -1 ? '' : trimmed.slice(firstSpace + 1).trim();

  const matched = skills.find(
    (s) => s.enabled && s.slashCommand.trim().toLowerCase() === token
  );
  if (!matched) {
    return { skill: null, remainingPrompt: trimmed };
  }
  return {
    skill: matched,
    remainingPrompt: rest || matched.description,
  };
}

/**
 * Parses a standard YAML-frontmatter `SKILL.md` markdown document into an `AiSkill`.
 */
export function parseSkillMarkdown(markdown: string, filenameFallback = 'custom-skill'): Omit<AiSkill, 'id'> {
  const text = markdown.replace(/\r\n/g, '\n').trim();
  let name = filenameFallback.replace(/\.md$/i, '');
  let description = '';
  let scope: AiSkill['scope'] = 'all';
  let slashCommand = '';
  let body = text;

  if (text.startsWith('---\n')) {
    const endIdx = text.indexOf('\n---', 4);
    if (endIdx !== -1) {
      const frontmatter = text.slice(4, endIdx);
      body = text.slice(endIdx + 4).trim();
      for (const line of frontmatter.split('\n')) {
        const sep = line.indexOf(':');
        if (sep === -1) continue;
        const key = line.slice(0, sep).trim().toLowerCase();
        const val = line
          .slice(sep + 1)
          .trim()
          .replace(/^['"]|['"]$/g, '');
        if (key === 'name' && val) name = val;
        if (key === 'description' && val) description = val;
        if (key === 'slash' || key === 'command' || key === 'slash_command') slashCommand = val;
        if (key === 'scope' && ['all', 'linux', 'windows', 'network'].includes(val)) {
          scope = val as AiSkill['scope'];
        }
      }
    }
  }

  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'skill';
  const normalizedSlash = slashCommand
    ? slashCommand.startsWith('/')
      ? slashCommand
      : `/${slashCommand}`
    : `/${slug}`;

  return {
    name,
    slashCommand: normalizedSlash,
    description: description || body.split('\n')[0]?.replace(/^#+\s*/, '').slice(0, 120) || name,
    instructions: body || description || name,
    scope,
    enabled: true,
    builtIn: false,
  };
}

/**
 * Exports an `AiSkill` into standard YAML-frontmatter `SKILL.md` format.
 */
export function serializeSkillToMarkdown(skill: AiSkill): string {
  return [
    '---',
    `name: "${skill.name.replace(/"/g, '\\"')}"`,
    `slash_command: "${skill.slashCommand}"`,
    `scope: "${skill.scope}"`,
    `description: "${skill.description.replace(/"/g, '\\"')}"`,
    '---',
    '',
    skill.instructions.trim(),
    '',
  ].join('\n');
}
