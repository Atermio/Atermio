import React from 'react';
import { ExternalLink, Eye, EyeOff, Globe, KeyRound, Lock, ShieldCheck } from 'lucide-react';
import type { SavedSession, SessionType, SshProxyType, TotpEntrySummary } from '../../types';
import { useI18n } from '../../utils/i18n';

interface TunnelAuthFieldsProps {
  type: SessionType;
  isGraphicalType: boolean;
  savedSessions: SavedSession[];
  jumpHost: string;
  onJumpHostChange: (val: string) => void;
  jumpHostAuthType: 'password' | 'key';
  onJumpHostAuthTypeChange: (val: 'password' | 'key') => void;
  jumpHostPassword: string;
  onJumpHostPasswordChange: (val: string) => void;
  showJumpHostPassword: boolean;
  onToggleShowJumpHostPassword: () => void;
  saveJumpHostPassword: boolean;
  onSaveJumpHostPasswordChange: (val: boolean) => void;
  jumpHostTotpEntryId: string;
  onJumpHostTotpEntryIdChange: (val: string) => void;
  availableTotps: TotpEntrySummary[];
  vaultLocked?: boolean;
  onOpenTotpVault?: () => void;
  keyPath: string;
  onKeyPathChange: (val: string) => void;
  jumpHostKeyPath?: string;
  onJumpHostKeyPathChange?: (val: string) => void;
  proxyType: SshProxyType;
  onProxyTypeChange: (val: SshProxyType) => void;
  proxyHost: string;
  onProxyHostChange: (val: string) => void;
  proxyPort: string;
  onProxyPortChange: (val: string) => void;
  proxyUser: string;
  onProxyUserChange: (val: string) => void;
  proxyPassword: string;
  onProxyPasswordChange: (val: string) => void;
  showProxyPassword: boolean;
  onToggleShowProxyPassword: () => void;
  proxyCommand: string;
  onProxyCommandChange: (val: string) => void;
  remoteCommand: string;
  onRemoteCommandChange: (val: string) => void;
}

export const TunnelAuthFields: React.FC<TunnelAuthFieldsProps> = ({
  type,
  isGraphicalType,
  savedSessions,
  jumpHost,
  onJumpHostChange,
  jumpHostAuthType,
  onJumpHostAuthTypeChange,
  jumpHostPassword,
  onJumpHostPasswordChange,
  showJumpHostPassword,
  onToggleShowJumpHostPassword,
  saveJumpHostPassword,
  onSaveJumpHostPasswordChange,
  jumpHostTotpEntryId,
  onJumpHostTotpEntryIdChange,
  availableTotps,
  vaultLocked = false,
  onOpenTotpVault,
  keyPath,
  onKeyPathChange,
  jumpHostKeyPath = '',
  onJumpHostKeyPathChange,
  proxyType,
  onProxyTypeChange,
  proxyHost,
  onProxyHostChange,
  proxyPort,
  onProxyPortChange,
  proxyUser,
  onProxyUserChange,
  proxyPassword,
  onProxyPasswordChange,
  showProxyPassword,
  onToggleShowProxyPassword,
  proxyCommand,
  onProxyCommandChange,
  remoteCommand,
  onRemoteCommandChange,
}) => {
  const { t } = useI18n();
  const reusableSshHosts = savedSessions.filter((s) => s.type === 'ssh' && s.host);
  const effectiveJumpKeyPath = type === 'ssh' ? jumpHostKeyPath : keyPath;
  const setEffectiveJumpKeyPath =
    type === 'ssh' && onJumpHostKeyPathChange ? onJumpHostKeyPathChange : onKeyPathChange;

  return (
    <div className="space-y-4">
      <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-3 overflow-hidden">
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <label className="text-xs font-medium text-slate-300">{t('jump_host')}</label>
            {!((isGraphicalType || type === 'ssh') && reusableSshHosts.length > 0) && (
              <span className="text-[10px] text-indigo-400 font-mono">
                {isGraphicalType ? t('graphical_Bastion_hint') : t('jump_host_tip')}
              </span>
            )}
          </div>
          {(isGraphicalType || type === 'ssh') && reusableSshHosts.length > 0 && (
            <div className="flex items-center gap-2 min-w-0 text-[11px]">
              <span className="text-slate-400 whitespace-nowrap shrink-0">
                {t('tunnel_reuse_ssh')}
              </span>
              <select
                defaultValue=""
                onChange={(e) => {
                  const sshSess = reusableSshHosts.find((s) => s.id === e.target.value);
                  if (!sshSess || !sshSess.host) return;
                  const u = (sshSess.user || 'root').trim();
                  const p = sshSess.port || 22;
                  onJumpHostChange(`${u}@${sshSess.host}:${p}`);
                  if (sshSess.authType === 'key') {
                    onJumpHostAuthTypeChange('key');
                    setEffectiveJumpKeyPath(sshSess.keyPath || '');
                    onJumpHostPasswordChange('');
                  } else {
                    onJumpHostAuthTypeChange('password');
                    onJumpHostPasswordChange(sshSess.password || '');
                    onSaveJumpHostPasswordChange(Boolean(sshSess.password));
                  }
                  onJumpHostTotpEntryIdChange(sshSess.totpEntryId || '');
                }}
                className="flex-1 min-w-0 max-w-full bg-slate-900 border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-[11px] text-indigo-300 focus:outline-none focus:border-indigo-500 cursor-pointer truncate"
              >
                <option value="" disabled>
                  {t('tunnel_select_ssh')}
                </option>
                {reusableSshHosts.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.user || 'root'}@{s.host}:{s.port || 22})
                  </option>
                ))}
              </select>
            </div>
          )}
          <input
            type="text"
            value={jumpHost}
            onChange={(e) => onJumpHostChange(e.target.value)}
            placeholder={t('jump_host_placeholder')}
            className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
          />
          {type === 'ssh' && jumpHost.trim() && (
            <p className="text-[10px] text-slate-400 mt-1.5 leading-relaxed">
              {t('jump_host_ssh_hint')}
            </p>
          )}
        </div>

        {/* Independent SSH Jump / Tunnel Authentication (SSH ProxyJump & VNC / RDP / SPICE) */}
        {(isGraphicalType || type === 'ssh') && jumpHost.trim() && (
          <div className="p-3 rounded-xl bg-slate-900/75 border border-indigo-500/25 space-y-2.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-[11px] font-semibold text-indigo-300 flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5" />
                <span>{t('tunnel_auth_section')}</span>
              </span>
              <div className="inline-flex rounded-lg bg-slate-950/90 p-0.5 border border-slate-800 text-[11px]">
                <button
                  type="button"
                  onClick={() => onJumpHostAuthTypeChange('password')}
                  className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                    jumpHostAuthType === 'password'
                      ? 'bg-indigo-600/30 text-indigo-200 font-medium'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {t('auth_password')}
                </button>
                <button
                  type="button"
                  onClick={() => onJumpHostAuthTypeChange('key')}
                  className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                    jumpHostAuthType === 'key'
                      ? 'bg-indigo-600/30 text-indigo-200 font-medium'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {t('auth_key')}
                </button>
              </div>
            </div>

            {jumpHostAuthType === 'password' ? (
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[11px] text-slate-400">{t('tunnel_password_label')}</label>
                  <label className="flex items-center gap-1 text-[10px] text-slate-400 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={saveJumpHostPassword}
                      onChange={(e) => onSaveJumpHostPasswordChange(e.target.checked)}
                      className="rounded text-indigo-600 focus:ring-0"
                    />
                    <span>{t('tunnel_save_password')}</span>
                  </label>
                </div>
                <div className="relative">
                  <input
                    type={showJumpHostPassword ? 'text' : 'password'}
                    value={jumpHostPassword}
                    onChange={(e) => onJumpHostPasswordChange(e.target.value)}
                    placeholder={t('tunnel_password_placeholder')}
                    className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500 pr-8"
                  />
                  <button
                    type="button"
                    onClick={onToggleShowJumpHostPassword}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 cursor-pointer"
                  >
                    {showJumpHostPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>
            ) : (
              <div>
                <label className="text-[11px] text-slate-400 mb-1 block">
                  {type === 'ssh' ? t('jump_host_key_path_label') : t('private_key_path')}
                </label>
                <input
                  type="text"
                  value={effectiveJumpKeyPath}
                  onChange={(e) => setEffectiveJumpKeyPath(e.target.value)}
                  placeholder={t('tunnel_key_placeholder')}
                  className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                />
              </div>
            )}

            {/* Optional 2FA token for the SSH jump host itself */}
            <div className="pt-2 border-t border-slate-800/70 space-y-1.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <label className="text-[11px] text-slate-300 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                  <span>{t('tunnel_totp_label')}</span>
                </label>
                {onOpenTotpVault && (
                  <button
                    type="button"
                    onClick={onOpenTotpVault}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-[10px] font-medium text-sky-300 transition-colors cursor-pointer"
                  >
                    <ExternalLink className="w-3 h-3" />
                    <span>{t('session_2fa_manage_vault')}</span>
                  </button>
                )}
              </div>
              <select
                data-testid="jump-host-totp-select"
                value={jumpHostTotpEntryId}
                onChange={(e) => onJumpHostTotpEntryIdChange(e.target.value)}
                className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
              >
                <option value="">{t('tunnel_totp_none')}</option>
                {availableTotps.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
              {vaultLocked && availableTotps.length === 0 ? (
                <div className="flex items-start gap-1.5 text-[10px] text-amber-300/90 leading-relaxed">
                  <Lock className="w-3 h-3 text-amber-400 shrink-0 mt-0.5" />
                  <span>{t('session_2fa_vault_locked_hint')}</span>
                </div>
              ) : (
                <p className="text-[10px] text-slate-400 leading-relaxed">
                  {t('tunnel_totp_hint')}
                </p>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Built-in SOCKS5 / HTTP Upstream Proxy (SSH only) */}
      {type === 'ssh' && (
        <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-xs font-medium text-slate-200 flex items-center gap-1.5">
              <Globe className="w-3.5 h-3.5 text-sky-400" />
              <span>{t('ssh_proxy_section')}</span>
            </span>
            <div className="inline-flex rounded-lg bg-slate-900 p-0.5 border border-slate-800 text-[11px]">
              {(['none', 'socks5', 'http'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  data-ssh-proxy-type={mode}
                  onClick={() => onProxyTypeChange(mode)}
                  className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                    proxyType === mode
                      ? 'bg-indigo-600/30 text-indigo-200 font-medium'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {t(
                    mode === 'none'
                      ? 'ssh_proxy_type_none'
                      : mode === 'socks5'
                      ? 'ssh_proxy_type_socks5'
                      : 'ssh_proxy_type_http'
                  )}
                </button>
              ))}
            </div>
          </div>

          {proxyType !== 'none' ? (
            <div className="space-y-2.5">
              <div className="grid grid-cols-3 gap-2.5">
                <div className="col-span-2">
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                    {t('ssh_proxy_host')}
                  </label>
                  <input
                    type="text"
                    value={proxyHost}
                    onChange={(e) => onProxyHostChange(e.target.value)}
                    placeholder={t('ssh_proxy_host_placeholder')}
                    className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div className="col-span-1">
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                    {t('ssh_proxy_port')}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={proxyPort}
                    onChange={(e) => onProxyPortChange(e.target.value)}
                    placeholder={proxyType === 'socks5' ? '1080' : '8080'}
                    className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                    {t('ssh_proxy_user')}
                  </label>
                  <input
                    type="text"
                    value={proxyUser}
                    onChange={(e) => onProxyUserChange(e.target.value)}
                    placeholder={t('ssh_proxy_optional_placeholder')}
                    className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-medium text-slate-400 mb-1 block">
                    {t('ssh_proxy_password')}
                  </label>
                  <div className="relative">
                    <input
                      type={showProxyPassword ? 'text' : 'password'}
                      value={proxyPassword}
                      onChange={(e) => onProxyPasswordChange(e.target.value)}
                      placeholder={t('ssh_proxy_optional_placeholder')}
                      className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500 pr-8"
                    />
                    <button
                      type="button"
                      onClick={onToggleShowProxyPassword}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 cursor-pointer"
                    >
                      {showProxyPassword ? (
                        <EyeOff className="w-3.5 h-3.5" />
                      ) : (
                        <Eye className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                </div>
              </div>

              <p className="text-[11px] text-slate-400 leading-relaxed">
                {t('ssh_proxy_hint_active')}
              </p>
            </div>
          ) : (
            <p className="text-[11px] text-slate-500 leading-relaxed">
              {t('ssh_proxy_hint_idle')}
            </p>
          )}
        </div>
      )}

      {/* SSH RemoteCommand & Custom ProxyCommand */}
      {type === 'ssh' && (
        <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-3">
          <div>
            <label className="text-xs font-medium text-slate-300 mb-1 block">
              {t('remote_command_label')}
            </label>
            <input
              type="text"
              value={remoteCommand}
              onChange={(e) => onRemoteCommandChange(e.target.value)}
              placeholder={t('remote_command_placeholder')}
              className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
            />
            <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
              {t('remote_command_hint')}
            </p>
          </div>
          <div>
            <label className="text-xs font-medium text-slate-300 mb-1 block">
              {t('proxy_command_label')}
            </label>
            <input
              type="text"
              value={proxyCommand}
              onChange={(e) => onProxyCommandChange(e.target.value)}
              placeholder={t('proxy_command_placeholder')}
              className={`w-full px-3 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500 ${
                proxyType !== 'none' ? 'opacity-60' : ''
              }`}
            />
            {proxyType !== 'none' && (
              <p className="text-[11px] text-amber-400/80 mt-1">
                {t('ssh_proxy_overrides_command_hint')}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
