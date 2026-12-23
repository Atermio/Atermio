import React from 'react';
import { ChevronRight } from 'lucide-react';
import type { SessionType } from '../../types';
import { useI18n } from '../../utils/i18n';
import type { ProtocolCardMeta } from './types';

interface ProtocolGalleryStepProps {
  protocolCards: ProtocolCardMeta[];
  onSelectProtocol: (type: SessionType) => void;
  onCancel: () => void;
}

export const ProtocolGalleryStep: React.FC<ProtocolGalleryStepProps> = ({
  protocolCards,
  onSelectProtocol,
  onCancel,
}) => {
  const { t } = useI18n();

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div className="p-5 space-y-5 overflow-y-auto flex-1 custom-scrollbar">
        {(['terminal', 'graphical'] as const).map((groupKey) => {
          const items = protocolCards.filter((c) => c.group === groupKey);
          return (
            <div key={groupKey} className="space-y-2.5">
              <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                <span>
                  {groupKey === 'terminal' ? t('proto_group_terminal') : t('proto_group_graphical')}
                </span>
                <div className="flex-1 h-px bg-slate-800/80" />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {items.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.type}
                      type="button"
                      onClick={() => onSelectProtocol(item.type)}
                      className="group p-3.5 rounded-xl border border-slate-800/90 bg-slate-900/55 hover:bg-slate-800/75 hover:border-indigo-500/60 transition-all text-left flex items-center gap-3.5 cursor-pointer shadow-xs hover:shadow-md hover:shadow-indigo-950/30"
                    >
                      <div
                        className={`w-10 h-10 rounded-xl border flex items-center justify-center shrink-0 transition-transform group-hover:scale-105 ${item.accent}`}
                      >
                        <Icon className="w-5 h-5" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-slate-100 group-hover:text-white">
                            {item.label}
                          </span>
                          <span className="px-1.5 py-0.5 rounded bg-slate-950/90 border border-slate-800 font-mono text-[10px] text-slate-400 shrink-0">
                            {item.badge}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-400 mt-0.5 line-clamp-1">
                          {item.desc}
                        </p>
                      </div>
                      <ChevronRight className="w-4 h-4 text-slate-600 group-hover:text-indigo-400 group-hover:translate-x-0.5 transition-all shrink-0" />
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      <div className="px-5 py-3 border-t border-slate-800 bg-[#0d1322]/90 flex justify-end shrink-0">
        <button
          type="button"
          onClick={onCancel}
          className="px-4 py-2 rounded-lg text-xs font-medium text-slate-400 hover:bg-slate-800 hover:text-slate-200 transition-colors cursor-pointer"
        >
          {t('cancel')}
        </button>
      </div>
    </div>
  );
};
