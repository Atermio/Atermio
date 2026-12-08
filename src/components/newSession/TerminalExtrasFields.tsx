import React from 'react';
import { KeyRound } from 'lucide-react';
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
      <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-sky-300">
          <KeyRound className="w-3.5 h-3.5" />
          <span>{t('session_2fa_vault_section')}</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-end">
          <div>
            <label className="text-[11px] text-slate-400 mb-1 block">
              {t('session_2fa_token_label')}
            </label>
            <select
              value={totpEntryId}
              onChange={(e) => onTotpEntryIdChange(e.target.value)}
              className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700/80 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
            >
              <option value="">{t('session_2fa_token_none')}</option>
              {availableTotps.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>

          <label
            className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-xs cursor-pointer ${
              totpEntryId
                ? 'bg-slate-900 border-slate-700/80 text-slate-200'
                : 'bg-slate-900/40 border-slate-800/60 text-slate-500 cursor-not-allowed'
            }`}
          >
            <input
              type="checkbox"
              disabled={!totpEntryId}
              checked={totpAutoFill}
              onChange={(e) => onTotpAutoFillChange(e.target.checked)}
              className="rounded text-indigo-600 focus:ring-0"
            />
            <span className="truncate">{t('session_2fa_autofill_label')}</span>
          </label>
        </div>
      </div>
    </div>
  );
};
