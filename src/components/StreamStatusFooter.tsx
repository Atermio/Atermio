import React from 'react';
import {
  RotateCcw,
  Terminal,
  ShieldCheck,
  ShieldAlert,
  Paperclip,
  BookOpen,
  Wrench,
  Zap,
  Sparkles,
  X,
} from 'lucide-react';
import type { AiConfig, AiSkill, ApprovalMode } from '../types';
import { isIndustrialTheme, type ThemeConfig } from '../utils/theme';
import { useI18n } from '../utils/i18n';
import { getLocalizedSkillText } from '../utils/aiSkills';
import { AI_ATTACHMENT_FILE_ACCEPT } from '../utils/aiAttachmentLoader';

export interface StreamStatusFooterProps {
  theme: ThemeConfig;
  isAgentActive: boolean;
  isSplitMode?: boolean;
  unifiedNestingDepth: number;
  unifiedSessionChain: string;
  approvalMode: ApprovalMode;
  onSetApprovalMode: (mode: ApprovalMode) => void;
  onClearHistory: () => void;
  // Multimodal attachments
  attachFileInputRef: React.RefObject<HTMLInputElement | null>;
  pendingAttachmentCount: number;
  onAttachFiles: (files: File[]) => void;
  // KB / Agent Tools / Skills / Auto-Review
  kbEnabled: boolean;
  onToggleKb: () => void;
  agentToolsEnabled: boolean;
  onToggleAgentTools: () => void;
  savedSkills: AiSkill[];
  skillsPopoverOpen: boolean;
  skillsPopoverRef: React.RefObject<HTMLDivElement | null>;
  skillsBtnRef: React.RefObject<HTMLButtonElement | null>;
  onToggleSkillsPopover: () => void;
  onCloseSkillsPopover: () => void;
  onPickSkill: (slashCommand: string) => void;
  autoReview: boolean;
  onToggleAutoReview: () => void;
  // AI provider status pill
  aiConfig: AiConfig;
  onOpenSettings?: () => void;
}

/**
 * Slim bottom 28px status bar and floating custom AI Skills picker popover for AgentStreamView.
 */
export const StreamStatusFooter: React.FC<StreamStatusFooterProps> = React.memo(({
  theme,
  isAgentActive,
  isSplitMode,
  unifiedNestingDepth,
  unifiedSessionChain,
  approvalMode,
  onSetApprovalMode,
  onClearHistory,
  attachFileInputRef,
  pendingAttachmentCount,
  onAttachFiles,
  kbEnabled,
  onToggleKb,
  agentToolsEnabled,
  onToggleAgentTools,
  savedSkills,
  skillsPopoverOpen,
  skillsPopoverRef,
  skillsBtnRef,
  onToggleSkillsPopover,
  onCloseSkillsPopover,
  onPickSkill,
  autoReview,
  onToggleAutoReview,
  aiConfig,
  onOpenSettings,
}) => {
  const { t, lang } = useI18n();
  const industrial = isIndustrialTheme(theme);

  const base = (aiConfig.baseUrl || '').trim();
  const isLocalKeyless =
    /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1)(?::\d+)?/i.test(base) ||
    /11434/.test(base);
  const isAiConfigured = Boolean(
    aiConfig.enabled &&
      base.length > 0 &&
      (aiConfig.model || '').trim().length > 0 &&
      ((aiConfig.apiKey || '').trim().length > 0 || isLocalKeyless)
  );
  const aiDotClass = !aiConfig.enabled
    ? 'bg-slate-500'
    : isAiConfigured
    ? 'bg-emerald-500'
    : 'bg-amber-400';
  const aiStatusLabel = !aiConfig.enabled
    ? t('ai_status_disabled')
    : isAiConfigured
    ? t('ai_status_ready')
    : t('ai_status_unconfigured');

  return (
    <>
      {/* Floating Custom Skills Quick Picker Popover */}
      {skillsPopoverOpen && isAgentActive && (
        <div
          ref={skillsPopoverRef}
          className="absolute bottom-8 right-6 z-50 w-72 rounded-xl bg-[#0d1424]/98 border border-slate-700/90 shadow-2xl p-2 space-y-1 text-xs backdrop-blur-md select-none"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="px-2 py-1 flex items-center justify-between border-b border-slate-800">
            <span className="font-semibold text-indigo-300 flex items-center gap-1.5">
              <Zap className="w-3.5 h-3.5 text-amber-400" />
              <span>{t('ai_skills_tab')}</span>
            </span>
            <button
              type="button"
              onClick={onCloseSkillsPopover}
              className="text-slate-400 hover:text-slate-200 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="max-h-52 overflow-y-auto space-y-1 py-0.5">
            {savedSkills
              .filter((s) => s.enabled)
              .map((skill) => {
                const loc = getLocalizedSkillText(skill, lang);
                return (
                  <button
                    key={skill.id}
                    type="button"
                    onClick={() => onPickSkill(skill.slashCommand)}
                    title={loc.description}
                    className="w-full px-2.5 py-1.5 rounded-lg hover:bg-slate-800/90 text-left flex flex-col gap-0.5 transition-colors cursor-pointer"
                  >
                    <div className="flex items-center justify-between">
                      <code className="text-[11px] font-mono text-indigo-300 font-semibold">
                        {skill.slashCommand}
                      </code>
                      <span className="text-[10px] text-slate-500 uppercase">{skill.scope}</span>
                    </div>
                    <span className="text-[11px] text-slate-300 truncate">{loc.name}</span>
                  </button>
                );
              })}
          </div>
        </div>
      )}

      {/* Slim bottom status bar (28px) */}
      <div
        className="h-7 border-t px-3 flex items-center justify-between text-xs select-none flex-shrink-0 whitespace-nowrap overflow-x-auto overflow-y-hidden custom-scrollbar"
        style={{
          backgroundColor: theme.ui.topbarBg,
          borderColor: theme.ui.borderColor,
          color: theme.ui.textColor,
        }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onClearHistory}
            className="flex items-center gap-1 text-slate-500 hover:text-slate-300 transition-colors cursor-pointer text-[11px] whitespace-nowrap flex-shrink-0"
            title={t('clear_screen_tip')}
          >
            <RotateCcw className="w-2.5 h-2.5" />
            <span>{t('clear_screen')}</span>
          </button>
          {unifiedNestingDepth > 0 && unifiedSessionChain && (
            <span
              className={`inline-flex items-center gap-1 px-1.5 py-0.2 rounded border font-mono text-[10px] truncate max-w-[320px] select-none ${
                theme.isLight
                  ? 'bg-cyan-50 border-cyan-200 text-cyan-700'
                  : 'bg-cyan-950/60 border-cyan-500/35 text-cyan-300'
              }`}
              title={`${t('approval_target_host_tip')}: ${unifiedSessionChain}`}
            >
              <Terminal className="w-2.5 h-2.5 flex-shrink-0" />
              <span className="truncate">{unifiedSessionChain}</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 whitespace-nowrap flex-shrink-0">
          {isAgentActive && (
            <div
              className={`flex items-center rounded border p-0.5 text-[11px] whitespace-nowrap flex-shrink-0 leading-none ${
                industrial
                  ? theme.isLight
                    ? 'bg-[#eaeef2] border-[#d0d7de]'
                    : 'bg-[#1a1a1e] border-[#2c2c32]'
                  : theme.isLight
                  ? 'bg-slate-100 border-indigo-200'
                  : 'bg-slate-900/90 border-indigo-500/30'
              }`}
            >
              <span
                className={`inline-flex items-center gap-1 pl-1.5 pr-0.5 text-[10px] font-semibold whitespace-nowrap flex-shrink-0 ${
                  industrial
                    ? theme.isLight
                      ? 'text-slate-600'
                      : 'text-zinc-400'
                    : theme.isLight
                    ? 'text-indigo-700'
                    : 'text-indigo-300'
                }`}
              >
                <ShieldCheck
                  className={`w-2.5 h-2.5 ${
                    industrial
                      ? 'text-current opacity-80'
                      : theme.isLight
                      ? 'text-indigo-600'
                      : 'text-indigo-400'
                  }`}
                />
                <span>{t('approval_label')}:</span>
              </span>
              <button
                type="button"
                onClick={() => onSetApprovalMode('manual')}
                className={`px-1.5 py-0.5 rounded transition-all cursor-pointer whitespace-nowrap flex-shrink-0 text-[10px] ${
                  approvalMode === 'manual'
                    ? industrial
                      ? theme.isLight
                        ? 'bg-white text-slate-900 font-semibold border border-[#c8d1da]'
                        : 'bg-[#2e2e36] text-zinc-100 font-medium'
                      : theme.isLight
                      ? 'bg-white text-slate-800 font-semibold shadow-xs border border-slate-300'
                      : 'bg-slate-700 text-slate-100 font-medium shadow-xs'
                    : theme.isLight
                    ? 'text-slate-600 hover:text-slate-900'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                title={t('mode_manual_title')}
              >
                {t('approval_manual_short')}
              </button>
              <button
                type="button"
                onClick={() => onSetApprovalMode('safe')}
                className={`flex items-center gap-1 px-1.5 py-0.5 rounded transition-all cursor-pointer whitespace-nowrap flex-shrink-0 text-[10px] ${
                  approvalMode === 'safe'
                    ? 'bg-blue-600 text-white font-medium'
                    : theme.isLight
                    ? 'text-slate-600 hover:text-slate-900'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                title={t('mode_safe_title')}
              >
                <ShieldCheck
                  className={`w-2.5 h-2.5 ${
                    industrial ? 'text-current opacity-85' : 'text-blue-300'
                  }`}
                />
                <span>{t('approval_safe_short')}</span>
              </button>
              <button
                type="button"
                onClick={() => onSetApprovalMode('full')}
                className={`flex items-center gap-1 px-1.5 py-0.5 rounded transition-all cursor-pointer whitespace-nowrap flex-shrink-0 text-[10px] ${
                  approvalMode === 'full'
                    ? industrial
                      ? 'bg-emerald-700 text-white font-medium'
                      : 'bg-emerald-600 text-white font-medium shadow-xs'
                    : theme.isLight
                    ? 'text-slate-600 hover:text-slate-900'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                title={t('mode_full_title')}
              >
                <ShieldAlert
                  className={`w-2.5 h-2.5 ${
                    industrial ? 'text-current opacity-85' : 'text-emerald-300'
                  }`}
                />
                <span>{t('approval_full_short')}</span>
              </button>
            </div>
          )}

          {isAgentActive && (
            <>
              <input
                ref={attachFileInputRef}
                type="file"
                multiple
                accept={AI_ATTACHMENT_FILE_ACCEPT}
                onChange={(e) => {
                  const files = Array.from(e.target.files || []);
                  if (files.length > 0) onAttachFiles(files);
                  e.target.value = '';
                }}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => attachFileInputRef.current?.click()}
                className={`flex items-center gap-1 ${isSplitMode ? 'px-1.5' : 'px-2'} py-0.5 rounded border text-[10px] leading-tight transition-colors cursor-pointer whitespace-nowrap flex-shrink-0 ${
                  pendingAttachmentCount > 0
                    ? industrial
                      ? 'bg-blue-600 text-white border-blue-600 font-medium'
                      : 'bg-indigo-600 text-white border-indigo-500 font-semibold'
                    : industrial
                    ? theme.isLight
                      ? 'bg-white border-[#d0d7de] text-slate-700 hover:bg-[#f3f4f6] hover:text-slate-900'
                      : 'bg-[#1e1e22] border-[#2e2e34] text-zinc-300 hover:bg-[#27272c] hover:text-zinc-100'
                    : 'bg-slate-900 border-slate-800 text-slate-300 hover:text-white hover:border-indigo-500/50'
                }`}
                title={t('ai_attach_tip')}
              >
                <Paperclip className={`w-2.5 h-2.5 ${industrial ? 'text-current opacity-80' : 'text-indigo-400'}`} />
                {!isSplitMode ? (
                  <span>
                    {t('ai_attach_btn')}
                    {pendingAttachmentCount > 0 ? ` (${pendingAttachmentCount})` : ''}
                  </span>
                ) : pendingAttachmentCount > 0 ? (
                  <span>{pendingAttachmentCount}</span>
                ) : null}
              </button>

              <button
                type="button"
                onClick={onToggleKb}
                className={`flex items-center gap-1 ${isSplitMode ? 'px-1.5' : 'px-2'} py-0.5 rounded border text-[10px] leading-tight transition-colors cursor-pointer whitespace-nowrap flex-shrink-0 ${
                  industrial
                    ? kbEnabled
                      ? theme.isLight
                        ? 'bg-white border-[#c8d1da] text-slate-800 font-medium hover:bg-[#f3f4f6]'
                        : 'bg-[#222227] border-[#383842] text-zinc-200 font-medium hover:bg-[#2a2a30]'
                      : theme.isLight
                      ? 'bg-transparent border-[#d0d7de] text-slate-500 hover:bg-[#f3f4f6]'
                      : 'bg-transparent border-[#2a2a30] text-zinc-500 hover:text-zinc-300'
                    : kbEnabled
                    ? theme.isLight
                      ? 'bg-emerald-100 border-emerald-300 text-emerald-900 font-semibold'
                      : 'bg-emerald-950/60 border-emerald-700/60 text-emerald-300'
                    : theme.isLight
                    ? 'bg-slate-100 border-slate-300 text-slate-600'
                    : 'bg-slate-900 border-slate-800 text-slate-500'
                }`}
                title={`KB · ${t('kb_enable_desc')}`}
              >
                {industrial && kbEnabled && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />}
                <BookOpen className="w-2.5 h-2.5 opacity-80" />
                {!isSplitMode && <span>KB</span>}
              </button>

              <button
                type="button"
                onClick={onToggleAgentTools}
                className={`flex items-center gap-1 ${isSplitMode ? 'px-1.5' : 'px-2'} py-0.5 rounded border text-[10px] leading-tight transition-colors cursor-pointer whitespace-nowrap flex-shrink-0 ${
                  industrial
                    ? agentToolsEnabled
                      ? theme.isLight
                        ? 'bg-white border-[#c8d1da] text-slate-800 font-medium hover:bg-[#f3f4f6]'
                        : 'bg-[#222227] border-[#383842] text-zinc-200 font-medium hover:bg-[#2a2a30]'
                      : theme.isLight
                      ? 'bg-transparent border-[#d0d7de] text-slate-500 hover:bg-[#f3f4f6]'
                      : 'bg-transparent border-[#2a2a30] text-zinc-500 hover:text-zinc-300'
                    : agentToolsEnabled
                    ? 'bg-emerald-950/60 border-emerald-700/60 text-emerald-300'
                    : 'bg-slate-900 border-slate-800 text-slate-500'
                }`}
                title={`${t('ai_tools_label')}: ${agentToolsEnabled ? t('status_on') : t('status_off')} · ${t('ai_tools_tip')}`}
              >
                {industrial && agentToolsEnabled && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />}
                <Wrench className="w-2.5 h-2.5 opacity-80" />
                {!isSplitMode && (
                  <span>
                    {t('ai_tools_label')}: {agentToolsEnabled ? t('status_on') : t('status_off')}
                  </span>
                )}
              </button>

              <div className="relative">
                <button
                  ref={skillsBtnRef}
                  type="button"
                  onClick={onToggleSkillsPopover}
                  className={`flex items-center gap-1 ${isSplitMode ? 'px-1.5' : 'px-2'} py-0.5 rounded border text-[10px] leading-tight transition-colors cursor-pointer whitespace-nowrap flex-shrink-0 ${
                    skillsPopoverOpen
                      ? industrial
                        ? 'bg-blue-600 text-white border-blue-600 font-medium'
                        : 'bg-indigo-600 text-white border-indigo-500'
                      : industrial
                      ? theme.isLight
                        ? 'bg-white border-[#d0d7de] text-slate-700 hover:bg-[#f3f4f6] hover:text-slate-900'
                        : 'bg-[#1e1e22] border-[#2e2e34] text-zinc-300 hover:bg-[#27272c] hover:text-zinc-100'
                      : 'bg-slate-900 border-slate-800 text-indigo-300 hover:border-indigo-500/50'
                  }`}
                  title={`${t('ai_skills_btn')} · ${t('ai_skills_tip')}`}
                >
                  <Zap className={`w-2.5 h-2.5 ${industrial ? 'text-current opacity-80' : 'text-amber-400'}`} />
                  {!isSplitMode && <span>{t('ai_skills_btn')}</span>}
                </button>
              </div>
            </>
          )}

          {isAgentActive && (
            <button
              type="button"
              onClick={onToggleAutoReview}
              className={`flex items-center gap-1 ${isSplitMode ? 'px-1.5' : 'px-2'} py-0.5 rounded border text-[10px] leading-tight transition-colors cursor-pointer whitespace-nowrap flex-shrink-0 ${
                industrial
                  ? autoReview
                    ? theme.isLight
                      ? 'bg-white border-[#c8d1da] text-slate-800 font-medium hover:bg-[#f3f4f6]'
                      : 'bg-[#222227] border-[#383842] text-zinc-200 font-medium hover:bg-[#2a2a30]'
                    : theme.isLight
                    ? 'bg-transparent border-[#d0d7de] text-slate-500 hover:bg-[#f3f4f6]'
                    : 'bg-transparent border-[#2a2a30] text-zinc-500 hover:text-zinc-300'
                  : autoReview
                  ? theme.isLight
                    ? 'bg-cyan-100 border-cyan-300 text-cyan-900 font-semibold'
                    : 'bg-cyan-950/60 border-cyan-700/60 text-cyan-300'
                  : theme.isLight
                  ? 'bg-slate-100 border-slate-300 text-slate-600'
                  : 'bg-slate-900 border-slate-800 text-slate-500'
              }`}
              title={`${t('review_label')}: ${autoReview ? t('status_on') : t('status_off')} · ${t('auto_review_toggle_tip')}`}
            >
              {industrial && autoReview && <span className="w-1.5 h-1.5 rounded-full bg-blue-500 shrink-0" />}
              {isSplitMode && <Sparkles className="w-2.5 h-2.5" />}
              {!isSplitMode && (
                <span>
                  {t('review_label')}: {autoReview ? t('status_on') : t('status_off')}
                </span>
              )}
            </button>
          )}

          {isAgentActive && (
            <span
              className={`w-px h-3 mx-0.5 flex-shrink-0 ${
                theme.isLight ? 'bg-slate-300' : 'bg-slate-800'
              }`}
            />
          )}

          <button
            type="button"
            onClick={onOpenSettings}
            className={`flex items-center gap-1 transition-colors cursor-pointer text-[10px] whitespace-nowrap flex-shrink-0 ml-0.5 ${
              aiConfig.enabled && !isAiConfigured
                ? 'text-amber-300/90 hover:text-amber-200'
                : 'text-slate-400 hover:text-slate-200'
            }`}
            title={t('ai_settings_status_tip')}
          >
            <span className={`w-1.5 h-1.5 rounded-full ${aiDotClass}`} />
            <span>{aiStatusLabel}</span>
          </button>
        </div>
      </div>
    </>
  );
});
