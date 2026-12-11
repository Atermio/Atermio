import React, { useEffect, useState, useCallback } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  X,
  Shield,
  Terminal,
  Link2,
  Server,
  Cloud,
  Copy,
  Check,
  Play,
  Plus,
  Trash2,
  RefreshCw,
  Search,
  CheckCircle2,
  Loader2,
  ExternalLink,
} from 'lucide-react';
import {
  BastionLauncherInfo,
  ExternalLaunchRequest,
  JumpServerAsset,
  JumpServerConfig,
  JumpServerTestResult,
  SavedSession,
} from '../types';
import { useI18n } from '../utils/i18n';
import {
  CLOUD_BASTION_PRESETS,
  DEFAULT_MENU_EXPECT_PRESET,
  getSavedJumpServers,
  saveJumpServers,
} from '../utils/bastionStorage';

interface BastionModalProps {
  isOpen: boolean;
  onClose: () => void;
  onLaunchExternalRequest: (req: ExternalLaunchRequest) => void;
  onCreatePresetSession?: (draft: Omit<SavedSession, 'id' | 'savedAt'>) => void;
}

type BastionTab = 'cli_guide' | 'protocols' | 'jumpserver' | 'cloud_presets';

export const BastionModal: React.FC<BastionModalProps> = ({
  isOpen,
  onClose,
  onLaunchExternalRequest,
  onCreatePresetSession,
}) => {
  const { t, lang } = useI18n();
  const [activeTab, setActiveTab] = useState<BastionTab>('cli_guide');
  const [launcherInfo, setLauncherInfo] = useState<BastionLauncherInfo | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);

  // CLI / URI interactive test input
  const [testInput, setTestInput] = useState('');
  const [parsedPreview, setParsedPreview] = useState<ExternalLaunchRequest | null>(null);

  // JumpServer state
  const [jmsConfigs, setJmsConfigs] = useState<JumpServerConfig[]>(() => getSavedJumpServers());
  const [selectedJmsId, setSelectedJmsId] = useState<string>('');
  const [showAddJms, setShowAddJms] = useState(false);
  const [jmsName, setJmsName] = useState('');
  const [jmsUrl, setJmsUrl] = useState('');
  const [jmsToken, setJmsToken] = useState('');
  const [jmsOrgId, setJmsOrgId] = useState('');
  const [jmsGwPort, setJmsGwPort] = useState('2222');
  const [jmsInsecure, setJmsInsecure] = useState(false);

  const [jmsAssets, setJmsAssets] = useState<JumpServerAsset[]>([]);
  const [jmsSearch, setJmsSearch] = useState('');
  const [jmsBusy, setJmsBusy] = useState(false);
  const [selectedAccounts, setSelectedAccounts] = useState<Record<string, string>>({});
  const [selectedProtocols, setSelectedProtocols] = useState<Record<string, string>>({});

  const loadLauncherInfo = useCallback(async () => {
    try {
      const info = await invoke<BastionLauncherInfo>('bastion_get_launcher_info');
      setLauncherInfo(info);
    } catch (err) {
      console.error('Failed loading bastion launcher info:', err);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setBanner(null);
    void loadLauncherInfo();
    const list = getSavedJumpServers();
    setJmsConfigs(list);
    if (list.length > 0 && !selectedJmsId) {
      setSelectedJmsId(list[0].id);
    }
  }, [isOpen, loadLauncherInfo, selectedJmsId]);

  if (!isOpen) return null;

  const copyText = (key: string, text: string) => {
    navigator.clipboard.writeText(text).then(() => {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    });
  };

  const handleToggleProtocol = async (scheme: string, currentlyRegistered: boolean) => {
    setBanner(null);
    try {
      await invoke(
        currentlyRegistered ? 'bastion_unregister_protocol' : 'bastion_register_protocol',
        { scheme }
      );
      await loadLauncherInfo();
      setBanner({
        type: 'ok',
        msg: currentlyRegistered
          ? `${scheme}:// ${t('bastion_proto_unregistered')}`
          : `${scheme}:// ${t('bastion_proto_registered')}`,
      });
    } catch (err: unknown) {
      setBanner({ type: 'err', msg: String(err) });
    }
  };

  const handleParseTest = async () => {
    if (!testInput.trim()) return;
    setBanner(null);
    try {
      const req = await invoke<ExternalLaunchRequest>('bastion_parse_external_input', {
        input: testInput.trim(),
      });
      setParsedPreview(req);
      setBanner({ type: 'ok', msg: t('bastion_parse_success') });
    } catch (err: unknown) {
      setParsedPreview(null);
      setBanner({ type: 'err', msg: String(err) });
    }
  };

  const selectedJms = jmsConfigs.find((c) => c.id === selectedJmsId) || null;

  const handleSaveJms = (e: React.FormEvent) => {
    e.preventDefault();
    if (!jmsUrl.trim() || !jmsToken.trim()) return;
    const item: JumpServerConfig = {
      id: `jms-${Date.now()}`,
      name: jmsName.trim() || jmsUrl.trim(),
      baseUrl: jmsUrl.trim(),
      token: jmsToken.trim(),
      orgId: jmsOrgId.trim(),
      sshGatewayPort: Number(jmsGwPort) || 2222,
      insecureTls: jmsInsecure,
    };
    const next = [...jmsConfigs, item];
    saveJumpServers(next);
    setJmsConfigs(next);
    setSelectedJmsId(item.id);
    setJmsName('');
    setJmsUrl('');
    setJmsToken('');
    setJmsOrgId('');
    setShowAddJms(false);
    setBanner({ type: 'ok', msg: t('bastion_jms_saved') });
  };

  const handleDeleteJms = (id: string) => {
    const next = jmsConfigs.filter((c) => c.id !== id);
    saveJumpServers(next);
    setJmsConfigs(next);
    if (selectedJmsId === id) {
      setSelectedJmsId(next[0]?.id || '');
      setJmsAssets([]);
    }
  };

  const handleTestJms = async () => {
    if (!selectedJms) return;
    setJmsBusy(true);
    setBanner(null);
    try {
      const res = await invoke<JumpServerTestResult>('bastion_jumpserver_test', {
        config: selectedJms,
      });
      setBanner({ type: 'ok', msg: res.message });
    } catch (err: unknown) {
      setBanner({ type: 'err', msg: String(err) });
    } finally {
      setJmsBusy(false);
    }
  };

  const handleFetchJmsAssets = async () => {
    if (!selectedJms) return;
    setJmsBusy(true);
    setBanner(null);
    try {
      const list = await invoke<JumpServerAsset[]>('bastion_jumpserver_list_assets', {
        config: selectedJms,
        search: jmsSearch.trim() || null,
      });
      setJmsAssets(list);
      const accountDefaults: Record<string, string> = {};
      const protocolDefaults: Record<string, string> = {};
      for (const a of list) {
        if (a.accounts.length > 0) {
          accountDefaults[a.id] = a.accounts[0].alias || a.accounts[0].username;
        }
        if (a.protocols.length > 0) {
          protocolDefaults[a.id] = a.protocols[0];
        }
      }
      setSelectedAccounts((prev) => ({ ...accountDefaults, ...prev }));
      setSelectedProtocols((prev) => ({ ...protocolDefaults, ...prev }));
    } catch (err: unknown) {
      setBanner({ type: 'err', msg: String(err) });
    } finally {
      setJmsBusy(false);
    }
  };

  const handleConnectJmsAsset = async (asset: JumpServerAsset) => {
    if (!selectedJms) return;
    const account =
      selectedAccounts[asset.id] ||
      asset.accounts[0]?.alias ||
      asset.accounts[0]?.username ||
      '';
    const matchedAcc = asset.accounts.find(
      (a) => (a.alias || a.username) === account || a.username === account
    );
    const accountLabel =
      matchedAcc?.username || matchedAcc?.name || (account.length === 36 && account.includes('-') ? '' : account);
    const protocol =
      selectedProtocols[asset.id] ||
      asset.protocols[0] ||
      'ssh';
    setJmsBusy(true);
    setBanner(null);
    try {
      const req = await invoke<ExternalLaunchRequest>('bastion_jumpserver_connect_token', {
        config: selectedJms,
        assetId: asset.id,
        assetName: asset.name,
        account,
        protocol,
        orgId: asset.orgId || null,
        accountLabel: accountLabel || null,
      });
      onLaunchExternalRequest({
        ...req,
        jumpServerMeta: {
          configId: selectedJms.id,
          assetId: asset.id,
          assetName: asset.name,
          account,
          accountLabel: accountLabel || undefined,
          orgId: asset.orgId || undefined,
          protocols: asset.protocols,
        },
      });
      onClose();
    } catch (err: unknown) {
      setBanner({ type: 'err', msg: String(err) });
    } finally {
      setJmsBusy(false);
    }
  };

  const tabs: { id: BastionTab; label: string; icon: React.ReactNode }[] = [
    { id: 'cli_guide', label: t('bastion_tab_cli'), icon: <Terminal className="w-4 h-4" /> },
    { id: 'protocols', label: t('bastion_tab_protocols'), icon: <Link2 className="w-4 h-4" /> },
    { id: 'jumpserver', label: t('bastion_tab_jumpserver'), icon: <Server className="w-4 h-4" /> },
    { id: 'cloud_presets', label: t('bastion_tab_presets'), icon: <Cloud className="w-4 h-4" /> },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-md p-3 md:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-4xl max-h-[88vh] flex flex-col md:flex-row rounded-2xl border border-slate-800/90 bg-[#0c1220] text-slate-100 shadow-2xl overflow-hidden">
        {/* Left Sidebar */}
        <div className="w-full md:w-56 flex-shrink-0 border-b md:border-b-0 md:border-r border-slate-800/80 bg-slate-950/60 p-3 md:p-4 flex md:flex-col gap-1.5 overflow-x-auto">
          <div className="hidden md:flex items-center gap-2.5 px-2 py-2 mb-2">
            <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-indigo-500 to-sky-500 flex items-center justify-center shadow-lg shadow-indigo-500/20">
              <Shield className="w-4 h-4 text-white" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-white truncate">{t('bastion_title')}</h2>
              <p className="text-[11px] text-slate-400 truncate">{t('bastion_subtitle_short')}</p>
            </div>
          </div>

          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setActiveTab(tab.id);
                setBanner(null);
              }}
              className={`flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-medium whitespace-nowrap transition-all cursor-pointer ${
                activeTab === tab.id
                  ? 'bg-indigo-600/20 text-indigo-300 border border-indigo-500/40'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
              }`}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          ))}
        </div>

        {/* Right Detail Content */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0">
          <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-white">
                {tabs.find((x) => x.id === activeTab)?.label}
              </h3>
              <p className="text-[11px] text-slate-400 mt-0.5 truncate">{t('bastion_header_desc')}</p>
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

          <div className="flex-1 overflow-y-auto p-5 space-y-4">
            {/* TAB 1: CLI GUIDE (安恒明御堡垒机 / 齐治 / SecureCRT / Xshell / PuTTY) */}
            {activeTab === 'cli_guide' && launcherInfo && (
              <>
                <div className="p-4 rounded-2xl border border-indigo-500/30 bg-indigo-500/5 space-y-2.5">
                  <div className="text-xs font-semibold text-indigo-300">
                    {t('bastion_das_guide_title')}
                  </div>
                  <p className="text-xs text-slate-300 leading-relaxed">
                    {t('bastion_das_guide_desc')}
                  </p>
                  <div className="flex items-center gap-2 bg-slate-950/90 border border-slate-800 rounded-xl px-3 py-2">
                    <code className="flex-1 text-[11px] font-mono text-sky-300 truncate">
                      {launcherInfo.executablePath}
                    </code>
                    <button
                      type="button"
                      onClick={() => copyText('exe', launcherInfo.executablePath)}
                      className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 flex items-center gap-1 cursor-pointer flex-shrink-0"
                    >
                      {copiedKey === 'exe' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      {t('copy')}
                    </button>
                  </div>
                </div>

                {/* Compatible Templates */}
                <div className="space-y-2.5">
                  {[
                    {
                      key: 'scrt',
                      title: t('bastion_tpl_securecrt'),
                      cmd: launcherInfo.securecrtTemplate,
                    },
                    {
                      key: 'xshell',
                      title: t('bastion_tpl_xshell'),
                      cmd: launcherInfo.xshellTemplate,
                    },
                    {
                      key: 'putty',
                      title: t('bastion_tpl_putty'),
                      cmd: launcherInfo.puttyTemplate,
                    },
                  ].map((tpl) => (
                    <div
                      key={tpl.key}
                      className="p-3 rounded-xl border border-slate-800 bg-slate-900/50 space-y-1.5"
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-slate-200">{tpl.title}</span>
                        <button
                          type="button"
                          onClick={() => copyText(tpl.key, tpl.cmd)}
                          className="px-2 py-0.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-300 flex items-center gap-1 cursor-pointer"
                        >
                          {copiedKey === tpl.key ? (
                            <Check className="w-3 h-3 text-emerald-400" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                          {t('copy')}
                        </button>
                      </div>
                      <pre className="text-[11px] font-mono text-slate-400 bg-slate-950/70 rounded-lg px-2.5 py-1.5 overflow-x-auto">
                        {tpl.cmd}
                      </pre>
                    </div>
                  ))}
                </div>

                {/* Interactive Launch Parser & Tester */}
                <div className="p-4 rounded-2xl border border-slate-800 bg-slate-900/40 space-y-2.5">
                  <div className="text-xs font-semibold text-white">{t('bastion_tester_title')}</div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={testInput}
                      onChange={(e) => setTestInput(e.target.value)}
                      placeholder="/T /SSH2 /L ops /PASSWORD secret /P 2222 10.0.0.10  or  jms://..."
                      className="flex-1 px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                    />
                    <button
                      type="button"
                      onClick={() => void handleParseTest()}
                      className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 cursor-pointer"
                    >
                      {t('bastion_test_parse_btn')}
                    </button>
                  </div>
                  {parsedPreview && (
                    <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="font-mono text-emerald-200">
                        [{parsedPreview.source}] {parsedPreview.protocol.toUpperCase()} →{' '}
                        {parsedPreview.user ? `${parsedPreview.user}@` : ''}
                        {parsedPreview.host}:{parsedPreview.port}
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          onLaunchExternalRequest(parsedPreview);
                          onClose();
                        }}
                        className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-medium flex items-center gap-1 cursor-pointer"
                      >
                        <Play className="w-3 h-3" />
                        {t('bastion_launch_now')}
                      </button>
                    </div>
                  )}
                </div>
              </>
            )}

            {/* TAB 2: OS PROTOCOL REGISTRATION */}
            {activeTab === 'protocols' && launcherInfo && (
              <div className="space-y-3">
                <p className="text-xs text-slate-400">{t('bastion_proto_desc')}</p>
                {launcherInfo.protocols.map((p) => (
                  <div
                    key={p.scheme}
                    className="p-4 rounded-2xl border border-slate-800 bg-slate-900/50 flex items-center justify-between gap-4"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <code className="text-sm font-mono font-bold text-sky-300">{p.scheme}://</code>
                        {p.registered && (
                          <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[10px] flex items-center gap-1">
                            <CheckCircle2 className="w-3 h-3" />
                            {t('bastion_proto_active')}
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-slate-400 mt-1">
                        {p.scheme === 'jms' || p.scheme === 'jms2'
                          ? t('bastion_proto_jms_desc')
                          : p.scheme === 'sftp'
                          ? t('bastion_proto_sftp_desc')
                          : p.scheme === 'aiterminal'
                          ? t('bastion_proto_aiterminal_desc')
                          : t('bastion_proto_generic_desc')}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={!p.supported}
                      onClick={() => void handleToggleProtocol(p.scheme, p.registered)}
                      className={`px-3.5 py-1.5 rounded-xl text-xs font-medium cursor-pointer flex-shrink-0 disabled:opacity-40 ${
                        p.registered
                          ? 'bg-slate-800 hover:bg-rose-500/20 text-slate-300 hover:text-rose-300 border border-slate-700'
                          : 'bg-indigo-600 hover:bg-indigo-500 text-white'
                      }`}
                    >
                      {p.registered ? t('bastion_proto_unregister') : t('bastion_proto_register')}
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* TAB 3: JUMPSERVER API CONNECTOR */}
            {activeTab === 'jumpserver' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 flex-1 min-w-[200px]">
                    <select
                      value={selectedJmsId}
                      onChange={(e) => {
                        setSelectedJmsId(e.target.value);
                        setJmsAssets([]);
                      }}
                      className="flex-1 px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-slate-200"
                    >
                      {jmsConfigs.length === 0 && (
                        <option value="">{t('bastion_jms_none')}</option>
                      )}
                      {jmsConfigs.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name} ({c.baseUrl})
                        </option>
                      ))}
                    </select>
                    {selectedJms && (
                      <button
                        type="button"
                        onClick={() => handleDeleteJms(selectedJms.id)}
                        className="p-1.5 rounded-xl bg-slate-900 border border-slate-800 text-slate-400 hover:text-rose-400 cursor-pointer"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {selectedJms && (
                      <>
                        <button
                          type="button"
                          disabled={jmsBusy}
                          onClick={() => void handleTestJms()}
                          className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 cursor-pointer"
                        >
                          {t('test_connection')}
                        </button>
                        <button
                          type="button"
                          disabled={jmsBusy}
                          onClick={() => void handleFetchJmsAssets()}
                          className="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                        >
                          {jmsBusy ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <RefreshCw className="w-3.5 h-3.5" />
                          )}
                          {t('bastion_jms_fetch_assets')}
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowAddJms((v) => !v)}
                      className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-sky-300 flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      {t('bastion_jms_add_site')}
                    </button>
                  </div>
                </div>

                {showAddJms && (
                  <form
                    onSubmit={handleSaveJms}
                    className="p-4 rounded-2xl border border-indigo-500/30 bg-slate-900/60 grid grid-cols-1 sm:grid-cols-2 gap-3"
                  >
                    <input
                      type="text"
                      value={jmsName}
                      onChange={(e) => setJmsName(e.target.value)}
                      placeholder={t('bastion_jms_name_placeholder')}
                      className="px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                    />
                    <input
                      type="url"
                      required
                      value={jmsUrl}
                      onChange={(e) => setJmsUrl(e.target.value)}
                      placeholder="https://jumpserver.corp.com"
                      className="px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                    />
                    <input
                      type="password"
                      required
                      value={jmsToken}
                      onChange={(e) => setJmsToken(e.target.value)}
                      placeholder="Private Token / Bearer Token"
                      className="px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white"
                    />
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={jmsOrgId}
                        onChange={(e) => setJmsOrgId(e.target.value)}
                        placeholder="Org ID (optional)"
                        className="flex-1 px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                      />
                      <input
                        type="number"
                        value={jmsGwPort}
                        onChange={(e) => setJmsGwPort(e.target.value)}
                        placeholder="2222"
                        className="w-24 px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white"
                      />
                    </div>
                    <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={jmsInsecure}
                        onChange={(e) => setJmsInsecure(e.target.checked)}
                        className="rounded text-indigo-600"
                      />
                      <span>{t('bastion_jms_insecure_tls')}</span>
                    </label>
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setShowAddJms(false)}
                        className="px-3 py-1.5 rounded-xl bg-slate-800 text-xs text-slate-300 cursor-pointer"
                      >
                        {t('cancel')}
                      </button>
                      <button
                        type="submit"
                        className="px-4 py-1.5 rounded-xl bg-indigo-600 text-white text-xs font-medium cursor-pointer"
                      >
                        {t('save')}
                      </button>
                    </div>
                  </form>
                )}

                {selectedJms && (
                  <div className="space-y-2.5">
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={jmsSearch}
                        onChange={(e) => setJmsSearch(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleFetchJmsAssets();
                        }}
                        placeholder={t('bastion_jms_search_placeholder')}
                        className="w-full pl-8 pr-3 py-1.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-slate-200"
                      />
                    </div>

                    {jmsAssets.length === 0 ? (
                      <div className="py-10 text-center border border-dashed border-slate-800 rounded-2xl text-xs text-slate-500">
                        {t('bastion_jms_assets_empty')}
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {jmsAssets.map((asset) => (
                          <div
                            key={asset.id}
                            className="p-3 rounded-xl border border-slate-800 bg-slate-900/50 hover:border-indigo-500/40 flex flex-wrap items-center justify-between gap-3"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="text-xs font-semibold text-white truncate flex items-center gap-1.5 flex-wrap">
                                <span className="truncate">{asset.name}</span>
                                <span className="font-mono text-sky-400 font-normal">
                                  ({asset.address})
                                </span>
                                {asset.protocols.map((proto) => {
                                  const pLow = proto.toLowerCase();
                                  const badgeCls =
                                    pLow === 'rdp'
                                      ? 'bg-sky-500/15 text-sky-300 border-sky-500/35'
                                      : pLow === 'telnet'
                                      ? 'bg-amber-500/15 text-amber-300 border-amber-500/35'
                                      : pLow === 'vnc'
                                      ? 'bg-purple-500/15 text-purple-300 border-purple-500/35'
                                      : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35';
                                  return (
                                    <span
                                      key={proto}
                                      className={`px-1.5 py-0.2 rounded text-[10px] font-mono uppercase border ${badgeCls}`}
                                    >
                                      {proto}
                                    </span>
                                  );
                                })}
                              </div>
                              <div className="text-[11px] text-slate-400 mt-0.5 truncate">
                                {asset.platform}
                                {asset.comment ? ` · ${asset.comment}` : ''}
                                {asset.accounts.length === 0 ? ` · ${t('bastion_jms_no_account_hint')}` : ''}
                              </div>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              {asset.protocols.length > 1 && (
                                <select
                                  value={selectedProtocols[asset.id] || asset.protocols[0]}
                                  onChange={(e) =>
                                    setSelectedProtocols((prev) => ({
                                      ...prev,
                                      [asset.id]: e.target.value,
                                    }))
                                  }
                                  title={t('bastion_jms_protocol_label')}
                                  className="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-xs font-mono uppercase text-slate-200"
                                >
                                  {asset.protocols.map((proto) => (
                                    <option key={proto} value={proto}>
                                      {proto.toUpperCase()}
                                    </option>
                                  ))}
                                </select>
                              )}
                              {asset.accounts.length > 0 && (
                                <select
                                  value={
                                    selectedAccounts[asset.id] ||
                                    asset.accounts[0].alias ||
                                    asset.accounts[0].username
                                  }
                                  onChange={(e) =>
                                    setSelectedAccounts((prev) => ({
                                      ...prev,
                                      [asset.id]: e.target.value,
                                    }))
                                  }
                                  className="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-200 max-w-[180px]"
                                >
                                  {asset.accounts.map((acc) => {
                                    const val = acc.alias || acc.username;
                                    const label =
                                      acc.name && acc.name !== acc.username
                                        ? `${acc.name} (${acc.username})`
                                        : acc.username || val;
                                    return (
                                      <option key={`${acc.id}-${val}`} value={val}>
                                        {label}
                                      </option>
                                    );
                                  })}
                                </select>
                              )}
                              <button
                                type="button"
                                disabled={jmsBusy}
                                onClick={() => void handleConnectJmsAsset(asset)}
                                className="px-3 py-1 rounded-lg bg-gradient-to-r from-indigo-500 to-sky-500 hover:from-indigo-400 hover:to-sky-400 text-white text-xs font-medium flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
                              >
                                <ExternalLink className="w-3 h-3 shrink-0" />
                                {t('bastion_connect_btn')}
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* TAB 4: CLOUD NATIVE & MENU EXPECT PRESETS */}
            {activeTab === 'cloud_presets' && (
              <div className="space-y-3">
                <p className="text-xs text-slate-400">{t('bastion_presets_desc')}</p>
                {CLOUD_BASTION_PRESETS.map((preset) => (
                  <div
                    key={preset.id}
                    className="p-4 rounded-2xl border border-slate-800 bg-slate-900/50 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-xs font-semibold text-white">
                          {lang === 'zh-CN' ? preset.nameZh : preset.name}
                        </div>
                        <p className="text-[11px] text-slate-400 mt-0.5">
                          {lang === 'zh-CN' ? preset.descriptionZh : preset.description}
                        </p>
                      </div>
                      {onCreatePresetSession && (
                        <button
                          type="button"
                          onClick={() => {
                            onCreatePresetSession({
                              name: lang === 'zh-CN' ? preset.nameZh : preset.name,
                              type: 'ssh',
                              groupId: 'default',
                              host: preset.exampleHost,
                              port: preset.defaultPort,
                              user: preset.defaultUser,
                              proxyCommand: preset.proxyCommandTemplate || undefined,
                              defaultMode: 'agent',
                            });
                            onClose();
                          }}
                          className="px-3 py-1.5 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/40 text-indigo-300 text-xs font-medium flex-shrink-0 cursor-pointer"
                        >
                          {t('bastion_use_preset_btn')}
                        </button>
                      )}
                    </div>
                    {preset.proxyCommandTemplate && (
                      <pre className="text-[11px] font-mono text-sky-300/90 bg-slate-950/70 rounded-lg px-2.5 py-1.5 overflow-x-auto">
                        ProxyCommand {preset.proxyCommandTemplate}
                      </pre>
                    )}
                  </div>
                ))}

                {/* Interactive Menu Bastion Expect Template */}
                <div className="p-4 rounded-2xl border border-amber-500/30 bg-amber-500/5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="text-xs font-semibold text-amber-300">
                        {t('bastion_menu_expect_title')}
                      </div>
                      <p className="text-[11px] text-slate-400 mt-0.5">
                        {t('bastion_menu_expect_desc')}
                      </p>
                    </div>
                    {onCreatePresetSession && (
                      <button
                        type="button"
                        onClick={() => {
                          onCreatePresetSession({
                            name: t('bastion_menu_expect_title'),
                            type: 'ssh',
                            groupId: 'default',
                            host: 'bastion.internal.local',
                            port: 2222,
                            user: 'ops',
                            defaultMode: 'native',
                            bastionExpectSteps: DEFAULT_MENU_EXPECT_PRESET,
                          });
                          onClose();
                        }}
                        className="px-3 py-1.5 rounded-xl bg-amber-600/20 hover:bg-amber-600/35 border border-amber-500/40 text-amber-300 text-xs font-medium flex-shrink-0 cursor-pointer"
                      >
                        {t('bastion_use_preset_btn')}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
