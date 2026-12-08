import React from 'react';
import { Eye, EyeOff, KeyRound } from 'lucide-react';
import type { SavedSession, SessionType } from '../../types';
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
  keyPath: string;
  onKeyPathChange: (val: string) => void;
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
  keyPath,
  onKeyPathChange,
  proxyCommand,
  onProxyCommandChange,
  remoteCommand,
  onRemoteCommandChange,
}) => {
  const { t } = useI18n();
  const reusableSshHosts = savedSessions.filter((s) => s.type === 'ssh' && s.host);

  return (
    <div className="space-y-4">
      <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-3">
        <div>
          <div className="flex items-center justify-between gap-2 flex-wrap mb-1.5">
            <label className="text-xs font-medium text-slate-300">{t('jump_host')}</label>
            {isGraphicalType && reusableSshHosts.length > 0 ? (
              <div className="flex items-center gap-1.5 text-[11px]">
                <span className="text-slate-500">{t('tunnel_reuse_ssh')}</span>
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
                      onKeyPathChange(sshSess.keyPath || '');
                      onJumpHostPasswordChange('');
                    } else {
                      onJumpHostAuthTypeChange('password');
                      onJumpHostPasswordChange(sshSess.password || '');
                      onSaveJumpHostPasswordChange(Boolean(sshSess.password));
                    }
                  }}
                  className="bg-slate-900 border border-slate-700 rounded-md px-2 py-0.5 text-[11px] text-indigo-300 focus:outline-none focus:border-indigo-500 cursor-pointer"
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
            ) : (
              <span className="text-[10px] text-indigo-400 font-mono">
                {isGraphicalType ? t('graphical_Bastion_hint') : t('jump_host_tip')}
              </span>
            )}
          </div>
          <input
            type="text"
            value={jumpHost}
            onChange={(e) => onJumpHostChange(e.target.value)}
            placeholder={t('jump_host_placeholder')}
            className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
          />
        </div>

        {/* Independent SSH Tunnel Authentication (VNC / RDP / SPICE only) */}
        {isGraphicalType && jumpHost.trim() && (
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
                <label className="text-[11px] text-slate-400 mb-1 block">{t('private_key_path')}</label>
                <input
                  type="text"
                  value={keyPath}
                  onChange={(e) => onKeyPathChange(e.target.value)}
                  placeholder={t('tunnel_key_placeholder')}
                  className="w-full px-3 py-1.5 bg-slate-950 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                />
              </div>
            )}
          </div>
        )}
      </div>

      {/* SSH ProxyCommand & RemoteCommand */}
      {type === 'ssh' && (
        <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-3">
          <div>
            <label className="text-xs font-medium text-slate-300 mb-1 block">
              {t('proxy_command_label')}
            </label>
            <input
              type="text"
              value={proxyCommand}
              onChange={(e) => onProxyCommandChange(e.target.value)}
              placeholder={t('proxy_command_placeholder')}
              className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
            />
          </div>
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
          </div>
        </div>
      )}
    </div>
  );
};
