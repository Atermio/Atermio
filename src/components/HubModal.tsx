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
} from 'lucide-react';
import {
  AiConfig,
  HubDeployRecipe,
  HubKbPack,
  HubMcpItem,
  HubRegistrySource,
  HubSkillItem,
  LocalRuntimeInfo,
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
  getHubInstalledRecords,
  getHubSources,
  markHubItemInstalled,
  saveHubSources,
  unmarkHubItemInstalled,
} from '../utils/hubStorage';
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
}) => {
  const { t, lang } = useI18n();
  const [section, setSection] = useState<HubSection>(initialSection);
  const [search, setSearch] = useState('');
  const [scopeFilter, setScopeFilter] = useState<string>('all');
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);

  const [sources, setSources] = useState<HubRegistrySource[]>(() => getHubSources());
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
        [...BUILTIN_HUB_SKILLS, ...remoteSkills],
        [...BUILTIN_HUB_MCPS, ...remoteMcps],
        [...BUILTIN_HUB_KB_PACKS, ...remoteKbs]
      ).then(setInstalledIds);
      invoke<LocalRuntimeInfo[]>('hub_check_local_runtimes')
        .then(setRuntimes)
        .catch(ignoreNonFatal('HubModal'));
    }
  }, [isOpen, initialSection, remoteSkills, remoteMcps, remoteKbs]);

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

  const allSkills = useMemo(() => [...BUILTIN_HUB_SKILLS, ...remoteSkills], [remoteSkills]);
  const allMcps = useMemo(() => [...BUILTIN_HUB_MCPS, ...remoteMcps], [remoteMcps]);
  const allRecipes = useMemo(() => [...BUILTIN_DEPLOY_RECIPES, ...remoteRecipes], [remoteRecipes]);
  const allKbs = useMemo(() => [...BUILTIN_HUB_KB_PACKS, ...remoteKbs], [remoteKbs]);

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

  const handleConfirmInstallMcp = (e: React.FormEvent) => {
    e.preventDefault();
    if (!configuringMcp) return;
    const item = configuringMcp;
    const resolvedArgs = item.args.map((arg) => {
      let out = arg;
      for (const f of item.envFields) {
        out = out.split(`{{${f.key}}}`).join((mcpEnvValues[f.key] || '').trim());
      }
      return out;
    });
    const env: Record<string, string> = {};
    for (const f of item.envFields) {
      const val = (mcpEnvValues[f.key] || '').trim();
      // Only put into env if it wasn't solely an arg placeholder, or always pass env for keys like GITHUB_PERSONAL_ACCESS_TOKEN
      if (val && !item.args.some((a) => a.includes(`{{${f.key}}}`))) {
        env[f.key] = val;
      }
    }

    const existing = getSavedMcpServers().filter((m) => m.id !== item.id);
    saveMcpServers([
      ...existing,
      {
        id: item.id,
        name: lang === 'zh-CN' ? item.nameZh : item.name,
        transport: item.transport,
        command: item.command || '',
        args: resolvedArgs,
        env,
        url: item.url || '',
        headers: {},
        enabled: true,
      },
    ]);
    markHubItemInstalled(item.id, 'mcp', item.version);
    refreshInstalled();
    setConfiguringMcp(null);
    setMcpEnvValues({});
    setBanner({
      type: 'ok',
      msg: `${t('hub_installed_ok')}: ${lang === 'zh-CN' ? item.nameZh : item.name}`,
    });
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
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-md p-3 md:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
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
                              <code className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 font-mono">
                                {sk.slashCommand}
                              </code>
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
                            <button
                              type="button"
                              onClick={() => handleInstallSkill(sk)}
                              className="w-full py-1.5 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/40 text-indigo-300 text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer"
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
              </>
            )}

            {/* SKILLS MARKETPLACE */}
            {section === 'skills' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {filteredSkills.map((sk) => {
                  const isInst = installedIds.has(`skill:${sk.id}`);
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
                          {renderTrustBadge(sk.trust)}
                        </div>
                        <div className="flex items-center gap-2 text-[10px]">
                          <code className="px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 font-mono">
                            {sk.slashCommand}
                          </code>
                          <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                            {sk.scope}
                          </span>
                          <span className="text-slate-500">v{sk.version}</span>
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
                        <button
                          type="button"
                          onClick={() => handleInstallSkill(sk)}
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
            )}

            {/* MCP TOOLS MARKETPLACE */}
            {section === 'mcp' && (
              <div className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {filteredMcps.map((m) => {
                    const isInst = installedIds.has(`mcp:${m.id}`);
                    const rtInfo = runtimeMap.get(m.runtime);
                    const rtMissing = m.runtime !== 'http' && rtInfo && !rtInfo.available;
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
                            {renderTrustBadge(m.trust)}
                          </div>
                          <div className="flex items-center gap-1.5 text-[10px]">
                            <span className="px-1.5 py-0.5 rounded bg-slate-800 text-sky-300 font-mono">
                              {m.runtime}
                            </span>
                            <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                              {m.category}
                            </span>
                            {rtMissing && (
                              <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300">
                                {t('hub_runtime_missing')}: {m.runtime}
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-slate-400">
                            {lang === 'zh-CN' ? m.descriptionZh : m.description}
                          </p>
                        </div>
                        {isInst ? (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setConfiguringMcp(m);
                                setMcpEnvValues({});
                              }}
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
                            onClick={() => {
                              setConfiguringMcp(m);
                              setMcpEnvValues({});
                            }}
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
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {filteredRecipes.map((r) => (
                  <div
                    key={r.id}
                    className="p-4 rounded-2xl border border-slate-800 bg-slate-900/50 hover:border-emerald-500/40 flex flex-col justify-between gap-3"
                  >
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-white truncate">
                          {lang === 'zh-CN' ? r.nameZh : r.name}
                        </span>
                        {renderTrustBadge(r.trust)}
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
                      </div>
                      <p className="text-[11px] text-slate-400">
                        {lang === 'zh-CN' ? r.descriptionZh : r.description}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setActiveRecipe(r)}
                      className="w-full py-1.5 rounded-xl bg-gradient-to-r from-indigo-500 to-sky-500 text-white text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer hover:opacity-95"
                    >
                      <Rocket className="w-3.5 h-3.5" />
                      {t('hub_deploy_btn')}
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* KB RUNBOOK PACKS */}
            {section === 'kb' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {filteredKbs.map((pack) => {
                  const isInst = installedIds.has(`kb:${pack.id}`);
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
                          {renderTrustBadge(pack.trust)}
                        </div>
                        <code className="text-[10px] text-amber-300 font-mono">{pack.filename}</code>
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
        <div
          className={`fixed inset-0 ${Z_LAYER.POPOVER} flex items-center justify-center bg-black/75 backdrop-blur-sm p-4`}
          onClick={(e) => {
            if (e.target === e.currentTarget) setConfiguringMcp(null);
          }}
        >
          <form
            onSubmit={handleConfirmInstallMcp}
            className="w-full max-w-lg p-5 rounded-2xl border border-indigo-500/50 bg-[#0c1220] shadow-2xl space-y-3.5"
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
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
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
          </form>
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
