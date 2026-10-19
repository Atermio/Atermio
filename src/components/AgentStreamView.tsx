import React, { useState, useRef, useEffect } from 'react';
import { Session, AiConfig, AiSuggestion, ExecutionReview, StreamBlock, CommandOutputResult, ApprovalMode, TabCompletionResult } from '../types';
import { AiApprovalBlock } from './AiApprovalBlock';
import { AiReviewBlock } from './AiReviewBlock';
import { TerminalContextMenu } from './TerminalContextMenu';
import { isAiIntent } from '../utils/aiIntent';
import { renderTerminalColorizedOutput } from '../utils/terminalColorizer';
import { invoke } from '@tauri-apps/api/core';
import { Bot, Loader2, RotateCcw, XCircle, ShieldCheck, ShieldAlert } from 'lucide-react';

interface AgentStreamViewProps {
  session: Session;
  aiConfig: AiConfig;
  isAgentActive?: boolean;
  onToggleAgent?: () => void;
  onOpenSettings?: () => void;
}

export const AgentStreamView: React.FC<AgentStreamViewProps> = ({
  session,
  aiConfig,
  isAgentActive = true,
  onToggleAgent,
  onOpenSettings,
}) => {
  const [blocks, setBlocks] = useState<StreamBlock[]>([
    {
      id: 'welcome-block',
      type: 'user_prompt',
      timestamp: Date.now(),
      data: {
        promptText: '欢迎使用 AITerminal 终端 (已就绪)',
        isAiIntent: true,
        isWelcome: true,
      },
    },
  ]);

  const [input, setInput] = useState<string>('');
  const [isAiThinking, setIsAiThinking] = useState<boolean>(false);
  const [isExecuting, setIsExecuting] = useState<boolean>(false);
  const [isAiReviewing, setIsAiReviewing] = useState<boolean>(false);
  const [autoReview, setAutoReview] = useState<boolean>(aiConfig.autoReviewResult ?? true);
  const [agentStep, setAgentStep] = useState<number>(1);

  // 互斥审批模式 ('manual' | 'safe' | 'full')
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(() => {
    const saved = localStorage.getItem('aiterminal_approval_mode') as ApprovalMode | null;
    if (saved === 'safe' || saved === 'full' || saved === 'manual') {
      return saved;
    }
    return localStorage.getItem('aiterminal_auto_approve') === 'true' ? 'full' : 'manual';
  });

  // 补全风格：'linux' (默认，按一次Tab无歧义或补全公共前缀，500ms内连按两次Tab在终端输出区列出所有候选) vs 'powershell' (Tab轮流替换)
  const [completionStyle, setCompletionStyle] = useState<'linux' | 'powershell'>(() => {
    return (localStorage.getItem('aiterminal_completion_style') as 'linux' | 'powershell') || 'linux';
  });

  // 连续按 Tab 计时与候选词缓存
  const lastTabTimeRef = useRef<number>(0);
  const lastTabCandidatesRef = useRef<string[]>([]);
  const tabCycleIndexRef = useRef<number>(0);
  const tabReplaceRangeRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });

  // Context Menu state
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; hasSelection: boolean } | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const activeGoalRef = useRef<string>('');
  const runningExecutionIdRef = useRef<string | null>(null);

  // Command history stack for Up/Down arrows
  const historyRef = useRef<string[]>([]);
  const historyIndexRef = useRef<number>(-1);

  useEffect(() => {
    if (aiConfig.autoReviewResult !== undefined) {
      setAutoReview(aiConfig.autoReviewResult);
    }
  }, [aiConfig]);

  // 严格安全的自动滚动：有新输出时滚动到底部，但如果用户正在用鼠标选中文本，则不打扰用户
  const scrollToBottom = (force: boolean = false) => {
    const sel = window.getSelection();
    if (!force && sel && sel.toString().length > 0) {
      return;
    }
    setTimeout(() => {
      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
      }
    }, 25);
  };

  // 当 blocks 发生任何变更或内容刷新时自动滚动
  useEffect(() => {
    scrollToBottom();
  }, [blocks]);

  // 当执行、思考或复盘结束时，确保视口完全滚动到底部并安全聚焦
  useEffect(() => {
    if (!isExecuting && !isAiThinking && !isAiReviewing) {
      scrollToBottom(true);
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [isExecuting, isAiThinking, isAiReviewing]);

  /**
   * 容器点击处理：
   * 只有在未选中文本且未点击按钮时，才安全聚焦输入框，绝不触发意外滚动
   */
  const handleContainerClick = (e: React.MouseEvent) => {
    const sel = window.getSelection();
    if (sel && sel.toString().length > 0) {
      return;
    }
    const target = e.target as HTMLElement;
    if (target.closest('button') || target.closest('input') || target.closest('[role="menu"]')) {
      return;
    }
    inputRef.current?.focus({ preventScroll: true });
  };

  // 右键上下文菜单
  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const sel = window.getSelection()?.toString()?.trim() || '';
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      hasSelection: sel.length > 0,
    });
  };

  // 手动取消正在执行的命令，防止进程卡死
  const handleCancelExecution = async (blockId: string) => {
    try {
      await invoke('cancel_system_command', { executionId: blockId });
    } catch (err) {
      console.error('Cancel command error:', err);
    }

    setBlocks((prev) =>
      prev.map((b) =>
        b.id === blockId
          ? {
              ...b,
              data: {
                ...b.data,
                status: 'cancelled',
                output: b.data.output
                  ? `${b.data.output}\n(命令已被用户手动终止)`
                  : '(命令已被用户手动终止)',
              },
            }
          : b
      )
    );

    setIsExecuting(false);
    runningExecutionIdRef.current = null;
    scrollToBottom(true);
    inputRef.current?.focus({ preventScroll: true });
  };

  /**
   * 运行终端命令
   * @param command 待执行命令
   * @param goal 对应运维目标
   * @param isAiTriggered 是否由 AI 交互行为触发（常规命令执行为 false，绝不触发 AI 复盘！）
   */
  const executeCommand = async (command: string, goal: string, isAiTriggered: boolean = false) => {
    if (!command.trim()) return;

    const outputBlockId = `output-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    runningExecutionIdRef.current = outputBlockId;

    const newOutputBlock: StreamBlock = {
      id: outputBlockId,
      type: 'command_output',
      timestamp: Date.now(),
      data: {
        command,
        output: '',
        status: 'running',
      },
    };

    setBlocks((prev) => [...prev, newOutputBlock]);
    setIsExecuting(true);
    scrollToBottom(true);

    try {
      // 通过 Rust 后端执行器运行（强制 UTF-8 编码，消除乱码，支持按 ID 终止取消）
      const res: CommandOutputResult = await invoke('execute_system_command', {
        executionId: outputBlockId,
        command,
        cwd: null,
      });

      // 如果已被用户取消
      if (res.exit_code === 130) {
        setBlocks((prev) =>
          prev.map((b) =>
            b.id === outputBlockId
              ? {
                  ...b,
                  data: {
                    ...b.data,
                    output: res.stderr || '(命令已被用户手动终止)',
                    status: 'cancelled',
                    exitCode: 130,
                    durationMs: res.duration_ms,
                  },
                }
              : b
          )
        );
        scrollToBottom(true);
        return;
      }

      const fullOutput = res.stdout + (res.stderr ? (res.stdout ? '\n' : '') + res.stderr : '');
      const cleanOutput = fullOutput.trim() || '(命令执行完成，无输出)';

      // 更新输出结果
      setBlocks((prev) =>
        prev.map((b) => {
          if (b.id !== outputBlockId) return b;
          if (b.data.status === 'cancelled') return b;
          return {
            ...b,
            data: {
              ...b.data,
              output: cleanOutput,
              status: res.exit_code === 0 ? 'success' : 'error',
              exitCode: res.exit_code,
              durationMs: res.duration_ms,
            },
          };
        })
      );

      // 关键：命令执行完成后强制滚动到底部，确保完整输出立即可见
      scrollToBottom(true);

      // AI 复盘诊断：仅在主动调用 AI、自然语言交互或处于 Agent 自动化排障任务时触发！
      // 常规 shell 命令 (dir, ls, ping 等) 绝不触发 AI 复盘！
      if (isAiTriggered && isAgentActive && (autoReview || aiConfig.agentMode)) {
        setIsAiReviewing(true);
        scrollToBottom(true);
        try {
          const rev: ExecutionReview = await invoke('review_command_execution', {
            goal: goal || command,
            command,
            output: cleanOutput,
            apiKey: aiConfig.apiKey ? aiConfig.apiKey.trim() : null,
            baseUrl: aiConfig.baseUrl ? aiConfig.baseUrl.trim() : null,
            model: aiConfig.model ? aiConfig.model.trim() : null,
            systemPrompt: aiConfig.systemPrompt ? aiConfig.systemPrompt.trim() : null,
          });

          // 添加 5 列指标表格与诊断建议卡片
          const reviewBlockId = `review-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          setBlocks((prev) => [
            ...prev,
            {
              id: reviewBlockId,
              type: 'ai_review',
              timestamp: Date.now(),
              data: {
                review: rev,
                goal: goal || command,
                agentStep,
              },
            },
          ]);
          scrollToBottom(true);
        } catch (revErr) {
          console.error('Review error:', revErr);
        } finally {
          setIsAiReviewing(false);
          scrollToBottom(true);
        }
      }
    } catch (cmdErr) {
      setBlocks((prev) =>
        prev.map((b) =>
          b.id === outputBlockId
            ? {
                ...b,
                data: {
                  ...b.data,
                  output: `执行失败: ${cmdErr}`,
                  status: 'error',
                },
              }
            : b
        )
      );
      scrollToBottom(true);
    } finally {
      setIsExecuting(false);
      runningExecutionIdRef.current = null;
      setTimeout(() => {
        scrollToBottom(true);
        inputRef.current?.focus({ preventScroll: true });
      }, 30);
    }
  };

  // 提交输入
  const handleSubmit = async () => {
    const raw = input.trim();
    if (!raw || isExecuting || isAiThinking || isAiReviewing) return;

    // 存入历史记录
    historyRef.current.push(raw);
    historyIndexRef.current = historyRef.current.length;

    setInput('');
    const promptBlockId = `prompt-${Date.now()}`;

    // 如果处于纯 Shell 模式，所有输入一律作为标准 Shell 命令执行，绝不触发 AI 拦截！
    // 只有在 Agent 模式下，自然语言输入或携带 # ? @ai 前缀才视为 AI 意图！
    const isAi = isAgentActive && isAiIntent(raw);

    // 1. 将命令/输入行直接呈现在终端流中
    setBlocks((prev) => [
      ...prev,
      {
        id: promptBlockId,
        type: 'user_prompt',
        timestamp: Date.now(),
        data: {
          promptText: raw,
          isAiIntent: isAi,
        },
      },
    ]);
    scrollToBottom(true);

    activeGoalRef.current = raw;
    setAgentStep(1);

    if (isAi) {
      // 触发大模型思考与命令规划
      setIsAiThinking(true);
      try {
        const sug: AiSuggestion = await invoke('ask_ai', {
          prompt: raw,
          context: '',
          apiKey: aiConfig.apiKey ? aiConfig.apiKey.trim() : null,
          baseUrl: aiConfig.baseUrl ? aiConfig.baseUrl.trim() : null,
          model: aiConfig.model ? aiConfig.model.trim() : null,
          systemPrompt: aiConfig.systemPrompt ? aiConfig.systemPrompt.trim() : null,
        });

        // 嵌入 AI 审批卡片
        const approvalBlockId = `approval-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        setBlocks((prev) => [
          ...prev,
          {
            id: approvalBlockId,
            type: 'ai_approval',
            timestamp: Date.now(),
            data: {
              suggestion: sug,
              goal: raw,
              status: 'pending',
            },
          },
        ]);
        scrollToBottom(true);
      } catch (err) {
        setBlocks((prev) => [
          ...prev,
          {
            id: `error-${Date.now()}`,
            type: 'command_output',
            timestamp: Date.now(),
            data: {
              command: 'AI 交互失败',
              output: `大模型调用错误: ${err}。请在左下角设置中检查 API 配置。`,
              status: 'error',
            },
          },
        ]);
        scrollToBottom(true);
      } finally {
        setIsAiThinking(false);
      }
    } else {
      // 常规纯 Shell 命令（如 dir, ls, ping, git 等）-> 直接执行，绝无任何 AI 规划提示与复盘！
      executeCommand(raw, raw, false);
    }
  };

  // 切换安全免审批模式（互斥：开启时关闭全免审批，再次点击返回手动）
  const handleToggleSafeApproval = () => {
    const nextMode: ApprovalMode = approvalMode === 'safe' ? 'manual' : 'safe';
    setApprovalMode(nextMode);
    localStorage.setItem('aiterminal_approval_mode', nextMode);
    localStorage.setItem('aiterminal_auto_approve', 'false');
  };

  // 切换全免审批模式（互斥：开启时关闭安全免审批，再次点击返回手动）
  const handleToggleFullApproval = () => {
    const nextMode: ApprovalMode = approvalMode === 'full' ? 'manual' : 'full';
    setApprovalMode(nextMode);
    localStorage.setItem('aiterminal_approval_mode', nextMode);
    localStorage.setItem('aiterminal_auto_approve', nextMode === 'full' ? 'true' : 'false');
  };

  // 将补全候选项格式化为终端原生整齐对齐的多列文本
  const formatTerminalColumns = (items: string[], maxLineWidth: number = 84): string => {
    if (items.length === 0) return '';
    const displayItems = items.length > 80 ? items.slice(0, 80) : items;
    const maxLen = Math.max(...displayItems.map((it) => it.length)) + 2;
    const cols = Math.max(1, Math.floor(maxLineWidth / maxLen));
    const rows: string[] = [];
    for (let i = 0; i < displayItems.length; i += cols) {
      const chunk = displayItems.slice(i, i + cols);
      rows.push(chunk.map((it) => it.padEnd(maxLen)).join(''));
    }
    if (items.length > 80) {
      rows.push(`... (共 ${items.length} 个候选匹配，仅展示前 80 个)`);
    }
    return rows.join('\n');
  };

  // 触发 Tab 补全（支持 Linux 双击列出风格 与 PowerShell 轮换风格）
  const handleTabPress = async (e: React.KeyboardEvent<HTMLInputElement>) => {
    e.preventDefault();
    const now = Date.now();
    const isDoubleTab = (now - lastTabTimeRef.current) < 500;
    const cursorPos = inputRef.current?.selectionStart ?? input.length;

    // 1. 双击 Tab (Linux 原生体验：如果有多个不确定补全，连按两次在终端输出区列出所有候选)
    if (isDoubleTab && lastTabCandidatesRef.current.length > 1) {
      lastTabTimeRef.current = 0;
      const listOutput = formatTerminalColumns(lastTabCandidatesRef.current);
      setBlocks((prev) => [
        ...prev,
        {
          id: `comp-${Date.now()}`,
          type: 'command_output',
          timestamp: Date.now(),
          data: {
            command: '',
            output: listOutput,
            status: 'success',
          },
        },
      ]);
      scrollToBottom(true);
      return;
    }

    // 2. PowerShell 轮流替换风格：如果处于 powershell 风格且已有候选项，继续按 Tab 轮换下一个
    if (completionStyle === 'powershell' && lastTabCandidatesRef.current.length > 1 && (now - lastTabTimeRef.current) < 1500) {
      const cands = lastTabCandidatesRef.current;
      const nextIdx = (tabCycleIndexRef.current + (e.shiftKey ? -1 : 1) + cands.length) % cands.length;
      tabCycleIndexRef.current = nextIdx;
      const cand = cands[nextIdx];
      const range = tabReplaceRangeRef.current;
      const nextInput = input.slice(0, range.start) + cand + input.slice(range.end);
      setInput(nextInput);
      tabReplaceRangeRef.current = { start: range.start, end: range.start + cand.length };
      lastTabTimeRef.current = now;
      setTimeout(() => {
        const pos = range.start + cand.length;
        inputRef.current?.setSelectionRange(pos, pos);
      }, 0);
      return;
    }

    // 3. 正常请求底层系统/PowerShell 原生补全
    try {
      const res: TabCompletionResult = await invoke('get_tab_completions', {
        input,
        cursorPos,
        cwd: null,
      });

      if (!res.candidates || res.candidates.length === 0) {
        lastTabCandidatesRef.current = [];
        lastTabTimeRef.current = 0;
        return;
      }

      lastTabCandidatesRef.current = res.candidates;
      tabReplaceRangeRef.current = { start: res.replace_start, end: res.replace_end };
      tabCycleIndexRef.current = 0;
      lastTabTimeRef.current = now;

      // 3.1 没有歧义（唯一匹配）：直接自动补全
      if (res.candidates.length === 1) {
        const cand = res.candidates[0];
        const nextInput = input.slice(0, res.replace_start) + cand + input.slice(res.replace_end);
        setInput(nextInput);
        const pos = res.replace_start + cand.length;
        setTimeout(() => {
          inputRef.current?.setSelectionRange(pos, pos);
        }, 0);
        lastTabCandidatesRef.current = [];
        lastTabTimeRef.current = 0;
        return;
      }

      // 3.2 多个匹配项：计算公共前缀
      let commonPrefix = res.candidates[0];
      for (let i = 1; i < res.candidates.length; i++) {
        while (!res.candidates[i].toLowerCase().startsWith(commonPrefix.toLowerCase())) {
          commonPrefix = commonPrefix.slice(0, -1);
          if (!commonPrefix) break;
        }
      }

      if (commonPrefix && commonPrefix.length > res.token.length) {
        // 有更长的公共前缀：自动补全到公共前缀
        const nextInput = input.slice(0, res.replace_start) + commonPrefix + input.slice(res.replace_end);
        setInput(nextInput);
        const newPos = res.replace_start + commonPrefix.length;
        tabReplaceRangeRef.current = { start: res.replace_start, end: newPos };
        setTimeout(() => {
          inputRef.current?.setSelectionRange(newPos, newPos);
        }, 0);
      } else {
        // 没有更长的公共前缀（存在歧义）：按一次 Tab 不补全，等待双击 Tab 或后续按键
        if (completionStyle === 'powershell') {
          // PowerShell 风格：将第一个候选项填入并允许轮换
          const cand = res.candidates[0];
          const nextInput = input.slice(0, res.replace_start) + cand + input.slice(res.replace_end);
          setInput(nextInput);
          tabReplaceRangeRef.current = { start: res.replace_start, end: res.replace_start + cand.length };
          setTimeout(() => {
            const pos = res.replace_start + cand.length;
            inputRef.current?.setSelectionRange(pos, pos);
          }, 0);
        }
      }
    } catch (err) {
      console.error('Tab completion error:', err);
    }
  };

  // 键盘快捷键处理
  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Tab') {
      handleTabPress(e);
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      lastTabTimeRef.current = 0;
      lastTabCandidatesRef.current = [];
      handleSubmit();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (historyRef.current.length === 0) return;
      if (historyIndexRef.current > 0) {
        historyIndexRef.current -= 1;
        setInput(historyRef.current[historyIndexRef.current]);
      } else if (historyIndexRef.current === 0) {
        setInput(historyRef.current[0]);
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (historyIndexRef.current < historyRef.current.length - 1) {
        historyIndexRef.current += 1;
        setInput(historyRef.current[historyIndexRef.current]);
      } else {
        historyIndexRef.current = historyRef.current.length;
        setInput('');
      }
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')) {
      lastTabTimeRef.current = 0;
      lastTabCandidatesRef.current = [];
      if (isExecuting && runningExecutionIdRef.current) {
        e.preventDefault();
        handleCancelExecution(runningExecutionIdRef.current);
        return;
      }
      if (input) {
        e.preventDefault();
        setBlocks((prev) => [
          ...prev,
          {
            id: `cancelled-${Date.now()}`,
            type: 'user_prompt',
            timestamp: Date.now(),
            data: {
              promptText: `${input}^C`,
              isAiIntent: false,
            },
          },
        ]);
        setInput('');
        scrollToBottom(true);
      }
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'l' || e.key === 'L')) {
      e.preventDefault();
      lastTabTimeRef.current = 0;
      lastTabCandidatesRef.current = [];
      handleClearHistory();
    }
  };

  // 审批卡片授权执行
  const handleApproveBlock = (blockId: string, cmd: string, goal: string) => {
    // 标记为已授权执行
    setBlocks((prev) =>
      prev.map((b) =>
        b.id === blockId
          ? {
              ...b,
              data: {
                ...b.data,
                status: 'approved',
              },
            }
          : b
      )
    );

    // AI 触发的执行，包含复盘与诊断
    executeCommand(cmd, goal, true);
  };

  // 审批卡片拒绝
  const handleCancelBlock = (blockId: string) => {
    setBlocks((prev) =>
      prev.map((b) =>
        b.id === blockId
          ? {
              ...b,
              data: {
                ...b.data,
                status: 'rejected',
              },
            }
          : b
      )
    );
    inputRef.current?.focus({ preventScroll: true });
  };

  // 清空终端流历史
  const handleClearHistory = () => {
    setBlocks([
      {
        id: `welcome-${Date.now()}`,
        type: 'user_prompt',
        timestamp: Date.now(),
        data: {
          promptText: '已清空终端会话历史。',
          isAiIntent: true,
          isWelcome: true,
        },
      },
    ]);
    scrollToBottom(true);
  };

  const isBusy = isExecuting || isAiThinking || isAiReviewing;

  return (
    <div
      className="flex-1 min-h-0 flex flex-col bg-[#090d16] text-slate-100 overflow-hidden font-mono select-text"
      onClick={handleContainerClick}
      onContextMenu={handleContextMenu}
    >
      {/* 终端主滚动视口 */}
      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-y-auto px-4 py-3 space-y-2.5 custom-scrollbar cursor-text"
      >
        {(() => {
          const lastReviewIndex = blocks.map((b) => b.type).lastIndexOf('ai_review');
          const lastApprovalIndex = blocks.map((b) => b.type).lastIndexOf('ai_approval');
          const lastPromptIndex = blocks.map((b) => b.type).lastIndexOf('user_prompt');

          return blocks.map((block, idx) => {
            if (block.type === 'user_prompt') {
              if (block.data.isWelcome) {
                return (
                  <div
                    key={block.id}
                    className="flex items-center gap-2 p-2 bg-blue-950/20 border border-blue-800/30 rounded text-xs text-blue-300 select-none mb-1"
                  >
                    <Bot className="w-3.5 h-3.5 text-cyan-400 flex-shrink-0" />
                    <span>{block.data.promptText}</span>
                  </div>
                );
              }

              return (
                <div key={block.id} className="flex items-start gap-2 pt-1 pb-0.5 select-text">
                  <div className="flex items-center gap-1.5 flex-shrink-0 text-slate-400 font-semibold text-xs select-none">
                    <span className="text-amber-400 font-bold">{session.user || 'baiyong'}</span>
                    <span className="text-cyan-400 font-bold">❯</span>
                  </div>
                  <div className="text-slate-100 text-xs font-mono font-medium leading-relaxed break-all select-text">
                    {block.data.promptText}
                  </div>
                </div>
              );
            }

            if (block.type === 'ai_approval') {
              // 关键保护：只有当前处于最新的审批卡片，且在此之后没有用户提交的新提示词时，才允许免审批自动执行！
              const isLatestActiveApproval = idx === lastApprovalIndex && lastApprovalIndex > lastPromptIndex;
              return (
                <div key={block.id} className="w-full my-1">
                  <AiApprovalBlock
                    id={block.id}
                    suggestion={block.data.suggestion}
                    goal={block.data.goal}
                    status={block.data.status}
                    autoApprove={approvalMode === 'full' && isLatestActiveApproval}
                    approvalMode={isLatestActiveApproval ? approvalMode : 'manual'}
                    onApprove={(cmd) => handleApproveBlock(block.id, cmd, block.data.goal)}
                    onFillIn={(cmd) => {
                      setInput(cmd);
                      inputRef.current?.focus({ preventScroll: true });
                    }}
                    onCancel={() => handleCancelBlock(block.id)}
                    onReExecute={(cmd) => executeCommand(cmd, block.data.goal, true)}
                  />
                </div>
              );
            }

            // 常规命令输出：不加任何方框背景包裹，纯原生终端文本流输出！
            if (block.type === 'command_output') {
              return (
                <div key={block.id} className="py-0.5 select-text">
                  {block.data.status === 'running' ? (
                    <div className="flex items-center justify-between py-1.5 px-3 my-1 rounded bg-[#101726] border border-cyan-800/60 shadow-md text-xs font-mono select-none">
                      <div className="flex items-center gap-2 text-cyan-400 min-w-0">
                        <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" />
                        <span className="text-slate-200 font-semibold flex-shrink-0">正在执行中...</span>
                        {block.data.command && (
                          <span className="text-slate-400 text-[11px] truncate max-w-[420px]">
                            {block.data.command}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => handleCancelExecution(block.id)}
                        className="flex items-center gap-1 px-2.5 py-1 rounded bg-rose-950/80 hover:bg-rose-900 border border-rose-600/70 text-rose-300 hover:text-white text-xs font-medium cursor-pointer transition-colors shadow-sm ml-2 flex-shrink-0"
                        title="手动取消并终止此命令 (支持快捷键 Ctrl+C)"
                      >
                        <XCircle className="w-3.5 h-3.5 text-rose-400" />
                        <span>取消执行</span>
                      </button>
                    </div>
                  ) : (
                    renderTerminalColorizedOutput(block.data.output)
                  )}
                </div>
              );
            }

            if (block.type === 'ai_review') {
              // 关键保护：只有当前处于最新的诊断卡片，且在此之后没有用户提交的新提示词时，才允许免审批自动流转！
              // 历史问题中遗留的下一步命令，绝不在后来开启免审批时意外执行！
              const isLatestActiveReview = idx === lastReviewIndex && lastReviewIndex > lastPromptIndex;
              return (
                <div key={block.id} className="w-full my-1">
                  <AiReviewBlock
                    id={block.id}
                    review={block.data.review}
                    goal={block.data.goal}
                    isAgentMode={isAgentActive}
                    agentStep={block.data.agentStep}
                    autoApprove={approvalMode === 'full'}
                    approvalMode={approvalMode}
                    isLatest={isLatestActiveReview}
                    onReExecute={(cmd) => executeCommand(cmd, block.data.goal, true)}
                    onApproveNext={(cmd) => {
                      setAgentStep((prev) => prev + 1);
                      executeCommand(cmd, block.data.goal, true);
                    }}
                    onFillInNext={(cmd) => {
                      setInput(cmd);
                      inputRef.current?.focus({ preventScroll: true });
                    }}
                  />
                </div>
              );
            }

            return null;
          });
        })()}

        {/* 仅在真正处于 AI 思考与规划时才展示思考提示，常规纯命令绝不展示！ */}
        {isAiThinking && (
          <div className="flex items-center gap-2 py-1 text-cyan-400 text-xs select-none">
            <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" />
            <span className="font-mono text-slate-300">
              AI 正在结合上下文思考推理并规划命令...
            </span>
          </div>
        )}

        {/* 命令执行完毕后的 AI 复盘与诊断分析提示 */}
        {isAiReviewing && (
          <div className="flex items-center justify-between py-1.5 px-3 my-1.5 rounded bg-[#10192e] border border-cyan-800/60 shadow-lg text-xs font-mono select-none">
            <div className="flex items-center gap-2 text-cyan-400">
              <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" />
              <span className="text-cyan-300 font-semibold">
                AI 正在对命令输出进行深度复盘诊断与指标分析...
              </span>
            </div>
            <span className="text-slate-400 text-[11px]">请稍候</span>
          </div>
        )}

        {/* 终端原生命令行输入光标 */}
        <div
          className="flex items-center gap-2 pt-1 pb-4 min-w-0"
          onClick={(e) => {
            e.stopPropagation();
            inputRef.current?.focus({ preventScroll: true });
          }}
        >
          <div className="flex items-center gap-1.5 flex-shrink-0 text-slate-400 font-semibold text-xs select-none">
            <span className="text-amber-400 font-bold">{session.user || 'baiyong'}</span>
            <span className="text-cyan-400 font-bold">❯</span>
          </div>

          <div className="flex-1 relative flex items-center min-w-0">
            <input
              ref={inputRef}
              type="text"
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                lastTabTimeRef.current = 0;
              }}
              onKeyDown={handleKeyDown}
              disabled={isBusy}
              className="w-full bg-transparent border-none outline-none font-mono text-xs text-slate-100 p-0 m-0 caret-cyan-400 selection:bg-cyan-900/60"
              placeholder={
                isAiThinking
                  ? 'AI 正在思考推理并规划命令...'
                  : isExecuting
                  ? '命令正在执行中 (支持点击取消或按 Ctrl+C)...'
                  : isAiReviewing
                  ? 'AI 正在复盘诊断执行结果与生成指标...'
                  : isAgentActive
                  ? '输入运维目标（如：当前内存占用情况）或直接输入 Shell 命令 (支持 Tab 补全)...'
                  : 'Shell 模式：输入命令直接执行 (支持 Tab 补全)...'
              }
              autoFocus
              spellCheck={false}
            />
          </div>
        </div>
      </div>

      {/* 终端专属右键上下文菜单 */}
      {contextMenu && (
        <TerminalContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          hasSelection={contextMenu.hasSelection}
          onCopy={() => {
            const sel = window.getSelection()?.toString() || '';
            if (sel) {
              navigator.clipboard.writeText(sel);
            }
          }}
          onPaste={async () => {
            try {
              const text = await navigator.clipboard.readText();
              if (text) {
                setInput((prev) => prev + text);
                setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 30);
              }
            } catch {}
          }}
          onSelectAll={() => {
            if (scrollContainerRef.current) {
              const range = document.createRange();
              range.selectNodeContents(scrollContainerRef.current);
              const sel = window.getSelection();
              sel?.removeAllRanges();
              sel?.addRange(range);
            }
          }}
          onClear={handleClearHistory}
          onAskAiWithSelection={() => {
            const sel = window.getSelection()?.toString()?.trim();
            if (sel) {
              setInput(`请分析并排查以下终端输出: ${sel.slice(0, 150)}`);
              inputRef.current?.focus({ preventScroll: true });
            }
          }}
          onClose={() => setContextMenu(null)}
        />
      )}

      {/* 超薄底部状态栏 (24px，无输入框，纯状态与快捷模式开关) */}
      <div className="h-6 bg-[#070b14] border-t border-slate-800/60 px-3 flex items-center justify-between text-[11px] text-slate-500 select-none flex-shrink-0">
        <div className="flex items-center gap-3">
          <span>按 <kbd className="px-1 bg-slate-800 text-slate-300 rounded text-[10px]">Tab</kbd> 补全 · <kbd className="px-1 bg-slate-800 text-slate-300 rounded text-[10px]">Enter</kbd> 执行 · <kbd className="px-1 bg-slate-800 text-slate-300 rounded text-[10px]">↑ / ↓</kbd> 历史</span>
          <button
            type="button"
            onClick={handleClearHistory}
            className="flex items-center gap-1 text-slate-500 hover:text-slate-300 transition-colors cursor-pointer"
            title="清屏 (Ctrl+L)"
          >
            <RotateCcw className="w-2.5 h-2.5" />
            <span>清屏</span>
          </button>
          {onToggleAgent && (
            <button
              type="button"
              onClick={onToggleAgent}
              className={`flex items-center gap-1 px-1.5 py-0.2 rounded transition-colors cursor-pointer text-[10px] ${
                isAgentActive
                  ? 'text-cyan-400 bg-cyan-950/40 hover:bg-cyan-900/40'
                  : 'text-slate-400 bg-slate-800/60 hover:bg-slate-700/60'
              }`}
              title="切换 Shell 与 Agent 模式 (Ctrl+Shift+I)"
            >
              <Bot className="w-2.5 h-2.5 text-cyan-400" />
              <span>模式: {isAgentActive ? 'Agent 模式' : 'Shell 模式'}</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          {/* 互斥开关 1: 安全免审批 */}
          {isAgentActive && (
            <button
              type="button"
              onClick={handleToggleSafeApproval}
              className={`px-1.5 py-0.2 rounded border text-[10px] transition-colors cursor-pointer flex items-center gap-1 ${
                approvalMode === 'safe'
                  ? 'bg-blue-950/80 border-blue-600/70 text-blue-300 font-medium shadow-sm'
                  : 'bg-slate-900 border-slate-800 text-slate-500 hover:text-slate-400'
              }`}
              title="安全免审批：只读与安全命令自动执行，破坏性及高危命令自动暂停并等待人工审批（与全免审批互斥）"
            >
              <ShieldCheck className="w-2.5 h-2.5 text-blue-400" />
              <span>安全免审批: {approvalMode === 'safe' ? '开' : '关'}</span>
            </button>
          )}

          {/* 互斥开关 2: 全免审批 */}
          {isAgentActive && (
            <button
              type="button"
              onClick={handleToggleFullApproval}
              className={`px-1.5 py-0.2 rounded border text-[10px] transition-colors cursor-pointer flex items-center gap-1 ${
                approvalMode === 'full'
                  ? 'bg-emerald-950/80 border-emerald-600/70 text-emerald-300 font-medium shadow-sm'
                  : 'bg-slate-900 border-slate-800 text-slate-500 hover:text-slate-400'
              }`}
              title="全免审批执行：除极高危命令外全部自动连续执行，无需任何手动点击审批（与安全免审批互斥）"
            >
              <ShieldAlert className="w-2.5 h-2.5 text-emerald-400" />
              <span>全免审批: {approvalMode === 'full' ? '开' : '关'}</span>
            </button>
          )}

          {/* 补全交互风格切换：Linux风格(单次补公共前缀，双击Tab列出候选) vs PowerShell风格(Tab轮流替换) */}
          <button
            type="button"
            onClick={() => {
              const next = completionStyle === 'linux' ? 'powershell' : 'linux';
              setCompletionStyle(next);
              localStorage.setItem('aiterminal_completion_style', next);
            }}
            className="px-1.5 py-0.2 rounded border border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-200 text-[10px] transition-colors cursor-pointer"
            title="点击切换补全交互：Linux环境 (单次Tab补全无歧义或公共前缀，双击Tab列出候选) vs PowerShell环境 (Tab直接轮换候选项)"
          >
            补全: {completionStyle === 'linux' ? 'Linux (双击Tab列出)' : 'PowerShell (Tab轮换)'}
          </button>

          {isAgentActive && (
            <button
              type="button"
              onClick={() => setAutoReview(!autoReview)}
              className={`px-1.5 py-0.2 rounded border text-[10px] transition-colors cursor-pointer ${
                autoReview
                  ? 'bg-cyan-950/60 border-cyan-700/60 text-cyan-300'
                  : 'bg-slate-900 border-slate-800 text-slate-500'
              }`}
              title="是否在自然语言提问后自动生成 5 列复盘诊断表格"
            >
              AI复盘: {autoReview ? '开' : '关'}
            </button>
          )}

          <button
            type="button"
            onClick={onOpenSettings}
            className="flex items-center gap-1 text-slate-400 hover:text-slate-200 transition-colors cursor-pointer text-[10px] ml-1"
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                aiConfig.enabled ? 'bg-emerald-500' : 'bg-slate-500'
              }`}
            />
            <span>{aiConfig.enabled ? 'AI 就绪' : 'AI 已禁用'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
