import React from 'react';
import {
  Zap,
  Sparkles,
  History,
  Code2,
  Package,
  Terminal,
  Eye,
  EyeOff,
} from 'lucide-react';
import type { GhostCandidate } from '../utils/commandCorrector';
import type { ThemeConfig } from '../utils/theme';
import { useI18n } from '../utils/i18n';

export interface SlashMenuItem {
  id: string;
  slash: string;
  name: string;
  desc: string;
  isBuiltinAi?: boolean;
}

export interface FloatingPopoverPos {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
}

export interface StreamCompletionPopoversProps {
  theme: ThemeConfig;
  // Slash quick directives & AI skills palette
  slashMenuItems: SlashMenuItem[];
  slashPopoverPos: FloatingPopoverPos | null;
  slashMenuIdx: number;
  onHoverSlashIndex: (idx: number) => void;
  onApplySlashItem: (slash: string) => void;
  // Multi-source Ghost Autocomplete candidate list
  showGhostList: boolean;
  ghostPopoverPos: FloatingPopoverPos | null;
  ghostCandidates: GhostCandidate[];
  ghostListIdx: number;
  ghostListContainerRef: React.RefObject<HTMLDivElement | null>;
  ghostListAutoShow: boolean;
  onApplyGhostCandidate: (cand: GhostCandidate) => void;
  onToggleGhostListAutoShow: () => void;
  // Tab completion candidate popover
  activeTabCandidates: string[];
  selectedCandidateIndex: number;
  candidatesListRef: React.RefObject<HTMLDivElement | null>;
  onSelectTabCandidate: (cand: string) => void;
  onDismissTabCandidates: () => void;
}

/**
 * Floating completion popovers for the Smart Block Stream input bar:
 * `/` Quick Directives & AI Skills palette, multi-source Ghost Autocomplete list,
 * and live shell Tab completion candidates.
 */
export const StreamCompletionPopovers: React.FC<StreamCompletionPopoversProps> = React.memo(({
  theme,
  slashMenuItems,
  slashPopoverPos,
  slashMenuIdx,
  onHoverSlashIndex,
  onApplySlashItem,
  showGhostList,
  ghostPopoverPos,
  ghostCandidates,
  ghostListIdx,
  ghostListContainerRef,
  ghostListAutoShow,
  onApplyGhostCandidate,
  onToggleGhostListAutoShow,
  activeTabCandidates,
  selectedCandidateIndex,
  candidatesListRef,
  onSelectTabCandidate,
  onDismissTabCandidates,
}) => {
  const { t } = useI18n();

  return (
    <>
      {/* Smart `/` Quick Directives & AI Skills floating popover */}
      {slashMenuItems.length > 0 && slashPopoverPos && (
        <div
          onMouseDown={(e) => e.preventDefault()}
          style={{
            left: `${slashPopoverPos.left}px`,
            top: slashPopoverPos.top !== undefined ? `${slashPopoverPos.top}px` : undefined,
            bottom: slashPopoverPos.bottom !== undefined ? `${slashPopoverPos.bottom}px` : undefined,
            width: `${slashPopoverPos.width}px`,
          }}
          className="fixed z-50 flex flex-col py-1.5 px-2 bg-[#09101d]/98 border border-indigo-500/45 rounded-xl text-xs select-none shadow-2xl backdrop-blur-md"
        >
          <div className="flex items-center justify-between px-1.5 pb-1.5 mb-1 border-b border-slate-800/80">
            <span className="text-indigo-300 font-semibold text-[11px] flex items-center gap-1.5">
              <Zap className="w-3 h-3 text-amber-400" />
              <span>{t('slash_palette_header')}</span>
            </span>
            <span className="text-[10px] text-slate-500 hidden sm:inline">
              {t('slash_palette_hint')}
            </span>
          </div>
          <div className="max-h-48 overflow-y-auto space-y-0.5 custom-scrollbar">
            {slashMenuItems.map((item, idx) => {
              const isSelected = idx === slashMenuIdx;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => onHoverSlashIndex(idx)}
                  onClick={() => onApplySlashItem(item.slash)}
                  className={`w-full px-2 py-1.5 rounded-lg text-left flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-indigo-600/30 border border-indigo-500/50 text-white'
                      : 'border border-transparent hover:bg-slate-800/70 text-slate-300'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {item.isBuiltinAi ? (
                      <Sparkles className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                    ) : (
                      <Zap className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                    )}
                    <code className="font-mono text-[11px] font-semibold text-indigo-300 shrink-0">
                      {item.slash}
                    </code>
                    <span className="text-[11px] text-slate-200 truncate">{item.name}</span>
                  </div>
                  <span className="text-[10px] text-slate-400 truncate max-w-[200px] hidden sm:inline">
                    {item.desc}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Multi-source Ghost Autocomplete floating candidate list */}
      {showGhostList && ghostPopoverPos && ghostCandidates.length > 0 && (
        <div
          onMouseDown={(e) => e.preventDefault()}
          style={{
            left: `${ghostPopoverPos.left}px`,
            top: ghostPopoverPos.top !== undefined ? `${ghostPopoverPos.top}px` : undefined,
            bottom: ghostPopoverPos.bottom !== undefined ? `${ghostPopoverPos.bottom}px` : undefined,
            width: `${ghostPopoverPos.width}px`,
          }}
          className={`fixed z-50 flex flex-col py-1 px-1.5 rounded-lg text-xs select-none ${
            theme.isLight
              ? 'bg-white/98 border border-slate-200/90 shadow-md'
              : 'bg-[#0a101d]/96 border border-slate-800/80 shadow-lg'
          }`}
        >
          <div
            ref={ghostListContainerRef}
            className="max-h-[192px] overflow-y-auto space-y-0.5 custom-scrollbar"
          >
            {ghostCandidates.map((cand, idx) => {
              const isSelected = idx === ghostListIdx;
              const sourceLabel =
                cand.source === 'history' || cand.source === 'shared_history'
                  ? t('ghost_list_source_history')
                  : cand.source === 'snippet'
                  ? t('ghost_list_source_snippet')
                  : cand.source === 'pack'
                  ? t('ghost_list_source_pack')
                  : t('ghost_list_source_template');

              const sourceColorClass =
                cand.source === 'history' || cand.source === 'shared_history'
                  ? theme.isLight
                    ? 'text-slate-400'
                    : 'text-slate-500/80'
                  : cand.source === 'snippet'
                  ? theme.isLight
                    ? 'text-indigo-500/75'
                    : 'text-indigo-400/70'
                  : cand.source === 'pack'
                  ? theme.isLight
                    ? 'text-emerald-600/75'
                    : 'text-emerald-400/70'
                  : theme.isLight
                  ? 'text-sky-600/75'
                  : 'text-cyan-400/65';

              const segments: React.ReactNode[] = [];
              let cursor = 0;
              for (let r = 0; r < cand.matchRanges.length; r++) {
                const [start, end] = cand.matchRanges[r];
                if (start > cursor) {
                  segments.push(
                    <span
                      key={`u-${r}`}
                      className={
                        isSelected
                          ? theme.isLight
                            ? 'text-slate-700'
                            : 'text-slate-200'
                          : theme.isLight
                          ? 'text-slate-400'
                          : 'text-slate-500/90'
                      }
                    >
                      {cand.fullText.slice(cursor, start)}
                    </span>
                  );
                }
                segments.push(
                  <span
                    key={`m-${r}`}
                    className={
                      isSelected
                        ? theme.isLight
                          ? 'text-indigo-700 font-semibold'
                          : 'text-cyan-200 font-semibold'
                        : theme.isLight
                        ? 'text-slate-700 font-medium'
                        : 'text-slate-200/90 font-medium'
                    }
                  >
                    {cand.fullText.slice(start, end)}
                  </span>
                );
                cursor = end;
              }
              if (cursor < cand.fullText.length) {
                segments.push(
                  <span
                    key="tail"
                    className={
                      isSelected
                        ? theme.isLight
                          ? 'text-slate-700'
                          : 'text-slate-200'
                        : theme.isLight
                        ? 'text-slate-400'
                        : 'text-slate-500/90'
                    }
                  >
                    {cand.fullText.slice(cursor)}
                  </span>
                );
              }

              return (
                <button
                  key={`${cand.source}-${cand.fullText}-${idx}`}
                  data-ghost-idx={idx}
                  type="button"
                  onClick={() => onApplyGhostCandidate(cand)}
                  className={`w-full px-2 py-1 rounded-md text-left flex items-center justify-between gap-2.5 transition-colors cursor-pointer ${
                    isSelected
                      ? theme.isLight
                        ? 'bg-indigo-50 border border-indigo-200/90'
                        : 'bg-indigo-500/18 border border-indigo-400/35'
                      : theme.isLight
                      ? 'border border-transparent hover:bg-slate-100/85'
                      : 'border border-transparent hover:bg-slate-800/45'
                  }`}
                >
                  <code className="font-mono text-[11px] leading-snug truncate min-w-0">
                    {segments}
                  </code>
                  <span
                    className={`shrink-0 inline-flex items-center gap-1 text-[10px] font-sans ${sourceColorClass}`}
                  >
                    {cand.source === 'history' || cand.source === 'shared_history' ? (
                      <History className="w-2.5 h-2.5 opacity-80" />
                    ) : cand.source === 'snippet' ? (
                      <Code2 className="w-2.5 h-2.5 opacity-80" />
                    ) : cand.source === 'pack' ? (
                      <Package className="w-2.5 h-2.5 opacity-80" />
                    ) : (
                      <Terminal className="w-2.5 h-2.5 opacity-80" />
                    )}
                    <span>{sourceLabel}</span>
                  </span>
                </button>
              );
            })}
          </div>
          <div
            className={`mt-1 pt-1 px-1.5 flex items-center justify-between gap-2 border-t text-[10px] font-sans ${
              theme.isLight
                ? 'border-slate-200/80 text-slate-400'
                : 'border-slate-800/75 text-slate-500/85'
            }`}
          >
            <span className="truncate">
              {ghostListIdx >= 0 ? t('ghost_list_hint_active') : t('ghost_list_hint_passive')}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <span className="tabular-nums opacity-80">
                {ghostListIdx >= 0
                  ? `${ghostListIdx + 1}/${ghostCandidates.length}`
                  : ghostCandidates.length}
              </span>
              <button
                type="button"
                onClick={onToggleGhostListAutoShow}
                title={
                  ghostListAutoShow
                    ? t('ghost_list_mode_auto_tip')
                    : t('ghost_list_mode_manual_tip')
                }
                className={`p-0.5 rounded transition-colors cursor-pointer ${
                  theme.isLight
                    ? 'hover:bg-slate-200/70 text-slate-400 hover:text-slate-600'
                    : 'hover:bg-slate-800/80 text-slate-500 hover:text-slate-300'
                }`}
              >
                {ghostListAutoShow ? (
                  <Eye className="w-3 h-3" />
                ) : (
                  <EyeOff className="w-3 h-3" />
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Tab completion candidate floating popover */}
      {activeTabCandidates.length > 1 && (
        <div className="flex flex-col py-1.5 px-2.5 mb-2 bg-[#09101d]/95 border border-cyan-800/80 rounded-md text-xs select-none shadow-2xl backdrop-blur-md">
          <div className="flex items-center justify-between pb-1.5 mb-1 border-b border-slate-800/80">
            <span className="text-cyan-400 font-semibold text-[11px] flex items-center gap-1 flex-shrink-0">
              <span>⚡ {t('tab_candidates_label')} ({activeTabCandidates.length}):</span>
            </span>
            <div className="flex items-center gap-2 flex-shrink-0">
              <span className="text-[10px] text-slate-400 select-none hidden sm:inline">
                {t('tab_candidates_nav')}
              </span>
              <button
                type="button"
                onClick={onDismissTabCandidates}
                className="text-[11px] text-slate-500 hover:text-slate-200 px-1 cursor-pointer font-bold"
                title={t('close_esc')}
              >
                ✕
              </button>
            </div>
          </div>
          <div
            ref={candidatesListRef}
            className="relative flex items-center gap-1.5 flex-wrap max-h-36 overflow-y-auto pr-1 py-0.5 scroll-smooth"
          >
            {activeTabCandidates.map((cand, idx) => (
              <button
                key={`${cand}-${idx}`}
                data-cand-idx={idx}
                type="button"
                onClick={() => onSelectTabCandidate(cand)}
                className={`px-2 py-0.5 rounded text-[11px] font-mono transition-all cursor-pointer ${
                  selectedCandidateIndex === idx
                    ? 'bg-cyan-500 text-slate-950 font-bold shadow-[0_0_8px_rgba(6,182,212,0.8)] ring-1 ring-cyan-200 scale-105'
                    : 'bg-slate-800/80 hover:bg-slate-700/80 text-slate-300 border border-slate-700/60'
                }`}
                title={t('tab_hint_tooltip')}
              >
                {cand}
              </button>
            ))}
          </div>
        </div>
      )}
    </>
  );
});
