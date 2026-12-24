import React, { useEffect, useState } from 'react';
import { X, Cpu, ShieldCheck, Zap, Layers, RefreshCw } from 'lucide-react';
import { useI18n } from '../utils/i18n';
import { CURRENT_APP_VERSION, getCurrentAppVersion } from '../utils/updater';

interface AboutModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCheckUpdate?: () => void;
}

export const AboutModal: React.FC<AboutModalProps> = ({
  isOpen,
  onClose,
  onCheckUpdate,
}) => {
  const { t } = useI18n();
  const [appVersion, setAppVersion] = useState(CURRENT_APP_VERSION);

  useEffect(() => {
    let active = true;
    void getCurrentAppVersion().then((v) => {
      if (active && v) setAppVersion(v);
    });
    return () => {
      active = false;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const features = [
    {
      icon: Zap,
      title: t('feat_pty_title'),
      desc: t('feat_pty_desc'),
    },
    {
      icon: Cpu,
      title: t('feat_agent_title'),
      desc: t('feat_agent_desc'),
    },
    {
      icon: ShieldCheck,
      title: t('feat_tunnel_title'),
      desc: t('feat_tunnel_desc'),
    },
    {
      icon: Layers,
      title: t('feat_split_title'),
      desc: t('feat_split_desc'),
    },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm animate-in fade-in duration-150">
      <div className="w-[540px] max-w-[92vw] bg-[#0c1220] border border-slate-700/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header Logo and Version */}
        <div className="p-6 border-b border-slate-800/80 bg-gradient-to-b from-indigo-950/30 to-[#080d18] relative select-none">
          <button
            onClick={onClose}
            className="absolute top-4 right-4 p-1.5 rounded-lg text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>

          <div className="flex items-center gap-4">
            <img
              src="/icon.png"
              className="w-14 h-14 object-contain drop-shadow-[0_8px_20px_rgba(56,189,248,0.22)] shrink-0"
              alt="Atermio"
            />
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-xl font-bold text-slate-100 tracking-tight">Atermio</h1>
                <span className="px-2 py-0.5 rounded-full bg-cyan-500/10 border border-cyan-500/30 text-cyan-400 text-xs font-mono font-semibold">
                  v{appVersion}
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-1">
                {t('about_subtitle')}
              </p>
            </div>
          </div>
        </div>

        {/* Core description and features */}
        <div className="p-6 space-y-4 text-xs text-slate-300 overflow-y-auto max-h-[60vh] custom-scrollbar">
          <p className="leading-relaxed text-slate-400">
            {t('about_desc')}
          </p>

          <div className="grid grid-cols-2 gap-2.5 pt-2">
            {features.map((f, i) => (
              <div
                key={i}
                className="p-2.5 rounded-xl bg-[#0f172a]/60 border border-slate-800/80 flex items-start gap-2.5"
              >
                <div className="w-6 h-6 rounded-lg bg-indigo-500/10 border border-indigo-500/30 flex items-center justify-center text-indigo-400 flex-shrink-0 mt-0.5">
                  <f.icon className="w-3.5 h-3.5" />
                </div>
                <div>
                  <h4 className="font-semibold text-slate-200 text-[11px]">{f.title}</h4>
                  <p className="text-[10px] text-slate-500 leading-normal mt-0.5">{f.desc}</p>
                </div>
              </div>
            ))}
          </div>

          {/* Tech Stack */}
          <div className="p-3 rounded-xl bg-[#080d18] border border-slate-800/80 space-y-1.5 text-[11px]">
            <div className="flex items-center justify-between text-slate-400">
              <span>{t('about_platform')}</span>
              <span className="font-mono text-slate-200">Tauri v2 + Rust + React + Vite + TailwindCSS</span>
            </div>
            <div className="flex items-center justify-between text-slate-400">
              <span>{t('about_terminal_core')}</span>
              <span className="font-mono text-slate-200">portable-pty & xterm.js (Truecolor / 256Color)</span>
            </div>
            <div className="flex items-center justify-between text-slate-400">
              <span>{t('about_license')}</span>
              <span className="text-slate-200">Apache License 2.0</span>
            </div>
          </div>
        </div>

        {/* Footer copyright and buttons */}
        <div className="h-14 px-6 border-t border-slate-800/80 flex items-center justify-between bg-[#080d18] select-none flex-shrink-0 text-xs text-slate-500">
          <span>{t('about_copyright')}</span>
          <div className="flex items-center gap-2">
            {onCheckUpdate && (
              <button
                onClick={() => {
                  onClose();
                  onCheckUpdate();
                }}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium transition-colors flex items-center gap-1.5"
              >
                <RefreshCw className="w-3 h-3 text-cyan-400" />
                <span>{t('check_update')}</span>
              </button>
            )}
            <button
              onClick={onClose}
              className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors"
            >
              {t('close')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
