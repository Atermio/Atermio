export type SessionType = 'local' | 'ssh' | 'telnet' | 'serial' | 'rdp';

export interface SessionGroup {
  id: string;
  name: string;
  isDefault?: boolean;
  collapsed?: boolean;
  parentId?: string | null; // Multi-level session groups: supports tree-like parent-child nesting
}

export interface Session {
  id: string;
  savedId?: string; // Associated saved persistent session ID
  name: string;
  type: SessionType;
  groupId?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  authType?: 'password' | 'key';
  keyPath?: string;
  jumpHost?: string; // Bastion / Jump host (ProxyJump)
  sshAlgorithms?: 'legacy' | 'standard' | 'all';
  defaultMode?: 'native' | 'shell' | 'agent';
  serialPort?: string;
  baudRate?: number;
  dataBits?: number;
  stopBits?: number;
  parity?: 'none' | 'even' | 'odd';
  active: boolean;
  connectionStatus?: 'connected' | 'connecting' | 'disconnected' | 'error';
  connectNonce?: number;
}

export interface SavedSession extends Omit<Session, 'active'> {
  savedAt: number;
}

export interface Snippet {
  id: string;
  title: string;
  category: string;
  command: string;
  description?: string;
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
  autoReviewResult?: boolean; // Enable AI execution review (default true)
  agentMode?: boolean; // Agent automation mode toggle (default false)
  maxAgentSteps?: number; // Max steps for Agent automation (default 5)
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
  cwd?: string;
  hostname?: string;
}

export type StreamBlockType =
  | 'user_prompt'
  | 'ai_approval'
  | 'command_output'
  | 'ai_review'
  | 'interactive_output';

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


