import { useCallback, useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import type { AgentToolStepSummary, AiAttachment, AiSkill } from '../types';
import { getSavedAiSkills, isAiToolsEnabled } from '../utils/aiSkills';
import { getKbConfig } from '../utils/aiEcosystem';
import { ignoreNonFatal } from '../utils/errorHandling';
import {
  loadBrowserFilesAsAiAttachments,
  loadLocalPathsAsAiAttachments,
  type AttachmentLoadSummary,
} from '../utils/aiAttachmentLoader';

export interface LiveAgentToolStep extends AgentToolStepSummary {
  step_id: string;
}

/**
 * Manages multimodal pending attachments, AI Skills picker popover & storage sync,
 * KB/Tools toggle synchronization, and real-time `agent-tool-step` event traces.
 */
export function useStreamSkillsAndAttachments(sessionId: string, isAiThinking: boolean) {
  const [liveAgentToolSteps, setLiveAgentToolSteps] = useState<LiveAgentToolStep[]>([]);
  const [pendingAttachments, setPendingAttachments] = useState<AiAttachment[]>([]);
  const [agentToolsEnabled, setAgentToolsEnabledState] = useState<boolean>(() => isAiToolsEnabled());
  const [kbEnabled, setKbEnabledState] = useState<boolean>(() => getKbConfig().enabled);
  const [savedSkills, setSavedSkills] = useState<AiSkill[]>(() => getSavedAiSkills());
  const [skillsPopoverOpen, setSkillsPopoverOpen] = useState<boolean>(false);

  const skillsPopoverRef = useRef<HTMLDivElement>(null);
  const skillsBtnRef = useRef<HTMLButtonElement>(null);
  const attachFileInputRef = useRef<HTMLInputElement>(null);

  // Auto-hide Skills quick picker popover on outside click, focus loss, or Escape
  useEffect(() => {
    if (!skillsPopoverOpen) return;
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (skillsPopoverRef.current?.contains(target) || skillsBtnRef.current?.contains(target))
      ) {
        return;
      }
      setSkillsPopoverOpen(false);
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSkillsPopoverOpen(false);
      }
    };
    const handleWindowBlur = () => setSkillsPopoverOpen(false);
    document.addEventListener('mousedown', handleOutside, true);
    document.addEventListener('keydown', handleKey, true);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('mousedown', handleOutside, true);
      document.removeEventListener('keydown', handleKey, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [skillsPopoverOpen]);

  useEffect(() => {
    const syncSkills = () => {
      setSavedSkills(getSavedAiSkills());
      setAgentToolsEnabledState(isAiToolsEnabled());
      setKbEnabledState(getKbConfig().enabled);
    };
    window.addEventListener('aiterminal_skills_updated', syncSkills);
    window.addEventListener('aiterminal_kb_updated', syncSkills);
    window.addEventListener('aiterminal_backup_imported', syncSkills);
    return () => {
      window.removeEventListener('aiterminal_skills_updated', syncSkills);
      window.removeEventListener('aiterminal_kb_updated', syncSkills);
      window.removeEventListener('aiterminal_backup_imported', syncSkills);
    };
  }, []);

  // Reset live tool trace whenever AI thinking ends, and listen to real-time agent-tool-step events
  useEffect(() => {
    if (!isAiThinking) {
      setLiveAgentToolSteps([]);
      return;
    }
    let disposed = false;
    let unlisten: (() => void) | null = null;
    listen<{
      session_id: string;
      step_id: string;
      tool_name: string;
      action?: string;
      status: 'running' | 'ok' | 'error';
      summary: string;
      duration_ms: number;
    }>('agent-tool-step', (ev) => {
      if (disposed || !ev.payload) return;
      const p = ev.payload;
      if (p.session_id && p.session_id !== sessionId) return;
      setLiveAgentToolSteps((prev) => {
        const idx = prev.findIndex((item) => item.step_id === p.step_id);
        const entry: LiveAgentToolStep = {
          step_id: p.step_id,
          tool_name: p.tool_name,
          action: p.action,
          status: p.status,
          summary: p.summary,
          duration_ms: p.duration_ms,
        };
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = entry;
          return copy;
        }
        return [...prev, entry];
      });
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(ignoreNonFatal('useStreamSkillsAndAttachments'));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [isAiThinking, sessionId]);

  const addFilesAsAttachments = useCallback(async (files: File[]): Promise<AttachmentLoadSummary> => {
    const summary = await loadBrowserFilesAsAiAttachments(files);
    if (summary.attachments.length > 0) {
      setPendingAttachments((prev) => [...prev, ...summary.attachments]);
    }
    return summary;
  }, []);

  const addFileAsAttachment = useCallback(
    (file: File) => {
      void addFilesAsAttachments([file]);
    },
    [addFilesAsAttachments]
  );

  const addLocalPathsAsAttachments = useCallback(async (paths: string[]): Promise<AttachmentLoadSummary> => {
    const summary = await loadLocalPathsAsAiAttachments(paths);
    if (summary.attachments.length > 0) {
      setPendingAttachments((prev) => [...prev, ...summary.attachments]);
    }
    return summary;
  }, []);

  return {
    liveAgentToolSteps,
    pendingAttachments,
    setPendingAttachments,
    agentToolsEnabled,
    setAgentToolsEnabledState,
    kbEnabled,
    setKbEnabledState,
    savedSkills,
    skillsPopoverOpen,
    setSkillsPopoverOpen,
    skillsPopoverRef,
    skillsBtnRef,
    attachFileInputRef,
    addFileAsAttachment,
    addFilesAsAttachments,
    addLocalPathsAsAttachments,
  };
}
