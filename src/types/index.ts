export type SessionType = 'local' | 'ssh' | 'telnet' | 'serial' | 'rdp';

export interface Session {
  id: string;
  name: string;
  type: SessionType;
  host?: string;
  port?: number;
  user?: string;
  serialPort?: string;
  baudRate?: number;
  dataBits?: number;
  stopBits?: number;
  parity?: 'none' | 'even' | 'odd';
  active: boolean;
}

export type RiskLevel = 'safe' | 'warning' | 'critical';

export interface AiSuggestion {
  prompt: string;
  command: string;
  explanation: string;
  risk_level: RiskLevel;
  risk_reason?: string;
}

export interface AiConfig {
  enabled: boolean;
  apiKey: string;
  baseUrl: string;
  model: string;
  systemPrompt?: string;
  autoReviewResult?: boolean; // 是否启用 AI 对执行结果的再次复盘 (默认 true)
  agentMode?: boolean; // 专属【Agent 任务自动化模式】开关 (默认 false)
  maxAgentSteps?: number; // Agent 自动化最大步数 (默认 5)
}

export interface ExecutionReview {
  goal: string;
  executed_command: string;
  summary: string;
  table_headers?: string[];
  table_rows?: string[][];
  analysis: string[];
  recommendation?: string;
  next_command?: string;
  is_goal_met: boolean;
}

export interface CommandOutputResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  duration_ms: number;
}

export type StreamBlockType =
  | 'user_prompt'
  | 'ai_approval'
  | 'command_output'
  | 'ai_review';

export interface StreamBlock {
  id: string;
  type: StreamBlockType;
  timestamp: number;
  data: any;
}

export type ApprovalMode = 'manual' | 'safe' | 'full';

export interface TabCompletionResult {
  token: string;
  replace_start: number;
  replace_end: number;
  candidates: string[];
}


