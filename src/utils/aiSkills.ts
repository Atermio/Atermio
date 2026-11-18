import { AiSkill } from '../types';

const STORAGE_KEY_SKILLS = 'aiterminal_ai_skills';
const STORAGE_KEY_TOOLS_ENABLED = 'aiterminal_ai_tools_enabled';

export const BUILTIN_AI_SKILLS: AiSkill[] = [
  {
    id: 'builtin-perf-triage',
    name: 'Performance & Bottleneck Triage',
    slashCommand: '/perf-triage',
    description: 'Diagnose CPU spikes, memory leaks, swap thrashing, and disk I/O contention.',
    instructions:
      'Focus on low-overhead, non-intrusive performance diagnostics. Prioritize top resource-consuming PIDs, load averages, memory/swap pressure, and disk I/O wait metrics before proposing any service restarts.',
    scope: 'all',
    enabled: true,
    builtIn: true,
  },
  {
    id: 'builtin-net-audit',
    name: 'Network & Switch CLI Audit',
    slashCommand: '/net-audit',
    description: 'Inspect routing tables, VLAN trunks, STP state, ACLs, and open listening sockets.',
    instructions:
      'Perform structured L2/L3 network diagnostics. On switches/routers (H3C/Huawei/Cisco), inspect interface brief status, VLAN assignments, routing table, and STP state in read-only view first. On hosts, inspect listening sockets (`ss -tulnp` / `Get-NetTCPConnection`) and route rules.',
    scope: 'network',
    enabled: true,
    builtIn: true,
  },
  {
    id: 'builtin-log-forensics',
    name: 'Log & Crash Root-Cause Forensics',
    slashCommand: '/log-forensics',
    description: 'Analyze attached log files, stack traces, systemd journals, and dmesg errors.',
    instructions:
      'Carefully correlate timestamps, error codes, stack traces, and OOM/kernel events across attached logs and terminal history. Pinpoint the exact root cause and generate a targeted verification or remediation command.',
    scope: 'all',
    enabled: true,
    builtIn: true,
  },
  {
    id: 'builtin-container-k8s',
    name: 'Docker & Kubernetes Diagnostics',
    slashCommand: '/k8s-debug',
    description: 'Troubleshoot CrashLoopBackOff pods, container networking, mounts, and image pulls.',
    instructions:
      'Inspect container/pod events, exit codes (`Last State` / `OOMKilled`), recent container logs (`--tail=80`), and CNI/service endpoints systematically.',
    scope: 'linux',
    enabled: true,
    builtIn: true,
  },
];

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
  } catch {
    // Fallback to built-in skills on corrupt storage
  }
  saveAiSkills(BUILTIN_AI_SKILLS);
  return BUILTIN_AI_SKILLS;
}

export function saveAiSkills(skills: AiSkill[]): void {
  try {
    localStorage.setItem(STORAGE_KEY_SKILLS, JSON.stringify(skills));
    window.dispatchEvent(new CustomEvent('aiterminal_skills_updated'));
  } catch {
    // Ignore storage quota errors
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
  } catch {
    // Ignore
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
