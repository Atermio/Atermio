import React, { useEffect, useState, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Z_LAYER } from '../utils/zIndex';
import {
  X,
  Store,
  Sparkles,
  Wrench,
  Rocket,
  BookOpen,
  Globe,
  Search,
  ShieldCheck,
  Check,
  Clock,
  Download,
  Trash2,
  Plus,
  RefreshCw,
  AlertTriangle,
  Cpu,
  Copy,
  FileJson,
  ChevronDown,
  ChevronUp,
  Eye,
  Pencil,
  RotateCcw,
  PlugZap,
  Loader2,
  CheckCircle2,
  XCircle,
} from 'lucide-react';
import {
  AiConfig,
  HubDeployRecipe,
  HubKbPack,
  HubMcpItem,
  HubRegistrySource,
  HubSkillItem,
  LocalRuntimeInfo,
  McpServerConfig,
  McpToolInfo,
  RiskLevel,
  SavedSession,
  Session,
} from '../types';
import { useI18n } from '../utils/i18n';
import { exportTextFileWithDialog } from '../utils/exportTextFile';
import {
  BUILTIN_DEPLOY_RECIPES,
  BUILTIN_HUB_KB_PACKS,
  BUILTIN_HUB_MCPS,
  BUILTIN_HUB_SKILLS,
} from '../data/builtinHubCatalog';
import {
  getHubCustomKbs,
  getHubCustomMcps,
  getHubCustomRecipes,
  getHubCustomSkills,
  getHubInstalledRecords,
  getHubSources,
  markHubItemInstalled,
  saveHubCustomKbs,
  saveHubCustomMcps,
  saveHubCustomRecipes,
  saveHubCustomSkills,
  saveHubSources,
  unmarkHubItemInstalled,
} from '../utils/hubStorage';
import { MarkdownRenderer } from './MarkdownRenderer';
import { getSavedAiSkills, saveAiSkills } from '../utils/aiSkills';
import { getKbConfig, getSavedMcpServers, saveKbConfig, saveMcpServers } from '../utils/aiEcosystem';
import { DeployRunnerDrawer } from './DeployRunnerDrawer';
import { ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';

const OFFICIAL_HUB_REGISTRY_TEMPLATE = JSON.stringify(
  {
    version: '1.0.0',
    name: 'Corp Private Ops Hub',
    skills: [
      {
        id: 'corp-skill-app-health',
        name: 'App Health Quick Check',
        nameZh: '业务服务健康巡检',
        slashCommand: '/app-health',
        description: 'Inspect service status, listening ports, and recent error logs.',
        descriptionZh: '检查核心业务进程状态、监听端口及最近错误日志。',
        category: 'Ops',
        trust: 'private',
        author: 'Internal Ops Team',
        version: '1.0.0',
        scope: 'linux',
        tags: ['health', 'ops'],
        instructions:
          'Check systemd service status, ss -tulnp listening ports, and the last 50 error lines in journalctl before suggesting remediation.',
      },
    ],
    mcps: [
      {
        id: 'corp-mcp-cmdb',
        name: 'Internal CMDB MCP',
        nameZh: '企业 CMDB 查询 MCP',
        description: 'Query internal host inventory and ownership via stdio MCP.',
        descriptionZh: '通过 stdio MCP 查询内网资产主机与负责人信息。',
        category: 'Core',
        trust: 'private',
        author: 'Internal Ops Team',
        version: '1.0.0',
        runtime: 'npx',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@corp/cmdb-mcp-server'],
        envFields: [
          {
            key: 'CMDB_TOKEN',
            label: 'CMDB API Token',
            labelZh: 'CMDB 访问令牌',
            placeholder: 'cmdb_token_xxx',
            required: true,
            secret: true,
          },
        ],
        permissions: ['Read-only CMDB API queries'],
        tags: ['cmdb', 'private'],
      },
    ],
    recipes: [
      {
        id: 'corp-recipe-node-agent',
        name: 'Install Internal Monitoring Agent',
        nameZh: '一键安装内网监控探针',
        description: 'Deploy and verify the internal monitoring agent on Linux hosts.',
        descriptionZh: '在 Linux 主机上自动部署并校验内网监控探针。',
        category: 'Monitoring',
        trust: 'private',
        author: 'Internal Ops Team',
        version: '1.0.0',
        targetOs: ['linux'],
        riskLevel: 'safe',
        estimatedSeconds: 30,
        tags: ['monitoring', 'agent'],
        params: [
          {
            key: 'AGENT_PORT',
            label: 'Agent Listen Port',
            labelZh: '探针监听端口',
            defaultValue: '9100',
            required: true,
          },
        ],
        steps: [
          {
            id: 'check-port',
            title: 'Verify port availability',
            titleZh: '检查端口占用',
            commandTemplate: 'ss -tulnp | grep :{{AGENT_PORT}} || echo "Port {{AGENT_PORT}} is free"',
            riskLevel: 'safe',
          },
        ],
      },
    ],
    kbPacks: [
      {
        id: 'corp-kb-runbook',
        name: 'Internal Incident Runbook',
        nameZh: '企业应急故障排查手册',
        description: 'Standard escalation contacts and rollback SOP.',
        descriptionZh: '标准故障响应流程、值班升级路径与回滚 SOP。',
        category: 'Runbook',
        trust: 'private',
        author: 'Internal Ops Team',
        version: '1.0.0',
        filename: 'corp_incident_runbook.md',
        tags: ['runbook', 'sop'],
        content: '# Internal Incident Runbook\n\n## 1. Triage Checklist\n- Check CPU/Memory/Disk\n- Inspect recent deployment commits\n',
      },
    ],
  },
  null,
  2
);

interface HubModalProps {
  isOpen: boolean;
  onClose: () => void;
  sessions: (Session | SavedSession)[];
  activeSessionId?: string;
  aiConfig?: AiConfig;
  initialSection?: HubSection;
  onUseSkill?: (slashCommand: string) => void;
  onScheduleSkill?: (skill: HubSkillItem) => void;
  onScheduleRecipe?: (recipe: HubDeployRecipe) => void;
}

export type HubSection = 'featured' | 'skills' | 'mcp' | 'deploy' | 'kb' | 'sources';

export const HubModal: React.FC<HubModalProps> = ({
  isOpen,
  onClose,
  sessions,
  activeSessionId,
  aiConfig,
  initialSection = 'featured',
  onUseSkill,
  onScheduleSkill,
  onScheduleRecipe,
}) => {
  const { t, lang } = useI18n();
  const [section, setSection] = useState<HubSection>(initialSection);
  const [search, setSearch] = useState('');
  const [scopeFilter, setScopeFilter] = useState<string>('all');
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);

  const [sources, setSources] = useState<HubRegistrySource[]>(() => getHubSources());
  const [skillOverrides, setSkillOverrides] = useState<Record<string, HubSkillItem>>(() =>
    getHubCustomSkills()
  );
  const [mcpOverrides, setMcpOverrides] = useState<Record<string, HubMcpItem>>(() =>
    getHubCustomMcps()
  );
  const [recipeOverrides, setRecipeOverrides] = useState<Record<string, HubDeployRecipe>>(() =>
    getHubCustomRecipes()
  );
  const [kbOverrides, setKbOverrides] = useState<Record<string, HubKbPack>>(() =>
    getHubCustomKbs()
  );
  const [inspectSkill, setInspectSkill] = useState<HubSkillItem | null>(null);
  const [inspectSkillMode, setInspectSkillMode] = useState<'preview' | 'edit'>('preview');
  const [editingMcp, setEditingMcp] = useState<HubMcpItem | null>(null);
  const [editingMcpArgsText, setEditingMcpArgsText] = useState('');
  const [editingMcpHeadersText, setEditingMcpHeadersText] = useState('');
  const [editingMcpEnvText, setEditingMcpEnvText] = useState('');
  const [inspectRecipe, setInspectRecipe] = useState<HubDeployRecipe | null>(null);
  const [inspectRecipeMode, setInspectRecipeMode] = useState<'preview' | 'edit'>('preview');
  const [inspectKb, setInspectKb] = useState<HubKbPack | null>(null);
  const [inspectKbMode, setInspectKbMode] = useState<'preview' | 'edit'>('preview');
  const [mcpTestingId, setMcpTestingId] = useState<string | null>(null);
  const [mcpTestResults, setMcpTestResults] = useState<
    Record<string, { ok: boolean; tools?: McpToolInfo[]; error?: string; durationMs?: number }>
  >({});
  const [installedIds, setInstalledIds] = useState<Set<string>>(
    () => new Set(getHubInstalledRecords().map((r) => `${r.kind}:${r.id}`))
  );
  const [runtimes, setRuntimes] = useState<LocalRuntimeInfo[]>([]);

  // Remote merged items from custom/official registry URLs
  const [remoteSkills, setRemoteSkills] = useState<HubSkillItem[]>([]);
  const [remoteMcps, setRemoteMcps] = useState<HubMcpItem[]>([]);
  const [remoteRecipes, setRemoteRecipes] = useState<HubDeployRecipe[]>([]);
  const [remoteKbs, setRemoteKbs] = useState<HubKbPack[]>([]);
  const [syncingSources, setSyncingSources] = useState(false);

  // Add custom private source form
  const [newSourceName, setNewSourceName] = useState('');
  const [newSourceUrl, setNewSourceUrl] = useState('');
  const [showTemplatePreview, setShowTemplatePreview] = useState(false);
  const [copiedTemplate, setCopiedTemplate] = useState(false);

  // MCP install permission & env dialog
  const [configuringMcp, setConfiguringMcp] = useState<HubMcpItem | null>(null);
  const [mcpEnvValues, setMcpEnvValues] = useState<Record<string, string>>({});

  // One-click deploy runner
  const [activeRecipe, setActiveRecipe] = useState<HubDeployRecipe | null>(null);

  const computeRealInstalledSet = async (
    skillsCatalog: HubSkillItem[],
    mcpsCatalog: HubMcpItem[],
    kbsCatalog: HubKbPack[]
  ): Promise<Set<string>> => {
    const set = new Set<string>(getHubInstalledRecords().map((r) => `${r.kind}:${r.id}`));
    const savedSkills = getSavedAiSkills();
    const skillIds = new Set(savedSkills.map((s) => s.id));
    const skillSlashes = new Set(savedSkills.map((s) => s.slashCommand.trim().toLowerCase()));
    for (const sk of skillsCatalog) {
      if (skillIds.has(sk.id) || skillSlashes.has(sk.slashCommand.trim().toLowerCase())) {
        set.add(`skill:${sk.id}`);
      } else {
        set.delete(`skill:${sk.id}`);
      }
    }
    const savedMcps = getSavedMcpServers();
    const mcpIds = new Set(savedMcps.map((m) => m.id));
    for (const m of mcpsCatalog) {
      if (mcpIds.has(m.id)) {
        set.add(`mcp:${m.id}`);
      } else {
        set.delete(`mcp:${m.id}`);
      }
    }
    try {
      const kbDocs = await invoke<{ path: string; title: string }[]>('list_kb_documents', {
        sources: getKbConfig().sources || [],
      });
      const kbPaths = kbDocs.map((d) => d.path.replace(/\\/g, '/').toLowerCase());
      for (const pack of kbsCatalog) {
        if (kbPaths.some((p) => p.endsWith(`/${pack.filename.toLowerCase()}`))) {
          set.add(`kb:${pack.id}`);
        } else {
          set.delete(`kb:${pack.id}`);
        }
      }
    } catch (nonFatalErr) {
      reportNonFatalError('HubModal', nonFatalErr);
    }
    return set;
  };

  useEffect(() => {
    if (isOpen) {
      setSection(initialSection);
      setBanner(null);
      void computeRealInstalledSet(
        [...BUILTIN_HUB_SKILLS, ...remoteSkills, ...Object.values(skillOverrides)],
        [...BUILTIN_HUB_MCPS, ...remoteMcps, ...Object.values(mcpOverrides)],
        [...BUILTIN_HUB_KB_PACKS, ...remoteKbs, ...Object.values(kbOverrides)]
      ).then(setInstalledIds);
      invoke<LocalRuntimeInfo[]>('hub_check_local_runtimes')
        .then(setRuntimes)
        .catch(ignoreNonFatal('HubModal'));
    }
  }, [isOpen, initialSection, remoteSkills, remoteMcps, remoteKbs, skillOverrides, mcpOverrides, kbOverrides]);

  const refreshCustomSources = async (sourceList = sources) => {
    const external = sourceList.filter((s) => s.enabled && !s.url.startsWith('builtin://'));
    if (external.length === 0) {
      setRemoteSkills([]);
      setRemoteMcps([]);
      setRemoteRecipes([]);
      setRemoteKbs([]);
      return;
    }
    setSyncingSources(true);
    try {
      const results = await invoke<
        {
          sourceId: string;
          ok: boolean;
          error?: string;
          rawJson?: {
            skills?: HubSkillItem[];
            mcps?: HubMcpItem[];
            recipes?: HubDeployRecipe[];
            kbPacks?: HubKbPack[];
          };
        }[]
      >('hub_fetch_registry_sources', { sources: external });
      const skills: HubSkillItem[] = [];
      const mcps: HubMcpItem[] = [];
      const recipes: HubDeployRecipe[] = [];
      const kbs: HubKbPack[] = [];
      for (const r of results) {
        if (!r.ok || !r.rawJson) continue;
        if (Array.isArray(r.rawJson.skills)) skills.push(...r.rawJson.skills);
        if (Array.isArray(r.rawJson.mcps)) mcps.push(...r.rawJson.mcps);
        if (Array.isArray(r.rawJson.recipes)) recipes.push(...r.rawJson.recipes);
        if (Array.isArray(r.rawJson.kbPacks)) kbs.push(...r.rawJson.kbPacks);
      }
      setRemoteSkills(skills);
      setRemoteMcps(mcps);
      setRemoteRecipes(recipes);
      setRemoteKbs(kbs);
      setBanner({ type: 'ok', msg: t('hub_sources_synced') });
    } catch (err: unknown) {
      setBanner({ type: 'err', msg: String(err) });
    } finally {
      setSyncingSources(false);
    }
  };

  const allSkills = useMemo(() => {
    const merged: HubSkillItem[] = [];
    const seen = new Set<string>();
    for (const sk of [...BUILTIN_HUB_SKILLS, ...remoteSkills]) {
      const ov = skillOverrides[sk.id];
      merged.push(ov ? { ...sk, ...ov } : sk);
      seen.add(sk.id);
    }
    for (const [id, custom] of Object.entries(skillOverrides)) {
      if (!seen.has(id)) {
        merged.unshift(custom);
      }
    }
    return merged;
  }, [remoteSkills, skillOverrides]);
  const allMcps = useMemo(() => {
    const merged: HubMcpItem[] = [];
    const seen = new Set<string>();
    for (const m of [...BUILTIN_HUB_MCPS, ...remoteMcps]) {
      const ov = mcpOverrides[m.id];
      merged.push(ov ? { ...m, ...ov } : m);
      seen.add(m.id);
    }
    for (const [id, custom] of Object.entries(mcpOverrides)) {
      if (!seen.has(id)) {
        merged.unshift(custom);
      }
    }
    return merged;
  }, [remoteMcps, mcpOverrides]);
  const allRecipes = useMemo(() => {
    const merged: HubDeployRecipe[] = [];
    const seen = new Set<string>();
    for (const r of [...BUILTIN_DEPLOY_RECIPES, ...remoteRecipes]) {
      const ov = recipeOverrides[r.id];
      merged.push(ov ? { ...r, ...ov } : r);
      seen.add(r.id);
    }
    for (const [id, custom] of Object.entries(recipeOverrides)) {
      if (!seen.has(id)) {
        merged.unshift(custom);
      }
    }
    return merged;
  }, [remoteRecipes, recipeOverrides]);
  const allKbs = useMemo(() => {
    const merged: HubKbPack[] = [];
    const seen = new Set<string>();
    for (const kb of [...BUILTIN_HUB_KB_PACKS, ...remoteKbs]) {
      const ov = kbOverrides[kb.id];
      merged.push(ov ? { ...kb, ...ov } : kb);
      seen.add(kb.id);
    }
    for (const [id, custom] of Object.entries(kbOverrides)) {
      if (!seen.has(id)) {
        merged.unshift(custom);
      }
    }
    return merged;
  }, [remoteKbs, kbOverrides]);

  if (!isOpen) return null;

  const q = search.trim().toLowerCase();
  const matchQuery = (fields: (string | undefined)[]) =>
    !q || fields.some((f) => (f || '').toLowerCase().includes(q));

  const filteredSkills = allSkills.filter(
    (s) =>
      (scopeFilter === 'all' || s.scope === scopeFilter) &&
      matchQuery([s.name, s.nameZh, s.slashCommand, s.description, s.descriptionZh, ...s.tags])
  );
  const filteredMcps = allMcps.filter((m) =>
    matchQuery([m.name, m.nameZh, m.description, m.descriptionZh, m.category, ...m.tags])
  );
  const filteredRecipes = allRecipes.filter((r) =>
    matchQuery([r.name, r.nameZh, r.description, r.descriptionZh, r.category, ...r.tags])
  );
  const filteredKbs = allKbs.filter((k) =>
    matchQuery([k.name, k.nameZh, k.description, k.descriptionZh, k.category, ...k.tags])
  );

  const refreshInstalled = () => {
    void computeRealInstalledSet(allSkills, allMcps, allKbs).then(setInstalledIds);
  };

  const handleSaveSkillEdit = (item: HubSkillItem) => {
    const normalizedSlash = item.slashCommand.trim().startsWith('/')
      ? item.slashCommand.trim()
      : `/${item.slashCommand.trim() || 'custom-skill'}`;
    const cleaned: HubSkillItem = {
      ...item,
      name: item.name.trim() || 'Custom Skill',
      nameZh: item.nameZh.trim() || item.name.trim() || '自定义技能',
      slashCommand: normalizedSlash,
      description: item.description.trim(),
      descriptionZh: item.descriptionZh.trim() || item.description.trim(),
      instructions: item.instructions,
    };
    const nextOverrides = { ...skillOverrides, [cleaned.id]: cleaned };
    setSkillOverrides(nextOverrides);
    saveHubCustomSkills(nextOverrides);

    // Sync into installed AI skills if installed or newly created custom skill
    const saved = getSavedAiSkills();
    const isCustom = !BUILTIN_HUB_SKILLS.some((b) => b.id === cleaned.id);
    const idx = saved.findIndex((s) => s.id === cleaned.id);
    const mapped = {
      id: cleaned.id,
      name: cleaned.name,
      nameZh: cleaned.nameZh,
      slashCommand: cleaned.slashCommand,
      description: cleaned.description,
      descriptionZh: cleaned.descriptionZh,
      instructions: cleaned.instructions,
      scope: cleaned.scope,
      enabled: true,
      builtIn: false,
      defaultCommands: cleaned.defaultCommands,
      recommendedCron: cleaned.recommendedCron,
      executionModeHint: cleaned.executionModeHint,
    };
    if (idx >= 0) {
      const nextSaved = [...saved];
      nextSaved[idx] = { ...nextSaved[idx], ...mapped };
      saveAiSkills(nextSaved);
    } else if (isCustom) {
      saveAiSkills([mapped, ...saved]);
      markHubItemInstalled(cleaned.id, 'skill', cleaned.version || '1.0.0');
      setInstalledIds((prev) => new Set([...prev, `skill:${cleaned.id}`]));
    }
    setInspectSkill(cleaned);
    setInspectSkillMode('preview');
    setBanner({ type: 'ok', msg: `${t('hub_skill_saved')}: ${cleaned.slashCommand}` });
  };

  const handleResetBuiltinSkill = (id: string) => {
    const builtin = BUILTIN_HUB_SKILLS.find((b) => b.id === id);
    if (!builtin) return;
    const nextOverrides = { ...skillOverrides };
    delete nextOverrides[id];
    setSkillOverrides(nextOverrides);
    saveHubCustomSkills(nextOverrides);
    const saved = getSavedAiSkills();
    const idx = saved.findIndex((s) => s.id === id);
    if (idx >= 0) {
      const nextSaved = [...saved];
      nextSaved[idx] = {
        ...nextSaved[idx],
        name: builtin.name,
        nameZh: builtin.nameZh,
        slashCommand: builtin.slashCommand,
        description: builtin.description,
        descriptionZh: builtin.descriptionZh,
        instructions: builtin.instructions,
        defaultCommands: builtin.defaultCommands,
        recommendedCron: builtin.recommendedCron,
        executionModeHint: builtin.executionModeHint,
      };
      saveAiSkills(nextSaved);
    }
    setInspectSkill(builtin);
    setInspectSkillMode('preview');
    setBanner({ type: 'ok', msg: t('hub_skill_reset_ok') });
  };

  const handleDeleteCustomSkill = (id: string) => {
    const nextOverrides = { ...skillOverrides };
    delete nextOverrides[id];
    setSkillOverrides(nextOverrides);
    saveHubCustomSkills(nextOverrides);
    saveAiSkills(getSavedAiSkills().filter((s) => s.id !== id));
    unmarkHubItemInstalled(id, 'skill');
    setInstalledIds((prev) => {
      const next = new Set(prev);
      next.delete(`skill:${id}`);
      return next;
    });
    setInspectSkill(null);
  };

  const handleCreateCustomSkill = () => {
    const now = Date.now();
    const draft: HubSkillItem = {
      id: `hub-skill-custom-${now}`,
      name: 'Custom Ops Skill',
      nameZh: '自定义运维技能',
      slashCommand: '/custom-ops',
      description: 'Custom AI inspection or maintenance SOP',
      descriptionZh: '自定义 AI 巡检或运维 SOP 技能',
      category: 'Custom',
      scope: 'linux',
      trust: 'private',
      author: 'Local User',
      version: '1.0.0',
      tags: ['custom'],
      instructions:
        '### 巡检目标\n1. 检查系统负载、磁盘空间与关键服务状态。\n2. 总结异常项并给出可执行的修复建议。',
      defaultCommands: '',
      recommendedCron: '0 9 * * *',
      executionModeHint: 'ai_prompt',
    };
    setInspectSkill(draft);
    setInspectSkillMode('edit');
  };

  const handleInstallSkill = (item: HubSkillItem) => {
    const existing = getSavedAiSkills();
    const alreadyExists = existing.some(
      (s) =>
        s.id === item.id ||
        s.slashCommand.trim().toLowerCase() === item.slashCommand.trim().toLowerCase()
    );
    if (!alreadyExists) {
      saveAiSkills([
        ...existing,
        {
          id: item.id,
          name: item.name,
          nameZh: item.nameZh,
          slashCommand: item.slashCommand,
          description: item.description,
          descriptionZh: item.descriptionZh,
          instructions: item.instructions,
          scope: item.scope,
          enabled: true,
          builtIn: false,
          defaultCommands: item.defaultCommands,
          recommendedCron: item.recommendedCron,
          executionModeHint: item.executionModeHint,
        },
      ]);
    }
    markHubItemInstalled(item.id, 'skill', item.version);
    setInstalledIds((prev) => new Set([...prev, `skill:${item.id}`]));
    setBanner({
      type: 'ok',
      msg: `${t('hub_installed_ok')}: ${item.slashCommand} · ${t('hub_skill_ai_ready_tip')}`,
    });
  };

  const handleUninstallSkill = (item: HubSkillItem) => {
    const remaining = getSavedAiSkills().filter(
      (s) =>
        s.id !== item.id &&
        s.slashCommand.trim().toLowerCase() !== item.slashCommand.trim().toLowerCase()
    );
    saveAiSkills(remaining);
    unmarkHubItemInstalled(item.id, 'skill');
    setInstalledIds((prev) => {
      const next = new Set(prev);
      next.delete(`skill:${item.id}`);
      return next;
    });
  };

  const handleUninstallMcp = (item: HubMcpItem) => {
    const remaining = getSavedMcpServers().filter((m) => m.id !== item.id);
    saveMcpServers(remaining);
    unmarkHubItemInstalled(item.id, 'mcp');
    setInstalledIds((prev) => {
      const next = new Set(prev);
      next.delete(`mcp:${item.id}`);
      return next;
    });
  };

  const parseKeyValueLines = (raw: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      const colonIdx = trimmed.indexOf(':');
      const sepIdx = eqIdx >= 0 ? eqIdx : colonIdx;
      if (sepIdx <= 0) continue;
      const k = trimmed.slice(0, sepIdx).trim();
      const v = trimmed.slice(sepIdx + 1).trim();
      if (k) out[k] = v;
    }
    return out;
  };

  const buildMcpServerConfigFromItem = (
    item: HubMcpItem,
    values: Record<string, string>
  ): McpServerConfig => {
    const resolveTemplate = (tpl: string) => {
      let out = tpl;
      for (const f of item.envFields) {
        out = out.split(`{{${f.key}}}`).join((values[f.key] || '').trim());
      }
      return out.trim();
    };

    const resolvedArgs = item.args
      .map((arg) => resolveTemplate(arg))
      .filter((arg) => arg.length > 0);
    const resolvedUrl = item.url ? resolveTemplate(item.url) : '';
    const resolvedHeaders: Record<string, string> = {};
    for (const [hk, hv] of Object.entries(item.headers || {})) {
      const val = resolveTemplate(hv);
      // Skip unresolved or empty optional header values (e.g., blank Authorization or bare "Bearer")
      if (val && val !== 'Bearer' && !val.includes('{{')) {
        resolvedHeaders[hk] = val;
      }
    }
    const env: Record<string, string> = {};
    for (const f of item.envFields) {
      const val = (values[f.key] || '').trim();
      const usedInTemplate =
        item.args.some((a) => a.includes(`{{${f.key}}}`)) ||
        (item.url || '').includes(`{{${f.key}}}`) ||
        Object.values(item.headers || {}).some((hv) => hv.includes(`{{${f.key}}}`));
      if (val && !usedInTemplate) {
        env[f.key] = val;
      }
    }
    return {
      id: item.id,
      name: lang === 'zh-CN' ? item.nameZh : item.name,
      transport: item.transport,
      command: item.transport === 'stdio' ? item.command || '' : '',
      args: item.transport === 'stdio' ? resolvedArgs : [],
      env: item.transport === 'stdio' ? env : {},
      url: item.transport === 'http' ? resolvedUrl : '',
      headers: item.transport === 'http' ? resolvedHeaders : {},
      enabled: true,
    };
  };

  const handleTestMcpServerConfig = async (resultKey: string, srv: McpServerConfig) => {
    setMcpTestingId(resultKey);
    const started = Date.now();
    try {
      const tools = await invoke<McpToolInfo[]>('test_mcp_server', { server: srv });
      setMcpTestResults((prev) => ({
        ...prev,
        [resultKey]: { ok: true, tools, durationMs: Date.now() - started },
      }));
    } catch (err: unknown) {
      setMcpTestResults((prev) => ({
        ...prev,
        [resultKey]: {
          ok: false,
          error: String(err),
          durationMs: Date.now() - started,
        },
      }));
    } finally {
      setMcpTestingId(null);
    }
  };

  const handleOpenConfigureMcp = (item: HubMcpItem) => {
    const saved = getSavedMcpServers().find((s) => s.id === item.id);
    const prefill: Record<string, string> = {};
    if (saved) {
      for (const f of item.envFields) {
        if (saved.env && saved.env[f.key]) {
          prefill[f.key] = saved.env[f.key];
        } else if (item.url && item.url.includes(`{{${f.key}}}`) && saved.url) {
          prefill[f.key] = saved.url;
        } else if (item.headers) {
          for (const [hk, hv] of Object.entries(item.headers)) {
            if (hv.includes(`{{${f.key}}}`) && saved.headers?.[hk]) {
              const rawHeader = saved.headers[hk];
              prefill[f.key] = hv.startsWith('Bearer ')
                ? rawHeader.replace(/^Bearer\s+/i, '')
                : rawHeader;
            }
          }
        }
      }
    }
    setConfiguringMcp(item);
    setMcpEnvValues(prefill);
  };

  const handleConfirmInstallMcp = (e: React.FormEvent) => {
    e.preventDefault();
    if (!configuringMcp) return;
    const item = configuringMcp;
    const srv = buildMcpServerConfigFromItem(item, mcpEnvValues);

    const existing = getSavedMcpServers().filter((m) => m.id !== item.id);
    saveMcpServers([...existing, srv]);
    markHubItemInstalled(item.id, 'mcp', item.version);
    refreshInstalled();
    setConfiguringMcp(null);
    setMcpEnvValues({});
    setBanner({
      type: 'ok',
      msg: `${t('hub_installed_ok')}: ${lang === 'zh-CN' ? item.nameZh : item.name}`,
    });
  };

  const handleCreateCustomMcp = () => {
    const now = Date.now();
    const draft: HubMcpItem = {
      id: `hub-mcp-custom-${now}`,
      name: 'Custom HTTP MCP',
      nameZh: '自定义 MCP 服务',
      description: 'Connect a custom Streamable HTTP or local stdio MCP server.',
      descriptionZh: '自定义接入远程 Streamable HTTP 或本机 stdio MCP 服务。',
      category: 'Custom',
      trust: 'private',
      author: 'Local User',
      version: '1.0.0',
      runtime: 'http',
      transport: 'http',
      command: '',
      args: [],
      url: 'http://127.0.0.1:17380/mcp',
      headers: {},
      envFields: [],
      permissions: ['Custom user-configured MCP server'],
      tags: ['custom', 'mcp'],
    };
    setEditingMcp(draft);
    setEditingMcpArgsText('');
    setEditingMcpHeadersText('');
    setEditingMcpEnvText('');
  };

  const handleOpenMcpEditor = (item: HubMcpItem) => {
    const saved = getSavedMcpServers().find((s) => s.id === item.id);
    setEditingMcp({
      ...item,
      url: saved?.url || item.url || '',
      command: saved?.command || item.command || '',
      args: saved?.args?.length ? saved.args : item.args,
      headers: saved?.headers && Object.keys(saved.headers).length > 0 ? saved.headers : item.headers,
    });
    const effectiveArgs = saved?.args?.length ? saved.args : item.args;
    setEditingMcpArgsText(effectiveArgs.join('\n'));
    const effectiveHeaders =
      saved?.headers && Object.keys(saved.headers).length > 0 ? saved.headers : item.headers || {};
    setEditingMcpHeadersText(
      Object.entries(effectiveHeaders)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')
    );
    const effectiveEnv = saved?.env || {};
    setEditingMcpEnvText(
      Object.entries(effectiveEnv)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')
    );
  };

  const buildEditingMcpCandidate = (): { item: HubMcpItem; server: McpServerConfig } | null => {
    if (!editingMcp) return null;
    const isHttp = editingMcp.transport === 'http';
    const parsedArgs = editingMcpArgsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const parsedHeaders = parseKeyValueLines(editingMcpHeadersText);
    const parsedEnv = parseKeyValueLines(editingMcpEnvText);
    const runtime: HubMcpItem['runtime'] = isHttp
      ? 'http'
      : editingMcp.command?.trim() === 'uvx'
      ? 'uvx'
      : editingMcp.command?.trim() === 'npx'
      ? 'npx'
      : editingMcp.command?.trim() === 'docker'
      ? 'docker'
      : editingMcp.runtime === 'http'
      ? 'binary'
      : editingMcp.runtime;
    const cleaned: HubMcpItem = {
      ...editingMcp,
      name: editingMcp.name.trim() || 'Custom MCP',
      nameZh: editingMcp.nameZh.trim() || editingMcp.name.trim() || '自定义 MCP',
      description: editingMcp.description.trim(),
      descriptionZh: editingMcp.descriptionZh.trim() || editingMcp.description.trim(),
      runtime,
      command: isHttp ? '' : (editingMcp.command || '').trim(),
      args: isHttp ? [] : parsedArgs,
      url: isHttp ? (editingMcp.url || '').trim() : '',
      headers: isHttp ? parsedHeaders : {},
    };
    const server: McpServerConfig = {
      id: cleaned.id,
      name: lang === 'zh-CN' ? cleaned.nameZh : cleaned.name,
      transport: cleaned.transport,
      command: cleaned.command || '',
      args: cleaned.args,
      env: isHttp ? {} : parsedEnv,
      url: cleaned.url || '',
      headers: isHttp ? parsedHeaders : {},
      enabled: true,
    };
    return { item: cleaned, server };
  };

  const handleSaveMcpEdit = (e: React.FormEvent) => {
    e.preventDefault();
    const built = buildEditingMcpCandidate();
    if (!built) return;
    const { item: cleaned, server } = built;
    const nextOverrides = { ...mcpOverrides, [cleaned.id]: cleaned };
    setMcpOverrides(nextOverrides);
    saveHubCustomMcps(nextOverrides);

    // Sync directly to saved MCP servers so AI Copilot immediately has it
    const existing = getSavedMcpServers().filter((m) => m.id !== cleaned.id);
    saveMcpServers([...existing, server]);
    markHubItemInstalled(cleaned.id, 'mcp', cleaned.version || '1.0.0');
    setInstalledIds((prev) => new Set([...prev, `mcp:${cleaned.id}`]));
    setEditingMcp(null);
    setBanner({
      type: 'ok',
      msg: `${t('hub_mcp_saved')}: ${lang === 'zh-CN' ? cleaned.nameZh : cleaned.name}`,
    });
  };

  const handleResetBuiltinMcp = (id: string) => {
    const builtin = BUILTIN_HUB_MCPS.find((b) => b.id === id);
    if (!builtin) return;
    const nextOverrides = { ...mcpOverrides };
    delete nextOverrides[id];
    setMcpOverrides(nextOverrides);
    saveHubCustomMcps(nextOverrides);
    setEditingMcp(null);
    setBanner({ type: 'ok', msg: t('hub_reset_builtin_ok') });
  };

  const handleDeleteCustomMcp = (id: string) => {
    const nextOverrides = { ...mcpOverrides };
    delete nextOverrides[id];
    setMcpOverrides(nextOverrides);
    saveHubCustomMcps(nextOverrides);
    saveMcpServers(getSavedMcpServers().filter((m) => m.id !== id));
    unmarkHubItemInstalled(id, 'mcp');
    setInstalledIds((prev) => {
      const next = new Set(prev);
      next.delete(`mcp:${id}`);
      return next;
    });
    setEditingMcp(null);
  };

  const handleCreateCustomRecipe = () => {
    const now = Date.now();
    const draft: HubDeployRecipe = {
      id: `recipe-custom-${now}`,
      name: 'Custom Deploy Recipe',
      nameZh: '自定义部署配方',
      description: 'Reusable shell deployment steps with verification.',
      descriptionZh: '自定义可复用一键部署步骤与校验命令。',
      category: 'diagnostics',
      trust: 'private',
      author: 'Local User',
      version: '1.0.0',
      platforms: ['linux'],
      params: [],
      steps: [
        {
          id: 'step-1',
          title: 'Run deployment step',
          titleZh: '执行部署步骤',
          risk: 'warning',
          commandTemplate: 'echo "Deploying..."',
        },
      ],
      verifyCommand: 'echo "Verify OK"',
      tags: ['custom'],
    };
    setInspectRecipe(draft);
    setInspectRecipeMode('edit');
  };

  const handleSaveRecipeEdit = (recipe: HubDeployRecipe) => {
    const cleaned: HubDeployRecipe = {
      ...recipe,
      name: recipe.name.trim() || 'Custom Recipe',
      nameZh: recipe.nameZh.trim() || recipe.name.trim() || '自定义部署配方',
      description: recipe.description.trim(),
      descriptionZh: recipe.descriptionZh.trim() || recipe.description.trim(),
      steps: recipe.steps.filter((s) => s.commandTemplate.trim().length > 0),
    };
    if (cleaned.steps.length === 0) {
      cleaned.steps = [
        {
          id: 'step-1',
          title: 'Run step',
          titleZh: '执行步骤',
          risk: 'warning',
          commandTemplate: 'echo "OK"',
        },
      ];
    }
    const nextOverrides = { ...recipeOverrides, [cleaned.id]: cleaned };
    setRecipeOverrides(nextOverrides);
    saveHubCustomRecipes(nextOverrides);
    setInspectRecipe(cleaned);
    setInspectRecipeMode('preview');
    setBanner({
      type: 'ok',
      msg: `${t('hub_recipe_saved')}: ${lang === 'zh-CN' ? cleaned.nameZh : cleaned.name}`,
    });
  };

  const handleResetBuiltinRecipe = (id: string) => {
    const builtin = BUILTIN_DEPLOY_RECIPES.find((b) => b.id === id);
    if (!builtin) return;
    const nextOverrides = { ...recipeOverrides };
    delete nextOverrides[id];
    setRecipeOverrides(nextOverrides);
    saveHubCustomRecipes(nextOverrides);
    setInspectRecipe(builtin);
    setInspectRecipeMode('preview');
    setBanner({ type: 'ok', msg: t('hub_reset_builtin_ok') });
  };

  const handleDeleteCustomRecipe = (id: string) => {
    const nextOverrides = { ...recipeOverrides };
    delete nextOverrides[id];
    setRecipeOverrides(nextOverrides);
    saveHubCustomRecipes(nextOverrides);
    setInspectRecipe(null);
  };

  const handleInstallKbPack = async (pack: HubKbPack) => {
    try {
      await invoke('save_managed_kb_note', {
        filename: pack.filename,
        content: pack.content,
      });
      const curKb = getKbConfig();
      if (!curKb.enabled) {
        saveKbConfig({ ...curKb, enabled: true });
      }
      markHubItemInstalled(pack.id, 'kb', pack.version);
      setInstalledIds((prev) => new Set([...prev, `kb:${pack.id}`]));
      setBanner({
        type: 'ok',
        msg: `${t('hub_kb_installed_ok')}: ${pack.filename}`,
      });
    } catch (err: unknown) {
      setBanner({ type: 'err', msg: String(err) });
    }
  };

  const handleCreateCustomKb = () => {
    const now = Date.now();
    const draft: HubKbPack = {
      id: `hub-kb-custom-${now}`,
      name: 'Custom Ops Runbook',
      nameZh: '自定义运维知识手册',
      description: 'Reusable troubleshooting runbook indexed for AI Copilot.',
      descriptionZh: '自定义可检索故障排查 SOP，自动写入 AI 知识库。',
      category: 'Custom',
      trust: 'private',
      author: 'Local User',
      version: '1.0.0',
      filename: `custom_runbook_${String(now).slice(-5)}.md`,
      tags: ['custom', 'runbook'],
      content: '# Custom Ops Runbook\n\n## 1. Quick Checks\n- `uptime`\n- `df -h`\n- `ss -tulnp`\n',
    };
    setInspectKb(draft);
    setInspectKbMode('edit');
  };

  const handleSaveKbEdit = async (pack: HubKbPack) => {
    const rawFile = (pack.filename || 'custom_runbook.md').trim().replace(/[/\\]+/g, '_');
    const filename = rawFile.endsWith('.md') ? rawFile : `${rawFile}.md`;
    const cleaned: HubKbPack = {
      ...pack,
      name: pack.name.trim() || 'Custom Runbook',
      nameZh: pack.nameZh.trim() || pack.name.trim() || '自定义知识手册',
      description: pack.description.trim(),
      descriptionZh: pack.descriptionZh.trim() || pack.description.trim(),
      filename,
      content: pack.content,
    };
    const nextOverrides = { ...kbOverrides, [cleaned.id]: cleaned };
    setKbOverrides(nextOverrides);
    saveHubCustomKbs(nextOverrides);
    await handleInstallKbPack(cleaned);
    setInspectKb(cleaned);
    setInspectKbMode('preview');
  };

  const handleResetBuiltinKb = async (id: string) => {
    const builtin = BUILTIN_HUB_KB_PACKS.find((b) => b.id === id);
    if (!builtin) return;
    const nextOverrides = { ...kbOverrides };
    delete nextOverrides[id];
    setKbOverrides(nextOverrides);
    saveHubCustomKbs(nextOverrides);
    if (installedIds.has(`kb:${id}`)) {
      await handleInstallKbPack(builtin);
    }
    setInspectKb(builtin);
    setInspectKbMode('preview');
    setBanner({ type: 'ok', msg: t('hub_reset_builtin_ok') });
  };

  const handleDeleteCustomKb = (id: string) => {
    const nextOverrides = { ...kbOverrides };
    delete nextOverrides[id];
    setKbOverrides(nextOverrides);
    saveHubCustomKbs(nextOverrides);
    unmarkHubItemInstalled(id, 'kb');
    setInstalledIds((prev) => {
      const next = new Set(prev);
      next.delete(`kb:${id}`);
      return next;
    });
    setInspectKb(null);
  };

  const handleAddSource = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSourceName.trim() || !newSourceUrl.trim()) return;
    const next: HubRegistrySource[] = [
      ...sources,
      {
        id: `src-${Date.now()}`,
        name: newSourceName.trim(),
        url: newSourceUrl.trim(),
        trust: 'private',
        enabled: true,
      },
    ];
    saveHubSources(next);
    setSources(next);
    setNewSourceName('');
    setNewSourceUrl('');
    void refreshCustomSources(next);
  };

  const renderTrustBadge = (trust: 'official' | 'community' | 'private') => {
    if (trust === 'official') {
      return (
        <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[10px] flex items-center gap-0.5">
          <ShieldCheck className="w-2.5 h-2.5" />
          Official
        </span>
      );
    }
    if (trust === 'private') {
      return (
        <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[10px]">
          Private
        </span>
      );
    }
    return (
      <span className="px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-500/30 text-sky-300 text-[10px]">
        Community
      </span>
    );
  };

  const runtimeMap = new Map(runtimes.map((r) => [r.name, r]));

  const navItems: { id: HubSection; label: string; icon: React.ReactNode; count?: number }[] = [
    { id: 'featured', label: t('hub_nav_featured'), icon: <Store className="w-4 h-4" /> },
    { id: 'skills', label: t('hub_nav_skills'), icon: <Sparkles className="w-4 h-4 text-cyan-400" />, count: allSkills.length },
    { id: 'mcp', label: t('hub_nav_mcp'), icon: <Wrench className="w-4 h-4 text-indigo-400" />, count: allMcps.length },
    { id: 'deploy', label: t('hub_nav_deploy'), icon: <Rocket className="w-4 h-4 text-emerald-400" />, count: allRecipes.length },
    { id: 'kb', label: t('hub_nav_kb'), icon: <BookOpen className="w-4 h-4 text-amber-400" />, count: allKbs.length },
    { id: 'sources', label: t('hub_nav_sources'), icon: <Globe className="w-4 h-4 text-slate-400" />, count: sources.length },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-md p-3 md:p-6">
      <div className="w-full max-w-5xl max-h-[88vh] flex flex-col md:flex-row rounded-2xl border border-slate-800/90 bg-[#0c1220] text-slate-100 shadow-2xl overflow-hidden">
        {/* Left Navigation */}
        <div className="w-full md:w-56 flex-shrink-0 border-b md:border-b-0 md:border-r border-slate-800/80 bg-slate-950/60 p-3 md:p-4 flex md:flex-col gap-1.5 overflow-x-auto">
          <div className="hidden md:flex items-center gap-2.5 px-2 py-2 mb-2">
            <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-indigo-500 to-sky-500 flex items-center justify-center shadow-lg shadow-indigo-500/20">
              <Store className="w-4 h-4 text-white" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-white truncate">{t('hub_title')}</h2>
              <p className="text-[11px] text-slate-400 truncate">{t('hub_subtitle')}</p>
            </div>
          </div>

          {navItems.map((nav) => (
            <button
              key={nav.id}
              type="button"
              onClick={() => {
                setSection(nav.id);
                setBanner(null);
              }}
              className={`flex items-center justify-between gap-2 px-3 py-2 rounded-xl text-xs font-medium whitespace-nowrap transition-all cursor-pointer ${
                section === nav.id
                  ? 'bg-indigo-600/20 text-indigo-300 border border-indigo-500/40'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
              }`}
            >
              <span className="flex items-center gap-2">
                {nav.icon}
                <span>{nav.label}</span>
              </span>
              {nav.count !== undefined && (
                <span className="px-1.5 py-0.5 rounded-md bg-slate-800/80 text-[10px] text-slate-300">
                  {nav.count}
                </span>
              )}
            </button>
          ))}
        </div>

        {/* Right Detail Panel */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0">
          <div className="px-5 py-3.5 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 flex-1 min-w-[200px]">
              <div className="relative flex-1 max-w-md">
                <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t('hub_search_placeholder')}
                  className="w-full pl-8 pr-3 py-1.5 rounded-xl bg-slate-900/70 border border-slate-800 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                />
              </div>
              {section === 'skills' && (
                <select
                  value={scopeFilter}
                  onChange={(e) => setScopeFilter(e.target.value)}
                  className="px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-slate-200"
                >
                  <option value="all">{t('hub_scope_all')}</option>
                  <option value="linux">Linux</option>
                  <option value="network">Network / Switch</option>
                  <option value="windows">Windows</option>
                </select>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {banner && (
            <div
              className={`mx-5 mt-3 px-3 py-2 rounded-xl text-xs border ${
                banner.type === 'ok'
                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                  : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
              }`}
            >
              {banner.msg}
            </div>
          )}

          <div className="flex-1 overflow-y-auto p-5 space-y-5">
            {/* FEATURED OVERVIEW */}
            {section === 'featured' && (
              <>
                <div className="p-4 rounded-2xl bg-gradient-to-r from-indigo-600/15 via-sky-500/10 to-emerald-500/10 border border-indigo-500/30 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-white">{t('hub_hero_title')}</h3>
                    <p className="text-xs text-slate-300 mt-1">{t('hub_hero_desc')}</p>
                  </div>
                  <div className="flex items-center gap-2 text-[11px] font-mono">
                    {runtimes.map((rt) => (
                      <span
                        key={rt.name}
                        className={`px-2 py-0.5 rounded-lg border flex items-center gap-1 ${
                          rt.available
                            ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                            : 'bg-slate-900 border-slate-800 text-slate-500'
                        }`}
                      >
                        <Cpu className="w-3 h-3" />
                        {rt.name}
                      </span>
                    ))}
                  </div>
                </div>

                {/* Quick Deploy Highlights */}
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-semibold text-emerald-300 flex items-center gap-1.5">
                      <Rocket className="w-4 h-4" />
                      {t('hub_nav_deploy')}
                    </h4>
                    <button
                      type="button"
                      onClick={() => setSection('deploy')}
                      className="text-[11px] text-indigo-400 hover:underline cursor-pointer"
                    >
                      {t('hub_view_all')} →
                    </button>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {filteredRecipes.slice(0, 4).map((r) => (
                      <div
                        key={r.id}
                        className="p-3.5 rounded-2xl border border-slate-800 bg-slate-900/50 hover:border-emerald-500/40 flex flex-col justify-between gap-2.5"
                      >
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-white truncate">
                              {lang === 'zh-CN' ? r.nameZh : r.name}
                            </span>
                            {renderTrustBadge(r.trust)}
                          </div>
                          <p className="text-[11px] text-slate-400 mt-1 line-clamp-2">
                            {lang === 'zh-CN' ? r.descriptionZh : r.description}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => setActiveRecipe(r)}
                          className="w-full py-1.5 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/40 text-emerald-300 text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                        >
                          <Rocket className="w-3.5 h-3.5" />
                          {t('hub_deploy_btn')}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Popular Skills Highlights */}
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-semibold text-cyan-300 flex items-center gap-1.5">
                      <Sparkles className="w-4 h-4" />
                      {t('hub_nav_skills')}
                    </h4>
                    <button
                      type="button"
                      onClick={() => setSection('skills')}
                      className="text-[11px] text-indigo-400 hover:underline cursor-pointer"
                    >
                      {t('hub_view_all')} →
                    </button>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {filteredSkills.slice(0, 4).map((sk) => {
                      const isInst = installedIds.has(`skill:${sk.id}`);
                      return (
                        <div
                          key={sk.id}
                          className="p-3.5 rounded-2xl border border-slate-800 bg-slate-900/50 hover:border-indigo-500/40 flex flex-col justify-between gap-2.5"
                        >
                          <div>
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold text-white truncate">
                                {lang === 'zh-CN' ? sk.nameZh : sk.name}
                              </span>
                              <div className="flex items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setInspectSkill(sk);
                                    setInspectSkillMode('preview');
                                  }}
                                  className="inline-flex items-center gap-0.5 text-[10px] text-sky-400 hover:text-sky-300 hover:underline cursor-pointer"
                                  title={t('hub_view_edit_md')}
                                >
                                  <Eye className="w-3 h-3" />
                                  <span>MD</span>
                                </button>
                                <code className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 font-mono">
                                  {sk.slashCommand}
                                </code>
                              </div>
                            </div>
                            <p className="text-[11px] text-slate-400 mt-1 line-clamp-2">
                              {lang === 'zh-CN' ? sk.descriptionZh : sk.description}
                            </p>
                          </div>
                          {isInst ? (
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => {
                                  onUseSkill?.(sk.slashCommand);
                                  onClose();
                                }}
                                className="flex-1 py-1.5 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/40 text-emerald-300 text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                              >
                                <Check className="w-3.5 h-3.5" />
                                {t('hub_installed_badge')} · {t('hub_use_in_ai_btn')}
                              </button>
                              {onScheduleSkill && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    handleInstallSkill(sk);
                                    onScheduleSkill(sk);
                                    onClose();
                                  }}
                                  className="p-1.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/30 text-sky-300 border border-sky-500/35 cursor-pointer"
                                  title={t('hub_schedule_skill_btn')}
                                >
                                  <Clock className="w-3.5 h-3.5" />
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => handleUninstallSkill(sk)}
                                className="p-1.5 rounded-xl bg-slate-800 hover:bg-rose-500/20 text-slate-400 hover:text-rose-300 border border-slate-700 cursor-pointer"
                                title={t('delete')}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ) : (
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => handleInstallSkill(sk)}
                                className="flex-1 py-1.5 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/40 text-indigo-300 text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                              >
                                <Download className="w-3.5 h-3.5" />
                                {t('hub_install_btn')}
                              </button>
                              {onScheduleSkill && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    handleInstallSkill(sk);
                                    onScheduleSkill(sk);
                                    onClose();
                                  }}
                                  className="p-1.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/30 text-sky-300 border border-sky-500/35 cursor-pointer"
                                  title={t('hub_schedule_skill_btn')}
                                >
                                  <Clock className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </>
            )}

            {/* SKILLS MARKETPLACE */}
            {section === 'skills' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-400">
                    {t('hub_skills_editable_hint')}
                  </span>
                  <button
                    type="button"
                    onClick={handleCreateCustomSkill}
                    className="px-3 py-1.5 rounded-xl bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{t('hub_new_custom_skill')}</span>
                  </button>
                </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {filteredSkills.map((sk) => {
                  const isInst = installedIds.has(`skill:${sk.id}`);
                  const isCustomized = Boolean(skillOverrides[sk.id]);
                  return (
                    <div
                      key={sk.id}
                      className="p-4 rounded-2xl border border-slate-800 bg-slate-900/50 hover:border-indigo-500/40 flex flex-col justify-between gap-3"
                    >
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-white truncate">
                            {lang === 'zh-CN' ? sk.nameZh : sk.name}
                          </span>
                          <div className="flex items-center gap-1 shrink-0">
                            {isCustomized && (
                              <span className="px-1.5 py-0.5 rounded bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 text-[10px]">
                                {t('hub_customized_badge')}
                              </span>
                            )}
                            {renderTrustBadge(sk.trust)}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 text-[10px]">
                          <code className="px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 font-mono">
                            {sk.slashCommand}
                          </code>
                          <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                            {sk.scope}
                          </span>
                          <span className="text-slate-500">v{sk.version}</span>
                          <button
                            type="button"
                            onClick={() => {
                              setInspectSkill(sk);
                              setInspectSkillMode('preview');
                            }}
                            className="ml-auto inline-flex items-center gap-1 text-sky-400 hover:text-sky-300 hover:underline cursor-pointer"
                          >
                            <Eye className="w-3 h-3" />
                            <span>{t('hub_view_edit_md')}</span>
                          </button>
                        </div>
                        <p className="text-[11px] text-slate-400">
                          {lang === 'zh-CN' ? sk.descriptionZh : sk.description}
                        </p>
                      </div>
                      {isInst ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              onUseSkill?.(sk.slashCommand);
                              onClose();
                            }}
                            className="flex-1 py-1.5 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/40 text-emerald-300 text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <Check className="w-3.5 h-3.5" />
                            {t('hub_installed_badge')} · {t('hub_use_in_ai_btn')}
                          </button>
                          {onScheduleSkill && (
                            <button
                              type="button"
                              onClick={() => {
                                handleInstallSkill(sk);
                                onScheduleSkill(sk);
                                onClose();
                              }}
                              className="px-2.5 py-1.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/30 text-sky-300 border border-sky-500/35 text-xs font-medium flex items-center gap-1 cursor-pointer shrink-0"
                              title={t('hub_schedule_skill_btn')}
                            >
                              <Clock className="w-3.5 h-3.5" />
                              <span>{t('hub_schedule_skill_short')}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleUninstallSkill(sk)}
                            className="p-1.5 rounded-xl bg-slate-800 hover:bg-rose-500/20 text-slate-400 hover:text-rose-300 border border-slate-700 cursor-pointer"
                            title={t('delete')}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleInstallSkill(sk)}
                            className="flex-1 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                            {t('hub_install_btn')}
                          </button>
                          {onScheduleSkill && (
                            <button
                              type="button"
                              onClick={() => {
                                handleInstallSkill(sk);
                                onScheduleSkill(sk);
                                onClose();
                              }}
                              className="px-2.5 py-1.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/30 text-sky-300 border border-sky-500/35 text-xs font-medium flex items-center gap-1 cursor-pointer shrink-0"
                              title={t('hub_schedule_skill_btn')}
                            >
                              <Clock className="w-3.5 h-3.5" />
                              <span>{t('hub_schedule_skill_short')}</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              </div>
            )}

            {/* MCP TOOLS MARKETPLACE */}
            {section === 'mcp' && (
              <div className="space-y-4">
                <div className="px-3.5 py-2.5 rounded-xl bg-indigo-500/10 border border-indigo-500/25 text-[11px] text-indigo-200 leading-relaxed">
                  {t('hub_mcp_role_callout')}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-2xl border border-slate-800 bg-slate-900/40">
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="px-2 py-0.5 rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 font-medium">
                      {t('hub_mcp_http_zero_dep')}
                    </span>
                    {runtimes.map((rt) => (
                      <span
                        key={rt.name}
                        className={`px-2 py-0.5 rounded-lg border font-mono flex items-center gap-1 ${
                          rt.available
                            ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                            : 'bg-slate-900 border-slate-800 text-slate-500'
                        }`}
                        title={rt.version || undefined}
                      >
                        <Cpu className="w-3 h-3" />
                        <span>{rt.name}</span>
                        <span>{rt.available ? '✓' : '✕'}</span>
                      </span>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={handleCreateCustomMcp}
                    className="px-3 py-1.5 rounded-xl bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{t('hub_new_custom_mcp')}</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {filteredMcps.map((m) => {
                    const isInst = installedIds.has(`mcp:${m.id}`);
                    const isCustomized = Boolean(mcpOverrides[m.id]);
                    const rtInfo = runtimeMap.get(m.runtime);
                    const rtMissing = m.runtime !== 'http' && rtInfo && !rtInfo.available;
                    const rtReady = m.runtime !== 'http' && rtInfo && rtInfo.available;
                    const savedSrv = isInst
                      ? getSavedMcpServers().find((s) => s.id === m.id)
                      : undefined;
                    const testState = mcpTestResults[m.id];
                    const isTesting = mcpTestingId === m.id;
                    return (
                      <div
                        key={m.id}
                        className="p-4 rounded-2xl border border-slate-800 bg-slate-900/50 hover:border-indigo-500/40 flex flex-col justify-between gap-3"
                      >
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-white truncate">
                              {lang === 'zh-CN' ? m.nameZh : m.name}
                            </span>
                            <div className="flex items-center gap-1 shrink-0">
                              {isCustomized && (
                                <span className="px-1.5 py-0.5 rounded bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 text-[10px]">
                                  {t('hub_customized_badge')}
                                </span>
                              )}
                              {m.verifiedStatus === 'verified' && (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-[10px]">
                                  {t('hub_mcp_verified_badge')}
                                </span>
                              )}
                              {renderTrustBadge(m.trust)}
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                            {m.runtime === 'http' ? (
                              <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 font-mono">
                                HTTP · {t('hub_mcp_zero_dep_short')}
                              </span>
                            ) : (
                              <span
                                className={`px-1.5 py-0.5 rounded font-mono ${
                                  rtReady
                                    ? 'bg-sky-500/15 text-sky-300 border border-sky-500/30'
                                    : 'bg-slate-800 text-sky-300'
                                }`}
                              >
                                {m.runtime} {rtReady ? '✓' : ''}
                              </span>
                            )}
                            <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                              {m.category}
                            </span>
                            {rtMissing && (
                              <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300">
                                {t('hub_runtime_missing')}: {m.runtime}
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => handleOpenMcpEditor(m)}
                              className="ml-auto inline-flex items-center gap-1 text-sky-400 hover:text-sky-300 hover:underline cursor-pointer"
                            >
                              <Pencil className="w-3 h-3" />
                              <span>{t('hub_md_edit_tab')}</span>
                            </button>
                          </div>
                          <p className="text-[11px] text-slate-400">
                            {lang === 'zh-CN' ? m.descriptionZh : m.description}
                          </p>

                          {testState && (
                            <div
                              className={`mt-2 p-2.5 rounded-xl border text-[11px] space-y-1.5 ${
                                testState.ok
                                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                                  : 'bg-rose-500/10 border-rose-500/30 text-rose-200'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2 font-medium">
                                <span className="inline-flex items-center gap-1">
                                  {testState.ok ? (
                                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                                  ) : (
                                    <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                                  )}
                                  <span>
                                    {testState.ok
                                      ? `${t('hub_mcp_test_ok')} (${testState.tools?.length || 0} ${t('hub_mcp_tools_unit')})`
                                      : t('hub_mcp_test_failed')}
                                  </span>
                                </span>
                                {testState.durationMs !== undefined && (
                                  <span className="text-[10px] opacity-75 font-mono">
                                    {testState.durationMs}ms
                                  </span>
                                )}
                              </div>
                              {testState.ok && testState.tools && testState.tools.length > 0 && (
                                <div className="flex flex-wrap gap-1 max-h-20 overflow-y-auto">
                                  {testState.tools.map((tool) => (
                                    <code
                                      key={tool.name}
                                      className="px-1.5 py-0.5 rounded bg-slate-950/70 border border-emerald-500/20 text-[10px] font-mono text-emerald-300"
                                      title={tool.description}
                                    >
                                      {tool.name}
                                    </code>
                                  ))}
                                </div>
                              )}
                              {!testState.ok && testState.error && (
                                <pre className="text-[10px] font-mono text-rose-200/90 whitespace-pre-wrap break-all max-h-28 overflow-y-auto select-text bg-slate-950/60 p-2 rounded-lg">
                                  {testState.error}
                                </pre>
                              )}
                            </div>
                          )}
                        </div>
                        {isInst ? (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={isTesting || !savedSrv}
                              onClick={() => {
                                if (savedSrv) {
                                  void handleTestMcpServerConfig(m.id, savedSrv);
                                }
                              }}
                              className="px-2.5 py-1.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/30 border border-sky-500/40 text-sky-200 text-xs font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                              title={t('hub_mcp_test_btn')}
                            >
                              {isTesting ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <PlugZap className="w-3.5 h-3.5" />
                              )}
                              <span>{t('hub_mcp_test_btn')}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                m.envFields.length > 0
                                  ? handleOpenConfigureMcp(m)
                                  : handleOpenMcpEditor(m)
                              }
                              className="flex-1 py-1.5 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/40 text-emerald-300 text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                            >
                              <Check className="w-3.5 h-3.5" />
                              {t('hub_installed_badge')} · {t('hub_reconfigure_btn')}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleUninstallMcp(m)}
                              className="p-1.5 rounded-xl bg-slate-800 hover:bg-rose-500/20 text-slate-400 hover:text-rose-300 border border-slate-700 cursor-pointer"
                              title={t('delete')}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleOpenConfigureMcp(m)}
                            className="w-full py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                            {t('hub_install_btn')}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* ONE-CLICK DEPLOY RECIPES */}
            {section === 'deploy' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-400">
                    {t('hub_recipes_editable_hint')}
                  </span>
                  <button
                    type="button"
                    onClick={handleCreateCustomRecipe}
                    className="px-3 py-1.5 rounded-xl bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{t('hub_new_custom_recipe')}</span>
                  </button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {filteredRecipes.map((r) => {
                    const isCustomized = Boolean(recipeOverrides[r.id]);
                    return (
                      <div
                        key={r.id}
                        className="p-4 rounded-2xl border border-slate-800 bg-slate-900/50 hover:border-emerald-500/40 flex flex-col justify-between gap-3"
                      >
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-white truncate">
                              {lang === 'zh-CN' ? r.nameZh : r.name}
                            </span>
                            <div className="flex items-center gap-1 shrink-0">
                              {isCustomized && (
                                <span className="px-1.5 py-0.5 rounded bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 text-[10px]">
                                  {t('hub_customized_badge')}
                                </span>
                              )}
                              {renderTrustBadge(r.trust)}
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                            <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                              {r.category}
                            </span>
                            {r.supportsOfflineBundle && (
                              <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300">
                                {t('hub_offline_supported')}
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setInspectRecipe(r);
                                setInspectRecipeMode('preview');
                              }}
                              className="ml-auto inline-flex items-center gap-1 text-sky-400 hover:text-sky-300 hover:underline cursor-pointer"
                            >
                              <Eye className="w-3 h-3" />
                              <span>{t('hub_view_edit_md')}</span>
                            </button>
                          </div>
                          <p className="text-[11px] text-slate-400">
                            {lang === 'zh-CN' ? r.descriptionZh : r.description}
                          </p>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setActiveRecipe(r)}
                            className="flex-1 py-1.5 rounded-xl bg-gradient-to-r from-indigo-500 to-sky-500 text-white text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer hover:opacity-95"
                          >
                            <Rocket className="w-3.5 h-3.5" />
                            {t('hub_deploy_btn')}
                          </button>
                          {onScheduleRecipe && (
                            <button
                              type="button"
                              onClick={() => {
                                onScheduleRecipe(r);
                                onClose();
                              }}
                              className="px-2.5 py-1.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/30 text-sky-300 border border-sky-500/35 text-xs font-medium inline-flex items-center gap-1 cursor-pointer shrink-0"
                              title={t('hub_schedule_recipe_btn')}
                            >
                              <Clock className="w-3.5 h-3.5" />
                              <span>{t('hub_schedule_recipe_short')}</span>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* KB RUNBOOK PACKS */}
            {section === 'kb' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-400">
                    {t('hub_kb_editable_hint')}
                  </span>
                  <button
                    type="button"
                    onClick={handleCreateCustomKb}
                    className="px-3 py-1.5 rounded-xl bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{t('hub_new_custom_kb')}</span>
                  </button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {filteredKbs.map((pack) => {
                    const isInst = installedIds.has(`kb:${pack.id}`);
                    const isCustomized = Boolean(kbOverrides[pack.id]);
                    return (
                      <div
                        key={pack.id}
                        className="p-4 rounded-2xl border border-slate-800 bg-slate-900/50 hover:border-amber-500/40 flex flex-col justify-between gap-3"
                      >
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-white truncate">
                              {lang === 'zh-CN' ? pack.nameZh : pack.name}
                            </span>
                            <div className="flex items-center gap-1 shrink-0">
                              {isCustomized && (
                                <span className="px-1.5 py-0.5 rounded bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 text-[10px]">
                                  {t('hub_customized_badge')}
                                </span>
                              )}
                              {renderTrustBadge(pack.trust)}
                            </div>
                          </div>
                          <div className="flex items-center gap-2 text-[10px]">
                            <code className="text-amber-300 font-mono truncate">{pack.filename}</code>
                            <button
                              type="button"
                              onClick={() => {
                                setInspectKb(pack);
                                setInspectKbMode('preview');
                              }}
                              className="ml-auto inline-flex items-center gap-1 text-sky-400 hover:text-sky-300 hover:underline cursor-pointer shrink-0"
                            >
                              <Eye className="w-3 h-3" />
                              <span>{t('hub_view_edit_md')}</span>
                            </button>
                          </div>
                          <p className="text-[11px] text-slate-400">
                            {lang === 'zh-CN' ? pack.descriptionZh : pack.description}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleInstallKbPack(pack)}
                          className={`w-full py-1.5 rounded-xl text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer ${
                            isInst
                              ? 'bg-slate-800 text-emerald-300 border border-emerald-500/30'
                              : 'bg-amber-500/20 hover:bg-amber-500/35 border border-amber-500/40 text-amber-200'
                          }`}
                        >
                          {isInst ? <Check className="w-3.5 h-3.5" /> : <Download className="w-3.5 h-3.5" />}
                          {isInst ? t('hub_installed_badge') : t('hub_install_kb_btn')}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* REGISTRY SOURCES (OFFICIAL + CUSTOM PRIVATE REGISTRY) */}
            {section === 'sources' && (
              <div className="space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-slate-400">{t('hub_sources_desc')}</p>
                  <button
                    type="button"
                    disabled={syncingSources}
                    onClick={() => void refreshCustomSources()}
                    className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 flex items-center gap-1.5 cursor-pointer flex-shrink-0"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${syncingSources ? 'animate-spin' : ''}`} />
                    {t('hub_sync_sources_btn')}
                  </button>
                </div>

                <div className="space-y-2">
                  {sources.map((src) => (
                    <div
                      key={src.id}
                      className="p-3.5 rounded-xl border border-slate-800 bg-slate-900/50 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-white truncate">{src.name}</span>
                          {renderTrustBadge(src.trust)}
                        </div>
                        <div className="text-[11px] font-mono text-slate-400 truncate mt-0.5">
                          {src.url}
                        </div>
                      </div>
                      {src.id !== 'builtin-official' && (
                        <button
                          type="button"
                          onClick={() => {
                            const next = sources.filter((x) => x.id !== src.id);
                            saveHubSources(next);
                            setSources(next);
                          }}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-slate-800 cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>

                <form
                  onSubmit={handleAddSource}
                  className="p-4 rounded-2xl border border-slate-800 bg-slate-900/40 space-y-3"
                >
                  <div className="text-xs font-semibold text-white">{t('hub_add_private_source')}</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <input
                      type="text"
                      required
                      value={newSourceName}
                      onChange={(e) => setNewSourceName(e.target.value)}
                      placeholder="Corp Private Ops Hub"
                      className="px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                    />
                    <input
                      type="text"
                      required
                      value={newSourceUrl}
                      onChange={(e) => setNewSourceUrl(e.target.value)}
                      placeholder="https://gitlab.corp.local/ops/registry.json"
                      className="px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white"
                    />
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="submit"
                      className="px-4 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      {t('hub_add_source_btn')}
                    </button>
                  </div>
                </form>

                {/* Built-in Official Custom Hub Registry Template & Guide */}
                <div className="p-4 rounded-2xl border border-slate-800 bg-slate-900/40 space-y-3">
                  <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-semibold text-slate-100 flex items-center gap-1.5">
                        <FileJson className="w-3.5 h-3.5 text-cyan-400 flex-shrink-0" />
                        <span>{t('hub_registry_template_title')}</span>
                      </div>
                      <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">
                        {t('hub_registry_template_desc')}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 flex-shrink-0 flex-wrap">
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(OFFICIAL_HUB_REGISTRY_TEMPLATE).catch(ignoreNonFatal('HubModal'));
                          setCopiedTemplate(true);
                          setTimeout(() => setCopiedTemplate(false), 1800);
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] text-slate-200 flex items-center gap-1 cursor-pointer transition-colors"
                      >
                        {copiedTemplate ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5 text-cyan-400" />
                        )}
                        <span>
                          {copiedTemplate
                            ? t('hub_registry_template_copied')
                            : t('hub_registry_template_copy')}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          void exportTextFileWithDialog({
                            content: OFFICIAL_HUB_REGISTRY_TEMPLATE,
                            defaultName: 'registry.template',
                            extension: 'json',
                            title: t('hub_registry_template_download'),
                            filter: 'JSON File (*.json)|*.json|All Files (*.*)|*.*',
                            mimeType: 'application/json;charset=utf-8',
                          });
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/40 text-[11px] text-indigo-200 font-medium flex items-center gap-1 cursor-pointer transition-colors"
                      >
                        <Download className="w-3.5 h-3.5 text-indigo-300" />
                        <span>{t('hub_registry_template_download')}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowTemplatePreview((v) => !v)}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-[11px] text-slate-300 flex items-center gap-1 cursor-pointer transition-colors"
                      >
                        {showTemplatePreview ? (
                          <ChevronUp className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {showTemplatePreview
                            ? t('hub_registry_template_toggle_hide')
                            : t('hub_registry_template_toggle_show')}
                        </span>
                      </button>
                    </div>
                  </div>
                  {showTemplatePreview && (
                    <pre className="p-3 rounded-xl bg-slate-950 border border-slate-800 text-[11px] font-mono text-cyan-200/90 overflow-x-auto max-h-72 overflow-y-auto custom-scrollbar select-text leading-relaxed">
                      {OFFICIAL_HUB_REGISTRY_TEMPLATE}
                    </pre>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Centered MCP Configuration & Permissions Overlay Modal */}
      {configuringMcp && (
        <div className={`fixed inset-0 ${Z_LAYER.POPOVER} flex items-center justify-center bg-black/75 backdrop-blur-sm p-4`}>
          <form
            onSubmit={handleConfirmInstallMcp}
            className="w-full max-w-lg max-h-[86vh] flex flex-col p-5 rounded-2xl border border-indigo-500/50 bg-[#0c1220] shadow-2xl space-y-3.5 overflow-y-auto"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-semibold text-white">
                {t('hub_mcp_configure_title')}:{' '}
                {lang === 'zh-CN' ? configuringMcp.nameZh : configuringMcp.name}
              </span>
              <button
                type="button"
                onClick={() => setConfiguringMcp(null)}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200 space-y-1">
              <div className="font-semibold flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4" />
                {t('hub_permissions_title')}
              </div>
              <ul className="list-disc pl-5 text-[11px] space-y-0.5">
                {configuringMcp.permissions.map((p, i) => (
                  <li key={i}>{p}</li>
                ))}
              </ul>
            </div>
            {configuringMcp.envFields.map((f) => (
              <div key={f.key}>
                <label className="block text-[11px] text-slate-300 mb-1">
                  {lang === 'zh-CN' ? f.labelZh : f.label} {f.required ? '*' : ''}
                </label>
                <input
                  type={f.secret ? 'password' : 'text'}
                  required={f.required}
                  value={mcpEnvValues[f.key] || ''}
                  onChange={(e) =>
                    setMcpEnvValues((prev) => ({ ...prev, [f.key]: e.target.value }))
                  }
                  placeholder={f.placeholder}
                  className="w-full px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-700 text-xs font-mono text-white focus:outline-none focus:border-indigo-500"
                />
              </div>
            ))}

            {mcpTestResults[`cfg:${configuringMcp.id}`] && (
              <div
                className={`p-3 rounded-xl border text-xs space-y-1.5 ${
                  mcpTestResults[`cfg:${configuringMcp.id}`].ok
                    ? 'bg-emerald-500/10 border-emerald-500/35 text-emerald-200'
                    : 'bg-rose-500/10 border-rose-500/35 text-rose-200'
                }`}
              >
                <div className="flex items-center justify-between gap-2 font-medium">
                  <span className="inline-flex items-center gap-1.5">
                    {mcpTestResults[`cfg:${configuringMcp.id}`].ok ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                    ) : (
                      <XCircle className="w-4 h-4 text-rose-400" />
                    )}
                    <span>
                      {mcpTestResults[`cfg:${configuringMcp.id}`].ok
                        ? `${t('hub_mcp_test_ok')} (${mcpTestResults[`cfg:${configuringMcp.id}`].tools?.length || 0} ${t('hub_mcp_tools_unit')})`
                        : t('hub_mcp_test_failed')}
                    </span>
                  </span>
                  {mcpTestResults[`cfg:${configuringMcp.id}`].durationMs !== undefined && (
                    <span className="text-[10px] opacity-75 font-mono">
                      {mcpTestResults[`cfg:${configuringMcp.id}`].durationMs}ms
                    </span>
                  )}
                </div>
                {mcpTestResults[`cfg:${configuringMcp.id}`].ok &&
                  mcpTestResults[`cfg:${configuringMcp.id}`].tools && (
                    <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto">
                      {mcpTestResults[`cfg:${configuringMcp.id}`].tools!.map((tool) => (
                        <code
                          key={tool.name}
                          className="px-1.5 py-0.5 rounded bg-slate-950/70 border border-emerald-500/20 text-[10px] font-mono text-emerald-300"
                        >
                          {tool.name}
                        </code>
                      ))}
                    </div>
                  )}
                {!mcpTestResults[`cfg:${configuringMcp.id}`].ok &&
                  mcpTestResults[`cfg:${configuringMcp.id}`].error && (
                    <pre className="text-[10px] font-mono text-rose-200 whitespace-pre-wrap break-all max-h-32 overflow-y-auto select-text bg-slate-950/70 p-2 rounded-lg">
                      {mcpTestResults[`cfg:${configuringMcp.id}`].error}
                    </pre>
                  )}
              </div>
            )}

            <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                disabled={mcpTestingId === `cfg:${configuringMcp.id}`}
                onClick={() => {
                  const candidate = buildMcpServerConfigFromItem(configuringMcp, mcpEnvValues);
                  void handleTestMcpServerConfig(`cfg:${configuringMcp.id}`, candidate);
                }}
                className="px-3 py-1.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/30 border border-sky-500/40 text-sky-200 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {mcpTestingId === `cfg:${configuringMcp.id}` ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <PlugZap className="w-3.5 h-3.5" />
                )}
                <span>{t('hub_mcp_test_btn')}</span>
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setConfiguringMcp(null)}
                  className="px-3.5 py-1.5 rounded-xl bg-slate-800 text-xs text-slate-300 cursor-pointer"
                >
                  {t('cancel')}
                </button>
                <button
                  type="submit"
                  className="px-4 py-1.5 rounded-xl bg-gradient-to-r from-indigo-500 to-sky-500 text-white text-xs font-semibold cursor-pointer"
                >
                  {t('hub_confirm_install_btn')}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* Custom / Edit MCP Server Modal */}
      {editingMcp && (
        <div className={`fixed inset-0 ${Z_LAYER.MODAL} flex items-center justify-center bg-black/75 backdrop-blur-sm p-4`}>
          <form
            onSubmit={handleSaveMcpEdit}
            className="w-full max-w-2xl max-h-[86vh] rounded-2xl border border-slate-700/90 bg-[#0c1220] shadow-2xl flex flex-col overflow-hidden"
          >
            <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between gap-3 shrink-0 bg-slate-950/60">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-white truncate">
                  {BUILTIN_HUB_MCPS.some((b) => b.id === editingMcp.id)
                    ? `${t('hub_mcp_edit_title')}: ${lang === 'zh-CN' ? editingMcp.nameZh : editingMcp.name}`
                    : t('hub_new_custom_mcp')}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setEditingMcp(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-3 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">
                    {t('hub_mcp_name_label')}
                  </label>
                  <input
                    type="text"
                    required
                    value={lang === 'zh-CN' ? editingMcp.nameZh : editingMcp.name}
                    onChange={(e) =>
                      setEditingMcp(
                        lang === 'zh-CN'
                          ? { ...editingMcp, nameZh: e.target.value }
                          : { ...editingMcp, name: e.target.value }
                      )
                    }
                    className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">
                    {t('hub_mcp_transport_label')}
                  </label>
                  <select
                    value={editingMcp.transport}
                    onChange={(e) => {
                      const transport = e.target.value as 'http' | 'stdio';
                      setEditingMcp({
                        ...editingMcp,
                        transport,
                        runtime: transport === 'http' ? 'http' : editingMcp.runtime === 'http' ? 'npx' : editingMcp.runtime,
                      });
                    }}
                    className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                  >
                    <option value="http">{t('hub_mcp_transport_http')}</option>
                    <option value="stdio">{t('hub_mcp_transport_stdio')}</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  {t('hub_skill_desc_label')}
                </label>
                <input
                  type="text"
                  value={lang === 'zh-CN' ? editingMcp.descriptionZh : editingMcp.description}
                  onChange={(e) =>
                    setEditingMcp(
                      lang === 'zh-CN'
                        ? { ...editingMcp, descriptionZh: e.target.value }
                        : { ...editingMcp, description: e.target.value }
                    )
                  }
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200"
                />
              </div>

              {editingMcp.transport === 'http' ? (
                <>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('hub_mcp_url_label')} *
                    </label>
                    <input
                      type="text"
                      required
                      value={editingMcp.url || ''}
                      onChange={(e) => setEditingMcp({ ...editingMcp, url: e.target.value })}
                      placeholder="https://api.githubcopilot.com/mcp/ or http://127.0.0.1:17380/mcp"
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('hub_mcp_headers_label')}
                    </label>
                    <textarea
                      rows={3}
                      value={editingMcpHeadersText}
                      onChange={(e) => setEditingMcpHeadersText(e.target.value)}
                      placeholder="Authorization=Bearer your_token"
                      className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100"
                    />
                  </div>
                </>
              ) : (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">
                        {t('hub_mcp_command_label')} *
                      </label>
                      <input
                        type="text"
                        required
                        value={editingMcp.command || ''}
                        onChange={(e) => setEditingMcp({ ...editingMcp, command: e.target.value })}
                        placeholder="npx / uvx / python"
                        className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">
                        {t('hub_mcp_runtime_label')}
                      </label>
                      <select
                        value={editingMcp.runtime}
                        onChange={(e) =>
                          setEditingMcp({
                            ...editingMcp,
                            runtime: e.target.value as HubMcpItem['runtime'],
                          })
                        }
                        className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                      >
                        <option value="npx">npx (Node.js)</option>
                        <option value="uvx">uvx (uv / Python)</option>
                        <option value="docker">docker</option>
                        <option value="binary">binary</option>
                      </select>
                    </div>
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('hub_mcp_args_label')}
                    </label>
                    <textarea
                      rows={3}
                      value={editingMcpArgsText}
                      onChange={(e) => setEditingMcpArgsText(e.target.value)}
                      placeholder={'-y\n@modelcontextprotocol/server-filesystem\nC:\\Users\\ops'}
                      className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('hub_mcp_env_label')}
                    </label>
                    <textarea
                      rows={2}
                      value={editingMcpEnvText}
                      onChange={(e) => setEditingMcpEnvText(e.target.value)}
                      placeholder="API_TOKEN=xxx"
                      className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100"
                    />
                  </div>
                </>
              )}

              {mcpTestResults[`edit:${editingMcp.id}`] && (
                <div
                  className={`p-3 rounded-xl border text-xs space-y-1.5 ${
                    mcpTestResults[`edit:${editingMcp.id}`].ok
                      ? 'bg-emerald-500/10 border-emerald-500/35 text-emerald-200'
                      : 'bg-rose-500/10 border-rose-500/35 text-rose-200'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      {mcpTestResults[`edit:${editingMcp.id}`].ok ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                      ) : (
                        <XCircle className="w-4 h-4 text-rose-400" />
                      )}
                      <span>
                        {mcpTestResults[`edit:${editingMcp.id}`].ok
                          ? `${t('hub_mcp_test_ok')} (${mcpTestResults[`edit:${editingMcp.id}`].tools?.length || 0} ${t('hub_mcp_tools_unit')})`
                          : t('hub_mcp_test_failed')}
                      </span>
                    </span>
                    {mcpTestResults[`edit:${editingMcp.id}`].durationMs !== undefined && (
                      <span className="text-[10px] opacity-75 font-mono">
                        {mcpTestResults[`edit:${editingMcp.id}`].durationMs}ms
                      </span>
                    )}
                  </div>
                  {mcpTestResults[`edit:${editingMcp.id}`].ok &&
                    mcpTestResults[`edit:${editingMcp.id}`].tools && (
                      <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto">
                        {mcpTestResults[`edit:${editingMcp.id}`].tools!.map((tool) => (
                          <code
                            key={tool.name}
                            className="px-1.5 py-0.5 rounded bg-slate-950/70 border border-emerald-500/20 text-[10px] font-mono text-emerald-300"
                          >
                            {tool.name}
                          </code>
                        ))}
                      </div>
                    )}
                  {!mcpTestResults[`edit:${editingMcp.id}`].ok &&
                    mcpTestResults[`edit:${editingMcp.id}`].error && (
                      <pre className="text-[10px] font-mono text-rose-200 whitespace-pre-wrap break-all max-h-32 overflow-y-auto select-text bg-slate-950/70 p-2 rounded-lg">
                        {mcpTestResults[`edit:${editingMcp.id}`].error}
                      </pre>
                    )}
                </div>
              )}
            </div>

            <div className="px-5 py-3 border-t border-slate-800 flex items-center justify-between gap-2 shrink-0 bg-slate-950/60">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={mcpTestingId === `edit:${editingMcp.id}`}
                  onClick={() => {
                    const built = buildEditingMcpCandidate();
                    if (built) {
                      void handleTestMcpServerConfig(`edit:${editingMcp.id}`, built.server);
                    }
                  }}
                  className="px-3 py-1.5 rounded-lg bg-sky-500/15 hover:bg-sky-500/30 border border-sky-500/40 text-xs text-sky-200 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {mcpTestingId === `edit:${editingMcp.id}` ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <PlugZap className="w-3.5 h-3.5" />
                  )}
                  <span>{t('hub_mcp_test_btn')}</span>
                </button>
                {BUILTIN_HUB_MCPS.some((b) => b.id === editingMcp.id) ? (
                  Boolean(mcpOverrides[editingMcp.id]) && (
                    <button
                      type="button"
                      onClick={() => handleResetBuiltinMcp(editingMcp.id)}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-amber-300 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>{t('hub_skill_reset_btn')}</span>
                    </button>
                  )
                ) : (
                  Boolean(mcpOverrides[editingMcp.id]) && (
                    <button
                      type="button"
                      onClick={() => handleDeleteCustomMcp(editingMcp.id)}
                      className="px-3 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-xs text-rose-300 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>{t('delete')}</span>
                    </button>
                  )
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setEditingMcp(null)}
                  className="px-3.5 py-1.5 rounded-lg bg-slate-800 text-xs text-slate-300 cursor-pointer"
                >
                  {t('cancel')}
                </button>
                <button
                  type="submit"
                  className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white text-xs font-medium cursor-pointer"
                >
                  {t('hub_mcp_save_enable_btn')}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* Deploy Recipe Markdown Preview & Editor Dialog */}
      {inspectRecipe && (
        <div className={`fixed inset-0 ${Z_LAYER.MODAL} flex items-center justify-center bg-black/75 backdrop-blur-sm p-4`}>
          <div className="w-full max-w-2xl max-h-[86vh] rounded-2xl border border-slate-700/90 bg-[#0c1220] shadow-2xl flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between gap-3 shrink-0 bg-slate-950/60">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-white truncate">
                  {lang === 'zh-CN' ? inspectRecipe.nameZh : inspectRecipe.name}
                </h3>
                <div className="text-[11px] text-slate-400 font-mono mt-0.5">
                  {inspectRecipe.category} · {inspectRecipe.steps.length} {t('hub_recipe_steps_unit')}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <div className="inline-flex rounded-lg bg-slate-900 border border-slate-800 p-0.5">
                  <button
                    type="button"
                    onClick={() => setInspectRecipeMode('preview')}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer ${
                      inspectRecipeMode === 'preview'
                        ? 'bg-indigo-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Eye className="w-3 h-3" />
                    <span>{t('hub_md_preview_tab')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setInspectRecipeMode('edit')}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer ${
                      inspectRecipeMode === 'edit'
                        ? 'bg-indigo-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Pencil className="w-3 h-3" />
                    <span>{t('hub_md_edit_tab')}</span>
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setInspectRecipe(null)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-3.5 text-xs">
              {inspectRecipeMode === 'preview' ? (
                <div className="space-y-3">
                  <div className="p-4 rounded-xl bg-slate-950/80 border border-slate-800/90 text-slate-200 leading-relaxed">
                    <MarkdownRenderer
                      content={[
                        `### ${lang === 'zh-CN' ? inspectRecipe.nameZh : inspectRecipe.name}`,
                        '',
                        lang === 'zh-CN' ? inspectRecipe.descriptionZh : inspectRecipe.description,
                        '',
                        ...inspectRecipe.steps.flatMap((st, idx) => [
                          `#### ${idx + 1}. ${lang === 'zh-CN' ? st.titleZh : st.title} (\`${st.risk}\`)`,
                          '```bash',
                          st.commandTemplate,
                          '```',
                        ]),
                        inspectRecipe.verifyCommand
                          ? `#### ${t('hub_recipe_verify_label')}\n\`\`\`bash\n${inspectRecipe.verifyCommand}\n\`\`\``
                          : '',
                        inspectRecipe.uninstallCommand
                          ? `#### ${t('hub_recipe_uninstall_label')}\n\`\`\`bash\n${inspectRecipe.uninstallCommand}\n\`\`\``
                          : '',
                      ]
                        .filter(Boolean)
                        .join('\n')}
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">
                        {t('hub_recipe_name_label')}
                      </label>
                      <input
                        type="text"
                        value={lang === 'zh-CN' ? inspectRecipe.nameZh : inspectRecipe.name}
                        onChange={(e) =>
                          setInspectRecipe(
                            lang === 'zh-CN'
                              ? { ...inspectRecipe, nameZh: e.target.value }
                              : { ...inspectRecipe, name: e.target.value }
                          )
                        }
                        className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">
                        {t('hub_recipe_category_label')}
                      </label>
                      <select
                        value={inspectRecipe.category}
                        onChange={(e) =>
                          setInspectRecipe({
                            ...inspectRecipe,
                            category: e.target.value as HubDeployRecipe['category'],
                          })
                        }
                        className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                      >
                        <option value="diagnostics">diagnostics</option>
                        <option value="containers">containers</option>
                        <option value="monitoring">monitoring</option>
                        <option value="middleware">middleware</option>
                        <option value="network_security">network_security</option>
                      </select>
                    </div>
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('hub_skill_desc_label')}
                    </label>
                    <input
                      type="text"
                      value={
                        lang === 'zh-CN' ? inspectRecipe.descriptionZh : inspectRecipe.description
                      }
                      onChange={(e) =>
                        setInspectRecipe(
                          lang === 'zh-CN'
                            ? { ...inspectRecipe, descriptionZh: e.target.value }
                            : { ...inspectRecipe, description: e.target.value }
                        )
                      }
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200"
                    />
                  </div>
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="text-[11px] text-slate-300 font-medium">
                        {t('hub_recipe_steps_label')}
                      </label>
                      <button
                        type="button"
                        onClick={() =>
                          setInspectRecipe({
                            ...inspectRecipe,
                            steps: [
                              ...inspectRecipe.steps,
                              {
                                id: `step-${Date.now()}`,
                                title: `Step ${inspectRecipe.steps.length + 1}`,
                                titleZh: `步骤 ${inspectRecipe.steps.length + 1}`,
                                risk: 'warning',
                                commandTemplate: '',
                              },
                            ],
                          })
                        }
                        className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-sky-300 inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Plus className="w-3 h-3" />
                        <span>{t('hub_recipe_add_step')}</span>
                      </button>
                    </div>
                    {inspectRecipe.steps.map((st, idx) => (
                      <div
                        key={st.id}
                        className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 space-y-2"
                      >
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={lang === 'zh-CN' ? st.titleZh : st.title}
                            onChange={(e) => {
                              const nextSteps = [...inspectRecipe.steps];
                              nextSteps[idx] =
                                lang === 'zh-CN'
                                  ? { ...st, titleZh: e.target.value }
                                  : { ...st, title: e.target.value };
                              setInspectRecipe({ ...inspectRecipe, steps: nextSteps });
                            }}
                            className="flex-1 px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white"
                          />
                          <select
                            value={st.risk}
                            onChange={(e) => {
                              const nextSteps = [...inspectRecipe.steps];
                              nextSteps[idx] = { ...st, risk: e.target.value as RiskLevel };
                              setInspectRecipe({ ...inspectRecipe, steps: nextSteps });
                            }}
                            className="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-[11px] text-slate-200"
                          >
                            <option value="safe">safe</option>
                            <option value="warning">warning</option>
                            <option value="danger">danger</option>
                          </select>
                          {inspectRecipe.steps.length > 1 && (
                            <button
                              type="button"
                              onClick={() =>
                                setInspectRecipe({
                                  ...inspectRecipe,
                                  steps: inspectRecipe.steps.filter((_, i) => i !== idx),
                                })
                              }
                              className="p-1 rounded-lg text-slate-400 hover:text-rose-400 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                        <textarea
                          rows={3}
                          value={st.commandTemplate}
                          onChange={(e) => {
                            const nextSteps = [...inspectRecipe.steps];
                            nextSteps[idx] = { ...st, commandTemplate: e.target.value };
                            setInspectRecipe({ ...inspectRecipe, steps: nextSteps });
                          }}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs font-mono text-cyan-200"
                        />
                      </div>
                    ))}
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('hub_recipe_verify_label')}
                    </label>
                    <input
                      type="text"
                      value={inspectRecipe.verifyCommand || ''}
                      onChange={(e) =>
                        setInspectRecipe({ ...inspectRecipe, verifyCommand: e.target.value })
                      }
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-emerald-200"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('hub_recipe_uninstall_label')}
                    </label>
                    <input
                      type="text"
                      value={inspectRecipe.uninstallCommand || ''}
                      onChange={(e) =>
                        setInspectRecipe({ ...inspectRecipe, uninstallCommand: e.target.value })
                      }
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-rose-200"
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="px-5 py-3 border-t border-slate-800 flex items-center justify-between gap-2 shrink-0 bg-slate-950/60">
              <div className="flex items-center gap-2">
                {BUILTIN_DEPLOY_RECIPES.some((b) => b.id === inspectRecipe.id) ? (
                  Boolean(recipeOverrides[inspectRecipe.id]) && (
                    <button
                      type="button"
                      onClick={() => handleResetBuiltinRecipe(inspectRecipe.id)}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-amber-300 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>{t('hub_skill_reset_btn')}</span>
                    </button>
                  )
                ) : (
                  Boolean(recipeOverrides[inspectRecipe.id]) && (
                    <button
                      type="button"
                      onClick={() => handleDeleteCustomRecipe(inspectRecipe.id)}
                      className="px-3 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-xs text-rose-300 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>{t('delete')}</span>
                    </button>
                  )
                )}
              </div>
              <div className="flex items-center gap-2">
                {onScheduleRecipe && (
                  <button
                    type="button"
                    onClick={() => {
                      const target = inspectRecipe;
                      setInspectRecipe(null);
                      onScheduleRecipe(target);
                      onClose();
                    }}
                    className="px-3 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/35 border border-sky-500/40 text-xs text-sky-200 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Clock className="w-3.5 h-3.5" />
                    <span>{t('hub_schedule_recipe_btn')}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    const target = inspectRecipe;
                    setInspectRecipe(null);
                    setActiveRecipe(target);
                  }}
                  className="px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/35 border border-emerald-500/40 text-xs text-emerald-200 inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Rocket className="w-3.5 h-3.5" />
                  <span>{t('hub_deploy_btn')}</span>
                </button>
                {inspectRecipeMode === 'edit' && (
                  <button
                    type="button"
                    onClick={() => handleSaveRecipeEdit(inspectRecipe)}
                    className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white text-xs font-medium cursor-pointer"
                  >
                    {t('save')}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* KB Runbook Pack Markdown Preview & Editor Dialog */}
      {inspectKb && (
        <div className={`fixed inset-0 ${Z_LAYER.MODAL} flex items-center justify-center bg-black/75 backdrop-blur-sm p-4`}>
          <div className="w-full max-w-2xl max-h-[86vh] rounded-2xl border border-slate-700/90 bg-[#0c1220] shadow-2xl flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between gap-3 shrink-0 bg-slate-950/60">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-white truncate">
                  {lang === 'zh-CN' ? inspectKb.nameZh : inspectKb.name}
                </h3>
                <div className="text-[11px] text-amber-300 font-mono mt-0.5 truncate">
                  {inspectKb.filename}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <div className="inline-flex rounded-lg bg-slate-900 border border-slate-800 p-0.5">
                  <button
                    type="button"
                    onClick={() => setInspectKbMode('preview')}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer ${
                      inspectKbMode === 'preview'
                        ? 'bg-indigo-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Eye className="w-3 h-3" />
                    <span>{t('hub_md_preview_tab')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setInspectKbMode('edit')}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer ${
                      inspectKbMode === 'edit'
                        ? 'bg-indigo-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Pencil className="w-3 h-3" />
                    <span>{t('hub_md_edit_tab')}</span>
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setInspectKb(null)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-3.5 text-xs">
              {inspectKbMode === 'preview' ? (
                <div className="p-4 rounded-xl bg-slate-950/80 border border-slate-800/90 text-slate-200 leading-relaxed">
                  <MarkdownRenderer content={inspectKb.content || ''} />
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">
                        {t('hub_kb_name_label')}
                      </label>
                      <input
                        type="text"
                        value={lang === 'zh-CN' ? inspectKb.nameZh : inspectKb.name}
                        onChange={(e) =>
                          setInspectKb(
                            lang === 'zh-CN'
                              ? { ...inspectKb, nameZh: e.target.value }
                              : { ...inspectKb, name: e.target.value }
                          )
                        }
                        className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">
                        {t('hub_kb_filename_label')}
                      </label>
                      <input
                        type="text"
                        value={inspectKb.filename}
                        onChange={(e) =>
                          setInspectKb({ ...inspectKb, filename: e.target.value })
                        }
                        className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-amber-300"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('hub_skill_desc_label')}
                    </label>
                    <input
                      type="text"
                      value={lang === 'zh-CN' ? inspectKb.descriptionZh : inspectKb.description}
                      onChange={(e) =>
                        setInspectKb(
                          lang === 'zh-CN'
                            ? { ...inspectKb, descriptionZh: e.target.value }
                            : { ...inspectKb, description: e.target.value }
                        )
                      }
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('hub_kb_content_label')}
                    </label>
                    <textarea
                      rows={12}
                      value={inspectKb.content}
                      onChange={(e) => setInspectKb({ ...inspectKb, content: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100 leading-relaxed"
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="px-5 py-3 border-t border-slate-800 flex items-center justify-between gap-2 shrink-0 bg-slate-950/60">
              <div className="flex items-center gap-2">
                {BUILTIN_HUB_KB_PACKS.some((b) => b.id === inspectKb.id) ? (
                  Boolean(kbOverrides[inspectKb.id]) && (
                    <button
                      type="button"
                      onClick={() => void handleResetBuiltinKb(inspectKb.id)}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-amber-300 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>{t('hub_skill_reset_btn')}</span>
                    </button>
                  )
                ) : (
                  Boolean(kbOverrides[inspectKb.id]) && (
                    <button
                      type="button"
                      onClick={() => handleDeleteCustomKb(inspectKb.id)}
                      className="px-3 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-xs text-rose-300 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>{t('delete')}</span>
                    </button>
                  )
                )}
              </div>
              <div className="flex items-center gap-2">
                {inspectKbMode === 'edit' ? (
                  <button
                    type="button"
                    onClick={() => void handleSaveKbEdit(inspectKb)}
                    className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white text-xs font-medium cursor-pointer"
                  >
                    {t('hub_kb_save_write_btn')}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleInstallKbPack(inspectKb)}
                    className="px-4 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/35 border border-amber-500/40 text-amber-200 text-xs font-medium cursor-pointer"
                  >
                    {t('hub_install_kb_btn')}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Skill Markdown Preview & Editor Dialog */}
      {inspectSkill && (
        <div className={`fixed inset-0 ${Z_LAYER.MODAL} flex items-center justify-center bg-black/75 backdrop-blur-sm p-4`}>
          <div className="w-full max-w-2xl max-h-[86vh] rounded-2xl border border-slate-700/90 bg-[#0c1220] shadow-2xl flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between gap-3 shrink-0 bg-slate-950/60">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-white truncate">
                  {lang === 'zh-CN' ? inspectSkill.nameZh : inspectSkill.name}
                </h3>
                <div className="text-[11px] text-slate-400 font-mono mt-0.5">
                  {inspectSkill.slashCommand} · {inspectSkill.scope}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <div className="inline-flex rounded-lg bg-slate-900 border border-slate-800 p-0.5">
                  <button
                    type="button"
                    onClick={() => setInspectSkillMode('preview')}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer ${
                      inspectSkillMode === 'preview'
                        ? 'bg-indigo-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Eye className="w-3 h-3" />
                    <span>{t('hub_md_preview_tab')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setInspectSkillMode('edit')}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer ${
                      inspectSkillMode === 'edit'
                        ? 'bg-indigo-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Pencil className="w-3 h-3" />
                    <span>{t('hub_md_edit_tab')}</span>
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setInspectSkill(null)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-3.5 text-xs">
              {inspectSkillMode === 'preview' ? (
                <>
                  <p className="text-slate-300">
                    {lang === 'zh-CN' ? inspectSkill.descriptionZh : inspectSkill.description}
                  </p>
                  <div className="p-4 rounded-xl bg-slate-950/80 border border-slate-800/90 text-slate-200 leading-relaxed">
                    <MarkdownRenderer content={inspectSkill.instructions || ''} />
                  </div>
                  {inspectSkill.defaultCommands && (
                    <div>
                      <div className="text-[11px] text-slate-400 mb-1">
                        {t('hub_skill_default_cmds')}
                      </div>
                      <pre className="p-3 rounded-xl bg-slate-950 border border-slate-800 text-[11px] font-mono text-cyan-200 whitespace-pre-wrap">
                        {inspectSkill.defaultCommands}
                      </pre>
                    </div>
                  )}
                </>
              ) : (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">
                        {t('hub_skill_name_label')}
                      </label>
                      <input
                        type="text"
                        value={lang === 'zh-CN' ? inspectSkill.nameZh : inspectSkill.name}
                        onChange={(e) =>
                          setInspectSkill(
                            lang === 'zh-CN'
                              ? { ...inspectSkill, nameZh: e.target.value }
                              : { ...inspectSkill, name: e.target.value }
                          )
                        }
                        className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">
                        {t('hub_skill_slash_label')}
                      </label>
                      <input
                        type="text"
                        value={inspectSkill.slashCommand}
                        onChange={(e) =>
                          setInspectSkill({ ...inspectSkill, slashCommand: e.target.value })
                        }
                        className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-indigo-300"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">
                        {t('hub_skill_scope_label')}
                      </label>
                      <select
                        value={inspectSkill.scope}
                        onChange={(e) =>
                          setInspectSkill({
                            ...inspectSkill,
                            scope: e.target.value as HubSkillItem['scope'],
                          })
                        }
                        className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                      >
                        <option value="all">all</option>
                        <option value="linux">linux</option>
                        <option value="windows">windows</option>
                        <option value="network">network</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">
                        {t('hub_skill_cron_label')}
                      </label>
                      <input
                        type="text"
                        value={inspectSkill.recommendedCron || ''}
                        onChange={(e) =>
                          setInspectSkill({ ...inspectSkill, recommendedCron: e.target.value })
                        }
                        placeholder="0 2 * * *"
                        className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-200"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('hub_skill_desc_label')}
                    </label>
                    <input
                      type="text"
                      value={lang === 'zh-CN' ? inspectSkill.descriptionZh : inspectSkill.description}
                      onChange={(e) =>
                        setInspectSkill(
                          lang === 'zh-CN'
                            ? { ...inspectSkill, descriptionZh: e.target.value }
                            : { ...inspectSkill, description: e.target.value }
                        )
                      }
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('hub_skill_instructions_label')}
                    </label>
                    <textarea
                      rows={8}
                      value={inspectSkill.instructions}
                      onChange={(e) =>
                        setInspectSkill({ ...inspectSkill, instructions: e.target.value })
                      }
                      className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-slate-100 leading-relaxed"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      {t('hub_skill_default_cmds')}
                    </label>
                    <textarea
                      rows={2}
                      value={inspectSkill.defaultCommands || ''}
                      onChange={(e) =>
                        setInspectSkill({ ...inspectSkill, defaultCommands: e.target.value })
                      }
                      className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-cyan-200"
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="px-5 py-3 border-t border-slate-800 flex items-center justify-between gap-2 shrink-0 bg-slate-950/60">
              <div className="flex items-center gap-2">
                {BUILTIN_HUB_SKILLS.some((b) => b.id === inspectSkill.id) ? (
                  Boolean(skillOverrides[inspectSkill.id]) && (
                    <button
                      type="button"
                      onClick={() => handleResetBuiltinSkill(inspectSkill.id)}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-amber-300 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>{t('hub_skill_reset_btn')}</span>
                    </button>
                  )
                ) : (
                  Boolean(skillOverrides[inspectSkill.id]) && (
                    <button
                      type="button"
                      onClick={() => handleDeleteCustomSkill(inspectSkill.id)}
                      className="px-3 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-xs text-rose-300 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>{t('delete')}</span>
                    </button>
                  )
                )}
              </div>
              <div className="flex items-center gap-2">
                {onScheduleSkill && (
                  <button
                    type="button"
                    onClick={() => {
                      handleInstallSkill(inspectSkill);
                      onScheduleSkill(inspectSkill);
                      setInspectSkill(null);
                      onClose();
                    }}
                    className="px-3 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/35 border border-sky-500/40 text-xs text-sky-200 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Clock className="w-3.5 h-3.5" />
                    <span>{t('hub_schedule_skill_btn')}</span>
                  </button>
                )}
                {inspectSkillMode === 'edit' && (
                  <button
                    type="button"
                    onClick={() => handleSaveSkillEdit(inspectSkill)}
                    className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white text-xs font-medium cursor-pointer"
                  >
                    {t('save')}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* One-Click Deploy Runner Drawer */}
      {activeRecipe && (
        <DeployRunnerDrawer
          recipe={activeRecipe}
          sessions={sessions}
          defaultSessionId={activeSessionId}
          aiConfig={aiConfig}
          onClose={() => setActiveRecipe(null)}
        />
      )}
    </div>
  );
};
