import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  X,
  KeyRound,
  ShieldCheck,
  ShieldAlert,
  Lock,
  Unlock,
  Plus,
  QrCode,
  Copy,
  Check,
  Send,
  Trash2,
  Eye,
  EyeOff,
  Search,
  RefreshCw,
  Upload,
  FileKey2,
  Edit2,
} from 'lucide-react';
import {
  ManagedSshKeySummary,
  OtpAlgorithm,
  OtpKind,
  ParsedOtpDraft,
  TotpEntrySummary,
  TotpLiveCode,
  VaultStatus,
} from '../types';
import { useI18n } from '../utils/i18n';
import {
  deleteManagedSshKey,
  deleteTotpEntry,
  disableVaultMasterPassword,
  fetchVaultStatus,
  generateAllTotpCodes,
  incrementHotpCounter,
  listManagedSshKeys,
  listTotpEntries,
  lockVault,
  parseTotpUri,
  previewTotpSecret,
  saveManagedSshKey,
  saveTotpEntry,
  setVaultMasterPassword,
  unlockVault,
} from '../utils/vault';
import { decodeQrFromImageBlob } from '../utils/totpDetector';
import { getErrorMessage } from '../utils/errorHandling';

interface TotpVaultModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialTab?: 'tokens' | 'keys' | 'security';
  onSendCodeToActiveTerminal?: (code: string) => void;
}

export const TotpVaultModal: React.FC<TotpVaultModalProps> = ({
  isOpen,
  onClose,
  initialTab = 'tokens',
  onSendCodeToActiveTerminal,
}) => {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<'tokens' | 'keys' | 'security'>(initialTab);
  const [vaultStatus, setVaultStatus] = useState<VaultStatus | null>(null);
  const [entries, setEntries] = useState<TotpEntrySummary[]>([]);
  const [liveCodes, setLiveCodes] = useState<Record<string, TotpLiveCode>>({});
  const [managedKeys, setManagedKeys] = useState<ManagedSshKeySummary[]>([]);

  const [search, setSearch] = useState('');
  const [revealCodes, setRevealCodes] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);

  // Add / Edit 2FA state
  const [showAddForm, setShowAddForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formLabel, setFormLabel] = useState('');
  const [formIssuer, setFormIssuer] = useState('');
  const [formAccount, setFormAccount] = useState('');
  const [formGroup, setFormGroup] = useState('');
  const [formSecret, setFormSecret] = useState('');
  const [formKind, setFormKind] = useState<OtpKind>('totp');
  const [formAlgo, setFormAlgo] = useState<OtpAlgorithm>('SHA1');
  const [formDigits, setFormDigits] = useState<number>(6);
  const [formPeriod, setFormPeriod] = useState<number>(30);

  // URI / QR / Direct 2FA Secret import state
  const [importMode, setImportMode] = useState<'secret' | 'batch' | 'qr'>('secret');
  const [showFormSecret, setShowFormSecret] = useState(true);
  const [previewLive, setPreviewLive] = useState<TotpLiveCode | null>(null);
  const [uriInput, setUriInput] = useState('');
  const [parsedDrafts, setParsedDrafts] = useState<ParsedOtpDraft[]>([]);
  const qrFileInputRef = useRef<HTMLInputElement>(null);

  // Live 6-digit preview whenever user types/pastes a Base32 2FA secret key
  useEffect(() => {
    if (!showAddForm || !formSecret.trim()) {
      setPreviewLive(null);
      return;
    }
    let cancelled = false;
    const runPreview = () => {
      previewTotpSecret({
        secret: formSecret.trim(),
        kind: formKind,
        algorithm: formAlgo,
        digits: formDigits,
        period: formPeriod,
      })
        .then((res) => {
          if (!cancelled) setPreviewLive(res);
        })
        .catch(() => {
          if (!cancelled) setPreviewLive(null);
        });
    };
    runPreview();
    const timer = setInterval(runPreview, 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [showAddForm, formSecret, formKind, formAlgo, formDigits, formPeriod]);

  // Managed SSH Key form
  const [showKeyForm, setShowKeyForm] = useState(false);
  const [keyName, setKeyName] = useState('');
  const [keyPem, setKeyPem] = useState('');
  const [keyPass, setKeyPass] = useState('');

  // Vault Master Password controls
  const [unlockPass, setUnlockPass] = useState('');
  const [newMasterPass, setNewMasterPass] = useState('');
  const [confirmMasterPass, setConfirmMasterPass] = useState('');
  const [autoLockMins, setAutoLockMins] = useState(15);

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
      setBanner(null);
    }
  }, [isOpen, initialTab]);

  const refreshAll = useCallback(async () => {
    const st = await fetchVaultStatus();
    setVaultStatus(st);
    const [list, keys] = await Promise.all([listTotpEntries(), listManagedSshKeys()]);
    setEntries(list);
    setManagedKeys(keys);
    if (st.unlocked && list.length > 0) {
      const codes = await generateAllTotpCodes();
      const map: Record<string, TotpLiveCode> = {};
      for (const c of codes) map[c.id] = c;
      setLiveCodes(map);
    } else {
      setLiveCodes({});
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    void refreshAll();
  }, [isOpen, refreshAll]);

  // 1-second live TOTP countdown refresh
  useEffect(() => {
    if (!isOpen || activeTab !== 'tokens' || !vaultStatus?.unlocked || entries.length === 0) return;
    const timer = setInterval(async () => {
      const codes = await generateAllTotpCodes();
      const map: Record<string, TotpLiveCode> = {};
      for (const c of codes) map[c.id] = c;
      setLiveCodes(map);
    }, 1000);
    return () => clearInterval(timer);
  }, [isOpen, activeTab, vaultStatus?.unlocked, entries.length]);

  // Support Ctrl+V pasting QR code image directly while modal is open
  useEffect(() => {
    if (!isOpen || activeTab !== 'tokens') return;
    const handlePaste = async (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        if (items[i].type.startsWith('image/')) {
          const blob = items[i].getAsFile();
          if (blob) {
            e.preventDefault();
            try {
              const decodedText = await decodeQrFromImageBlob(blob);
              setShowAddForm(true);
              setUriInput(decodedText);
              const drafts = await parseTotpUri(decodedText);
              setParsedDrafts(drafts);
              setBanner({ type: 'ok', msg: `${t('totp_qr_parsed')} (${drafts.length})` });
            } catch (err: unknown) {
              setBanner({ type: 'err', msg: getErrorMessage(err) });
            }
          }
          break;
        }
      }
    };
    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [isOpen, activeTab, t]);

  if (!isOpen) return null;

  const resetAddForm = () => {
    setEditingId(null);
    setFormLabel('');
    setFormIssuer('');
    setFormAccount('');
    setFormGroup('');
    setFormSecret('');
    setFormKind('totp');
    setFormAlgo('SHA1');
    setFormDigits(6);
    setFormPeriod(30);
    setUriInput('');
    setParsedDrafts([]);
  };

  const handleSaveTotp = async (e: React.FormEvent) => {
    e.preventDefault();
    setBanner(null);
    try {
      await saveTotpEntry({
        id: editingId,
        label: formLabel.trim() || formIssuer.trim() || formAccount.trim(),
        issuer: formIssuer.trim(),
        account: formAccount.trim(),
        group: formGroup.trim(),
        kind: formKind,
        algorithm: formAlgo,
        digits: formDigits,
        period: formPeriod,
        secret: formSecret.trim() || undefined,
      });
      resetAddForm();
      setShowAddForm(false);
      await refreshAll();
      setBanner({ type: 'ok', msg: t('totp_saved_ok') });
    } catch (err: unknown) {
      setBanner({ type: 'err', msg: getErrorMessage(err) });
    }
  };

  const handleParseUriClick = async () => {
    if (!uriInput.trim()) return;
    setBanner(null);
    try {
      const drafts = await parseTotpUri(uriInput.trim());
      setParsedDrafts(drafts);
      if (drafts.length === 1) {
        const d = drafts[0];
        setFormLabel(d.label);
        setFormIssuer(d.issuer);
        setFormAccount(d.account);
        setFormSecret(d.secret);
        setFormKind(d.kind);
        setFormAlgo(d.algorithm);
        setFormDigits(d.digits);
        setFormPeriod(d.period);
      }
      setBanner({ type: 'ok', msg: `${t('totp_qr_parsed')} (${drafts.length})` });
    } catch (err: unknown) {
      setBanner({ type: 'err', msg: getErrorMessage(err) });
    }
  };

  const handleImportDraftsBatch = async () => {
    if (parsedDrafts.length === 0) return;
    setBanner(null);
    try {
      for (const d of parsedDrafts) {
        await saveTotpEntry({
          label: d.label,
          issuer: d.issuer,
          account: d.account,
          kind: d.kind,
          algorithm: d.algorithm,
          digits: d.digits,
          period: d.period,
          counter: d.counter,
          secret: d.secret,
        });
      }
      resetAddForm();
      setShowAddForm(false);
      await refreshAll();
      setBanner({ type: 'ok', msg: t('totp_saved_ok') });
    } catch (err: unknown) {
      setBanner({ type: 'err', msg: getErrorMessage(err) });
    }
  };

  const handleQrFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    setBanner(null);
    try {
      const text = await decodeQrFromImageBlob(file);
      setUriInput(text);
      const drafts = await parseTotpUri(text);
      setParsedDrafts(drafts);
      if (drafts.length === 1) {
        const d = drafts[0];
        setFormLabel(d.label);
        setFormIssuer(d.issuer);
        setFormAccount(d.account);
        setFormSecret(d.secret);
        setFormKind(d.kind);
        setFormAlgo(d.algorithm);
        setFormDigits(d.digits);
        setFormPeriod(d.period);
      }
      setBanner({ type: 'ok', msg: `${t('totp_qr_parsed')} (${drafts.length})` });
    } catch (err: unknown) {
      setBanner({ type: 'err', msg: getErrorMessage(err) });
    }
  };

  const handleCopyCode = (id: string, code: string) => {
    navigator.clipboard.writeText(code).then(() => {
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1800);
    });
  };

  const handleSaveKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setBanner(null);
    try {
      await saveManagedSshKey({
        name: keyName.trim(),
        privateKey: keyPem,
        passphrase: keyPass.trim() || undefined,
      });
      setKeyName('');
      setKeyPem('');
      setKeyPass('');
      setShowKeyForm(false);
      await refreshAll();
      setBanner({ type: 'ok', msg: t('vault_key_saved') });
    } catch (err: unknown) {
      setBanner({ type: 'err', msg: getErrorMessage(err) });
    }
  };

  const handleUnlockVault = async (e: React.FormEvent) => {
    e.preventDefault();
    setBanner(null);
    try {
      await unlockVault(unlockPass);
      setUnlockPass('');
      await refreshAll();
      setBanner({ type: 'ok', msg: t('vault_unlocked_ok') });
    } catch (err: unknown) {
      setBanner({ type: 'err', msg: getErrorMessage(err) });
    }
  };

  const handleEnableMasterPass = async (e: React.FormEvent) => {
    e.preventDefault();
    setBanner(null);
    if (newMasterPass.length < 6) {
      setBanner({ type: 'err', msg: t('vault_master_pass_min') });
      return;
    }
    if (newMasterPass !== confirmMasterPass) {
      setBanner({ type: 'err', msg: t('vault_master_pass_mismatch') });
      return;
    }
    try {
      await setVaultMasterPassword(newMasterPass, autoLockMins);
      setNewMasterPass('');
      setConfirmMasterPass('');
      await refreshAll();
      setBanner({ type: 'ok', msg: t('vault_master_enabled_ok') });
    } catch (err: unknown) {
      setBanner({ type: 'err', msg: getErrorMessage(err) });
    }
  };

  const filteredEntries = entries.filter((e) => {
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return (
      e.label.toLowerCase().includes(q) ||
      e.issuer.toLowerCase().includes(q) ||
      e.account.toLowerCase().includes(q) ||
      e.group.toLowerCase().includes(q)
    );
  });

  const formatOtpCode = (code: string) => {
    if (!revealCodes) return '••• •••';
    if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`;
    if (code.length === 8) return `${code.slice(0, 4)} ${code.slice(4)}`;
    return code;
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-md p-3 md:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="rr-mask w-full max-w-4xl max-h-[88vh] flex flex-col md:flex-row rounded-2xl border border-slate-800/90 bg-[#0c1220] text-slate-100 shadow-2xl overflow-hidden">
        {/* Left Navigation Column */}
        <div className="w-full md:w-56 flex-shrink-0 border-b md:border-b-0 md:border-r border-slate-800/80 bg-slate-950/60 p-3 md:p-4 flex md:flex-col gap-2">
          <div className="hidden md:flex items-center gap-2.5 px-2 py-2 mb-2">
            <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-indigo-500 to-sky-500 flex items-center justify-center shadow-lg shadow-indigo-500/20">
              <KeyRound className="w-4 h-4 text-white" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-white truncate">{t('totp_vault_title')}</h2>
              <p className="text-[11px] text-slate-400 truncate">
                {vaultStatus?.unlocked ? t('vault_status_unlocked') : t('vault_status_locked')}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setActiveTab('tokens')}
            className={`flex items-center justify-between gap-2 px-3 py-2 rounded-xl text-xs font-medium transition-all cursor-pointer ${
              activeTab === 'tokens'
                ? 'bg-indigo-600/20 text-indigo-300 border border-indigo-500/40'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
            }`}
          >
            <span className="flex items-center gap-2 truncate">
              <KeyRound className="w-4 h-4 flex-shrink-0" />
              <span className="truncate">{t('totp_tab_tokens')}</span>
            </span>
            <span className="px-1.5 py-0.5 rounded-md bg-slate-800/80 text-[10px] text-slate-300">
              {entries.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('keys')}
            className={`flex items-center justify-between gap-2 px-3 py-2 rounded-xl text-xs font-medium transition-all cursor-pointer ${
              activeTab === 'keys'
                ? 'bg-indigo-600/20 text-indigo-300 border border-indigo-500/40'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
            }`}
          >
            <span className="flex items-center gap-2 truncate">
              <FileKey2 className="w-4 h-4 flex-shrink-0" />
              <span className="truncate">{t('vault_tab_ssh_keys')}</span>
            </span>
            <span className="px-1.5 py-0.5 rounded-md bg-slate-800/80 text-[10px] text-slate-300">
              {managedKeys.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('security')}
            className={`flex items-center justify-between gap-2 px-3 py-2 rounded-xl text-xs font-medium transition-all cursor-pointer ${
              activeTab === 'security'
                ? 'bg-indigo-600/20 text-indigo-300 border border-indigo-500/40'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
            }`}
          >
            <span className="flex items-center gap-2 truncate">
              {vaultStatus?.unlocked ? (
                <ShieldCheck className="w-4 h-4 flex-shrink-0 text-emerald-400" />
              ) : (
                <ShieldAlert className="w-4 h-4 flex-shrink-0 text-amber-400" />
              )}
              <span className="truncate">{t('vault_tab_security')}</span>
            </span>
          </button>
        </div>

        {/* Right Detail Panel */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0">
          {/* Header */}
          <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-white">
                {activeTab === 'tokens'
                  ? t('totp_tab_tokens')
                  : activeTab === 'keys'
                  ? t('vault_tab_ssh_keys')
                  : t('vault_tab_security')}
              </h3>
              <p className="text-[11px] text-slate-400 mt-0.5 truncate">
                {activeTab === 'tokens'
                  ? t('totp_tab_tokens_desc')
                  : activeTab === 'keys'
                  ? t('vault_tab_ssh_keys_desc')
                  : t('vault_tab_security_desc')}
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Banner */}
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

          {/* Locked Vault Gate */}
          {vaultStatus && !vaultStatus.unlocked ? (
            <div className="flex-1 flex items-center justify-center p-6">
              <form
                onSubmit={handleUnlockVault}
                className="w-full max-w-sm p-5 rounded-2xl border border-slate-800 bg-slate-900/60 space-y-4"
              >
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center">
                    <Lock className="w-5 h-5 text-amber-400" />
                  </div>
                  <div>
                    <h4 className="text-sm font-semibold text-white">{t('vault_locked_title')}</h4>
                    <p className="text-xs text-slate-400">{t('vault_locked_desc')}</p>
                  </div>
                </div>
                <input
                  type="password"
                  value={unlockPass}
                  onChange={(e) => setUnlockPass(e.target.value)}
                  placeholder={t('vault_enter_master_pass')}
                  autoFocus
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white focus:outline-none focus:border-indigo-500"
                />
                <button
                  type="submit"
                  className="w-full py-2 rounded-xl bg-gradient-to-r from-indigo-500 to-sky-500 text-white text-xs font-semibold hover:opacity-95 transition-opacity cursor-pointer flex items-center justify-center gap-2"
                >
                  <Unlock className="w-4 h-4" />
                  {t('vault_unlock_btn')}
                </button>
              </form>
            </div>
          ) : (
            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              {/* TAB 1: 2FA TOKENS */}
              {activeTab === 'tokens' && (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative flex-1 min-w-[180px]">
                      <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder={t('totp_search_placeholder')}
                        className="w-full pl-8 pr-3 py-1.5 rounded-xl bg-slate-900/70 border border-slate-800 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => setRevealCodes((v) => !v)}
                      className="px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-slate-300 hover:border-indigo-500/50 flex items-center gap-1.5 cursor-pointer"
                    >
                      {revealCodes ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                      {revealCodes ? t('totp_hide_codes') : t('totp_show_codes')}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        resetAddForm();
                        setShowAddForm((v) => !v);
                      }}
                      className="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      {t('totp_add_btn')}
                    </button>
                  </div>

                  {/* Add / Import 2FA Form */}
                  {showAddForm && (
                    <div className="p-4 rounded-2xl border border-indigo-500/30 bg-slate-900/60 space-y-3">
                      {/* 3-mode Import Switcher: Direct 2FA Key / Batch Text or URI / QR Image */}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800">
                          <button
                            type="button"
                            onClick={() => setImportMode('secret')}
                            className={`px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer transition-colors ${
                              importMode === 'secret'
                                ? 'bg-indigo-600 text-white'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            {t('totp_mode_manual')}
                          </button>
                          <button
                            type="button"
                            onClick={() => setImportMode('batch')}
                            className={`px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer transition-colors ${
                              importMode === 'batch'
                                ? 'bg-indigo-600 text-white'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            {t('totp_mode_batch')}
                          </button>
                          <button
                            type="button"
                            onClick={() => setImportMode('qr')}
                            className={`px-2.5 py-1 rounded-lg text-[11px] font-medium flex items-center gap-1 cursor-pointer transition-colors ${
                              importMode === 'qr'
                                ? 'bg-indigo-600 text-white'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            <QrCode className="w-3 h-3" />
                            {t('totp_mode_qr')}
                          </button>
                        </div>

                        <input
                          ref={qrFileInputRef}
                          type="file"
                          accept="image/*"
                          onChange={handleQrFileSelected}
                          className="hidden"
                        />
                        {importMode === 'qr' && (
                          <button
                            type="button"
                            onClick={() => qrFileInputRef.current?.click()}
                            className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 flex items-center gap-1 cursor-pointer"
                          >
                            <Upload className="w-3 h-3" />
                            {t('totp_upload_qr')}
                          </button>
                        )}
                      </div>

                      {importMode === 'qr' && (
                        <div
                          onClick={() => qrFileInputRef.current?.click()}
                          className="p-4 rounded-xl border border-dashed border-indigo-500/40 bg-slate-950/60 hover:bg-slate-950 text-center space-y-1.5 cursor-pointer"
                        >
                          <QrCode className="w-6 h-6 mx-auto text-indigo-400" />
                          <p className="text-xs text-slate-200">{t('totp_import_uri_or_qr')}</p>
                          <p className="text-[11px] text-slate-400">{t('totp_paste_qr_hint')}</p>
                        </div>
                      )}

                      {importMode === 'batch' && (
                        <div className="space-y-2">
                          <textarea
                            rows={3}
                            value={uriInput}
                            onChange={(e) => setUriInput(e.target.value)}
                            placeholder={t('totp_batch_textarea_placeholder')}
                            className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                          />
                          <div className="flex justify-end">
                            <button
                              type="button"
                              onClick={handleParseUriClick}
                              className="px-3 py-1.5 rounded-xl bg-indigo-600/25 hover:bg-indigo-600/40 border border-indigo-500/40 text-xs text-indigo-200 font-medium cursor-pointer"
                            >
                              {t('totp_parse_uri_btn')}
                            </button>
                          </div>
                        </div>
                      )}

                      {parsedDrafts.length >= 1 && importMode !== 'secret' && (
                        <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-between gap-2">
                          <span className="text-xs text-emerald-200">
                            {t('totp_batch_ready')}: {parsedDrafts.length}
                            {parsedDrafts.length === 1 ? ` (${parsedDrafts[0].label})` : ''}
                          </span>
                          <button
                            type="button"
                            onClick={handleImportDraftsBatch}
                            className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs text-white font-medium cursor-pointer"
                          >
                            {t('totp_import_all_btn')}
                          </button>
                        </div>
                      )}

                      <form onSubmit={handleSaveTotp} className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-800/80">
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">{t('totp_field_label')}</label>
                          <input
                            type="text"
                            required
                            value={formLabel}
                            onChange={(e) => setFormLabel(e.target.value)}
                            placeholder="安恒堡垒机 / JumpServer / Aliyun"
                            className="w-full px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">{t('totp_field_issuer')}</label>
                          <input
                            type="text"
                            value={formIssuer}
                            onChange={(e) => setFormIssuer(e.target.value)}
                            placeholder="JumpServer / Aliyun / GitHub"
                            className="w-full px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">{t('totp_field_account')}</label>
                          <input
                            type="text"
                            value={formAccount}
                            onChange={(e) => setFormAccount(e.target.value)}
                            placeholder="ops@company.com"
                            className="w-full px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">
                            {t('totp_field_secret')} {editingId ? `(${t('totp_secret_optional_edit')})` : '*'}
                          </label>
                          <div className="relative">
                            <input
                              type={showFormSecret ? 'text' : 'password'}
                              required={!editingId}
                              value={formSecret}
                              onChange={(e) => setFormSecret(e.target.value)}
                              placeholder="JBSWY3DPEHPK3PXP"
                              className="w-full pl-3 pr-8 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white focus:outline-none focus:border-indigo-500"
                            />
                            <button
                              type="button"
                              onClick={() => setShowFormSecret((v) => !v)}
                              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 cursor-pointer"
                            >
                              {showFormSecret ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                            </button>
                          </div>
                        </div>
                        {previewLive && (
                          <div className="sm:col-span-2 px-3 py-2 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-between text-xs">
                            <span className="text-emerald-300">{t('totp_preview_live')}</span>
                            <span className="font-mono text-base font-bold text-emerald-200 tracking-wider">
                              {previewLive.code.length === 6
                                ? `${previewLive.code.slice(0, 3)} ${previewLive.code.slice(3)}`
                                : previewLive.code}
                              {previewLive.period > 0 && (
                                <span className="ml-2 text-[11px] font-normal text-emerald-400">
                                  ({previewLive.remainingSeconds}s)
                                </span>
                              )}
                            </span>
                          </div>
                        )}
                        <div className="sm:col-span-2 grid grid-cols-4 gap-2">
                          <div>
                            <label className="block text-[11px] text-slate-400 mb-1">{t('totp_field_type')}</label>
                            <select
                              value={formKind}
                              onChange={(e) => setFormKind(e.target.value as OtpKind)}
                              className="w-full px-2 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                            >
                              <option value="totp">TOTP</option>
                              <option value="hotp">HOTP</option>
                            </select>
                          </div>
                          <div>
                            <label className="block text-[11px] text-slate-400 mb-1">{t('totp_field_algo')}</label>
                            <select
                              value={formAlgo}
                              onChange={(e) => setFormAlgo(e.target.value as OtpAlgorithm)}
                              className="w-full px-2 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                            >
                              <option value="SHA1">SHA1</option>
                              <option value="SHA256">SHA256</option>
                              <option value="SHA512">SHA512</option>
                            </select>
                          </div>
                          <div>
                            <label className="block text-[11px] text-slate-400 mb-1">{t('totp_field_digits')}</label>
                            <select
                              value={formDigits}
                              onChange={(e) => setFormDigits(Number(e.target.value))}
                              className="w-full px-2 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                            >
                              <option value={6}>6</option>
                              <option value={8}>8</option>
                            </select>
                          </div>
                          <div>
                            <label className="block text-[11px] text-slate-400 mb-1">{t('totp_field_period')}</label>
                            <input
                              type="number"
                              min={5}
                              max={300}
                              value={formPeriod}
                              onChange={(e) => setFormPeriod(Number(e.target.value) || 30)}
                              className="w-full px-2 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                            />
                          </div>
                        </div>
                        <div className="sm:col-span-2 flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              resetAddForm();
                              setShowAddForm(false);
                            }}
                            className="px-3 py-1.5 rounded-xl bg-slate-800 text-xs text-slate-300 cursor-pointer"
                          >
                            {t('cancel')}
                          </button>
                          <button
                            type="submit"
                            className="px-4 py-1.5 rounded-xl bg-gradient-to-r from-indigo-500 to-sky-500 text-white text-xs font-semibold cursor-pointer"
                          >
                            {t('save')}
                          </button>
                        </div>
                      </form>
                    </div>
                  )}

                  {/* Tokens Grid */}
                  {filteredEntries.length === 0 ? (
                    <div className="py-12 text-center border border-dashed border-slate-800 rounded-2xl text-slate-500 text-xs space-y-2">
                      <KeyRound className="w-8 h-8 mx-auto text-slate-600" />
                      <p>{t('totp_empty_hint')}</p>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {filteredEntries.map((item) => {
                        const live = liveCodes[item.id];
                        const rem = live?.remainingSeconds ?? 0;
                        const period = live?.period || item.period || 30;
                        const pct = item.kind === 'totp' ? Math.max(0, Math.min(100, (rem / period) * 100)) : 100;
                        const isExpiring = item.kind === 'totp' && rem <= 5;
                        return (
                          <div
                            key={item.id}
                            className="p-4 rounded-2xl border border-slate-800/90 bg-slate-900/50 hover:border-indigo-500/40 transition-all flex flex-col justify-between gap-3"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="text-xs font-semibold text-white truncate">{item.label}</div>
                                <div className="text-[11px] text-slate-400 truncate">
                                  {[item.issuer, item.account].filter(Boolean).join(' · ') || item.kind.toUpperCase()}
                                </div>
                              </div>
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingId(item.id);
                                    setFormLabel(item.label);
                                    setFormIssuer(item.issuer);
                                    setFormAccount(item.account);
                                    setFormGroup(item.group);
                                    setFormKind(item.kind);
                                    setFormAlgo(item.algorithm);
                                    setFormDigits(item.digits);
                                    setFormPeriod(item.period);
                                    setFormSecret('');
                                    setShowAddForm(true);
                                  }}
                                  className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
                                  title={t('edit')}
                                >
                                  <Edit2 className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={async () => {
                                    if (!window.confirm(t('totp_delete_confirm'))) return;
                                    await deleteTotpEntry(item.id);
                                    await refreshAll();
                                  }}
                                  className="p-1 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-slate-800 cursor-pointer"
                                  title={t('delete')}
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>

                            <div className="flex items-center justify-between gap-3">
                              <span
                                className={`text-2xl font-mono font-bold tracking-wider ${
                                  isExpiring ? 'text-amber-400' : 'text-sky-300'
                                }`}
                              >
                                {live ? formatOtpCode(live.code) : '------'}
                              </span>
                              {item.kind === 'totp' ? (
                                <div className="flex items-center gap-2">
                                  <div className="w-8 h-8 relative flex items-center justify-center">
                                    <svg className="w-8 h-8 -rotate-90" viewBox="0 0 36 36">
                                      <circle
                                        cx="18"
                                        cy="18"
                                        r="15"
                                        fill="none"
                                        stroke="rgba(51,65,85,0.6)"
                                        strokeWidth="3"
                                      />
                                      <circle
                                        cx="18"
                                        cy="18"
                                        r="15"
                                        fill="none"
                                        stroke={isExpiring ? '#f59e0b' : '#38bdf8'}
                                        strokeWidth="3"
                                        strokeDasharray={`${(pct / 100) * 94.2} 94.2`}
                                      />
                                    </svg>
                                    <span className="absolute text-[10px] font-mono text-slate-300">{rem}s</span>
                                  </div>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={async () => {
                                    const next = await incrementHotpCounter(item.id);
                                    setLiveCodes((prev) => ({ ...prev, [item.id]: next }));
                                  }}
                                  className="px-2 py-1 rounded-lg bg-slate-800 text-[11px] text-slate-300 hover:text-white flex items-center gap-1 cursor-pointer"
                                >
                                  <RefreshCw className="w-3 h-3" />
                                  {t('totp_hotp_next')}
                                </button>
                              )}
                            </div>

                            <div className="flex items-center gap-2 pt-1 border-t border-slate-800/70">
                              <button
                                type="button"
                                onClick={() => live && handleCopyCode(item.id, live.code)}
                                className="flex-1 py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-xs text-slate-200 flex items-center justify-center gap-1.5 cursor-pointer"
                              >
                                {copiedId === item.id ? (
                                  <>
                                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                                    {t('copied')}
                                  </>
                                ) : (
                                  <>
                                    <Copy className="w-3.5 h-3.5" />
                                    {t('copy')}
                                  </>
                                )}
                              </button>
                              {onSendCodeToActiveTerminal && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (live) {
                                      onSendCodeToActiveTerminal(live.code);
                                      onClose();
                                    }
                                  }}
                                  className="flex-1 py-1.5 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/40 text-xs text-indigo-300 flex items-center justify-center gap-1.5 cursor-pointer"
                                >
                                  <Send className="w-3.5 h-3.5" />
                                  {t('totp_send_to_terminal')}
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              )}

              {/* TAB 2: MANAGED SSH KEYS */}
              {activeTab === 'keys' && (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs text-slate-400">{t('vault_ssh_keys_sync_tip')}</p>
                    <button
                      type="button"
                      onClick={() => setShowKeyForm((v) => !v)}
                      className="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium flex items-center gap-1.5 flex-shrink-0 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      {t('vault_add_ssh_key')}
                    </button>
                  </div>

                  {showKeyForm && (
                    <form
                      onSubmit={handleSaveKey}
                      className="p-4 rounded-2xl border border-indigo-500/30 bg-slate-900/60 space-y-3"
                    >
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">{t('vault_key_name')}</label>
                          <input
                            type="text"
                            required
                            value={keyName}
                            onChange={(e) => setKeyName(e.target.value)}
                            placeholder="Prod Ed25519 Key"
                            className="w-full px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] text-slate-400 mb-1">{t('vault_key_passphrase')}</label>
                          <input
                            type="password"
                            value={keyPass}
                            onChange={(e) => setKeyPass(e.target.value)}
                            placeholder={t('optional')}
                            className="w-full px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                          />
                        </div>
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">{t('vault_key_pem_label')}</label>
                        <textarea
                          rows={5}
                          required
                          value={keyPem}
                          onChange={(e) => setKeyPem(e.target.value)}
                          placeholder="-----BEGIN OPENSSH PRIVATE KEY-----&#10;..."
                          className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                        />
                      </div>
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setShowKeyForm(false)}
                          className="px-3 py-1.5 rounded-xl bg-slate-800 text-xs text-slate-300 cursor-pointer"
                        >
                          {t('cancel')}
                        </button>
                        <button
                          type="submit"
                          className="px-4 py-1.5 rounded-xl bg-gradient-to-r from-indigo-500 to-sky-500 text-white text-xs font-semibold cursor-pointer"
                        >
                          {t('save')}
                        </button>
                      </div>
                    </form>
                  )}

                  {managedKeys.length === 0 ? (
                    <div className="py-10 text-center border border-dashed border-slate-800 rounded-2xl text-slate-500 text-xs">
                      {t('vault_no_ssh_keys')}
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {managedKeys.map((k) => (
                        <div
                          key={k.id}
                          className="p-3.5 rounded-xl border border-slate-800 bg-slate-900/50 flex items-center justify-between gap-3"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-semibold text-white truncate">{k.name}</span>
                              <span className="px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 text-[10px]">
                                {k.keyType}
                              </span>
                              {k.hasPassphrase && (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px]">
                                  Passphrase
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] font-mono text-slate-400 truncate mt-1">
                              {k.fingerprint}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={async () => {
                              if (!window.confirm(t('vault_delete_key_confirm'))) return;
                              await deleteManagedSshKey(k.id);
                              await refreshAll();
                            }}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-slate-800 cursor-pointer"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}

              {/* TAB 3: VAULT SECURITY */}
              {activeTab === 'security' && vaultStatus && (
                <div className="space-y-4">
                  <div className="p-4 rounded-2xl border border-slate-800 bg-slate-900/50 flex items-center justify-between gap-4">
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center">
                        <ShieldCheck className="w-5 h-5 text-emerald-400" />
                      </div>
                      <div>
                        <div className="text-xs font-semibold text-white">
                          {vaultStatus.mode === 'os_keyring'
                            ? t('vault_mode_os_keyring')
                            : vaultStatus.mode === 'master_password'
                            ? t('vault_mode_master_password')
                            : t('vault_mode_local_key')}
                        </div>
                        <div className="text-[11px] text-slate-400 mt-0.5">
                          AES-256-GCM · {t('vault_cross_platform_sync_note')}
                        </div>
                      </div>
                    </div>
                    {vaultStatus.mode === 'master_password' && (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={async () => {
                            await lockVault();
                            await refreshAll();
                          }}
                          className="px-3 py-1.5 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-300 text-xs font-medium cursor-pointer flex items-center gap-1.5"
                        >
                          <Lock className="w-3.5 h-3.5" />
                          {t('vault_lock_now')}
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            await disableVaultMasterPassword();
                            await refreshAll();
                            setBanner({ type: 'ok', msg: t('vault_master_disabled_ok') });
                          }}
                          className="px-3 py-1.5 rounded-xl bg-slate-800 text-slate-300 text-xs cursor-pointer"
                        >
                          {t('vault_switch_os_keyring')}
                        </button>
                      </div>
                    )}
                  </div>

                  <form
                    onSubmit={handleEnableMasterPass}
                    className="p-4 rounded-2xl border border-slate-800 bg-slate-900/40 space-y-3"
                  >
                    <h4 className="text-xs font-semibold text-white">
                      {vaultStatus.mode === 'master_password'
                        ? t('vault_change_master_pass')
                        : t('vault_enable_master_pass')}
                    </h4>
                    <p className="text-[11px] text-slate-400">{t('vault_master_pass_desc')}</p>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <input
                        type="password"
                        value={newMasterPass}
                        onChange={(e) => setNewMasterPass(e.target.value)}
                        placeholder={t('vault_new_master_pass')}
                        className="px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                      />
                      <input
                        type="password"
                        value={confirmMasterPass}
                        onChange={(e) => setConfirmMasterPass(e.target.value)}
                        placeholder={t('vault_confirm_master_pass')}
                        className="px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                      />
                      <select
                        value={autoLockMins}
                        onChange={(e) => setAutoLockMins(Number(e.target.value))}
                        className="px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                      >
                        <option value={5}>5 min</option>
                        <option value={15}>15 min</option>
                        <option value={30}>30 min</option>
                        <option value={60}>60 min</option>
                        <option value={0}>{t('vault_autolock_never')}</option>
                      </select>
                    </div>
                    <div className="flex justify-end">
                      <button
                        type="submit"
                        className="px-4 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
                      >
                        {t('vault_save_master_pass')}
                      </button>
                    </div>
                  </form>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
