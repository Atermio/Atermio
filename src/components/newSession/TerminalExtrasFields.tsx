import React from 'react';
import { ExternalLink, Info, KeyRound, Lock } from 'lucide-react';
import type { SessionEncoding, TotpEntrySummary } from '../../types';
import { useI18n } from '../../utils/i18n';

interface TerminalExtrasFieldsProps {
  defaultMode: 'native' | 'shell' | 'agent';
  onDefaultModeChange: (val: 'native' | 'shell' | 'agent') => void;
  encoding: SessionEncoding;
  onEncodingChange: (val: SessionEncoding) => void;
  totpEntryId: string;
  onTotpEntryIdChange: (val: string) => void;
  totpAutoFill: boolean;
  onTotpAutoFillChange: (val: boolean) => void;
  availableTotps: TotpEntrySummary[];
  vaultLocked?: boolean;
  onOpenTotpVault?: () => void;
}

export const TerminalExtrasFields: React.FC<TerminalExtrasFieldsProps> = ({
  defaultMode,
  onDefaultModeChange,
  encoding,
  onEncodingChange,
  totpEntryId,
  onTotpEntryIdChange,
  totpAutoFill,
  onTotpAutoFillChange,
  availableTotps,
  vaultLocked = false,
  onOpenTotpVault,
}) => {
  const { t } = useI18n();

  return (
    <div className="space-y-4">
      <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-3">
        <div>
          <label className="text-xs font-medium text-slate-300 mb-1 block">
            {t('default_mode_label')}
          </label>
          <select
            value={defaultMode}
            onChange={(e) => onDefaultModeChange(e.target.value as 'agent' | 'shell' | 'native')}
            className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
          >
            <option value="agent">{t('mode_agent_desc')}</option>
            <option value="shell">{t('mode_shell_desc')}</option>
            <option value="native">{t('mode_native_desc')}</option>
          </select>
        </div>

        <div>
          <label className="text-xs font-medium text-slate-300 mb-1 block">
            {t('session_encoding_label')}
          </label>
          <select
            value={encoding}
            onChange={(e) => onEncodingChange(e.target.value as SessionEncoding)}
            className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
          >
            <option value="auto">{t('session_encoding_auto')}</option>
            <option value="utf-8">{t('session_encoding_utf8')}</option>
            <option value="gb18030">{t('session_encoding_gb18030')}</option>
            <option value="big5">{t('session_encoding_big5')}</option>
            <option value="shift_jis">{t('session_encoding_shift_jis')}</option>
            <option value="euc-kr">{t('session_encoding_euc_kr')}</option>
          </select>
        </div>
      </div>

      {/* Vault 2FA TOTP Token Binding */}
      <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-sky-300">
            <KeyRound className="w-3.5 h-3.5 shrink-0" />
            <span>{t('session_2fa_section_title')}</span>
          </div>
          {onOpenTotpVault && (
            <button
              type="button"
              onClick={onOpenTotpVault}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/35 text-[11px] font-medium text-sky-300 transition-colors cursor-pointer"
            >
              <ExternalLink className="w-3 h-3" />
              <span>{t('session_2fa_manage_vault')}</span>
            </button>
          )}
        </div>

        <div className="space-y-2.5">
          <div>
            <label className="text-[11px] text-slate-400 mb-1 block">
              {t('session_2fa_token_label')}
            </label>
            <select
              value={totpEntryId}
              onChange={(e) => {
                const nextId = e.target.value;
                onTotpEntryIdChange(nextId);
                if (!nextId) {
                  onTotpAutoFillChange(false);
                }
              }}
              className="w-full px-3 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
            >
              <option value="">{t('session_2fa_token_none')}</option>
              {availableTotps.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>

          {vaultLocked ? (
            <div className="flex items-start gap-2 px-2.5 py-2 rounded-lg bg-amber-950/35 border border-amber-500/30 text-[11px] text-amber-200/90 leading-relaxed">
              <Lock className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
              <span>{t('session_2fa_vault_locked_hint')}</span>
            </div>
          ) : availableTotps.length === 0 ? (
            <div className="flex items-start gap-2 px-2.5 py-2 rounded-lg bg-slate-900/70 border border-slate-800 text-[11px] text-slate-400 leading-relaxed">
              <Info className="w-3.5 h-3.5 text-sky-400 shrink-0 mt-0.5" />
              <span>{t('session_2fa_empty_hint')}</span>
            </div>
          ) : null}

          <label
            className={`flex items-start gap-2.5 px-3 py-2 rounded-lg border text-xs transition-colors ${
              totpEntryId
                ? 'bg-slate-900 border-slate-700/80 hover:border-indigo-500/40 text-slate-200 cursor-pointer'
                : 'bg-slate-900/40 border-slate-800/70 text-slate-500 cursor-not-allowed'
            }`}
          >
            <input
              type="checkbox"
              disabled={!totpEntryId}
              checked={totpAutoFill}
              onChange={(e) => onTotpAutoFillChange(e.target.checked)}
              className="mt-0.5 rounded text-indigo-600 focus:ring-0 disabled:opacity-50"
            />
            <div className="space-y-0.5 leading-relaxed">
              <div>{t('session_2fa_autofill_label')}</div>
              {!totpEntryId && (
                <div className="text-[10px] text-slate-500">
                  {t('session_2fa_autofill_need_bind')}
                </div>
              )}
            </div>
          </label>
        </div>
      </div>
    </div>
  );
};
