export type SessionType = 'local' | 'ssh' | 'telnet' | 'serial' | 'rdp' | 'vnc' | 'spice' | 'x11';

export interface SessionGroup {
  id: string;
  name: string;
  isDefault?: boolean;
  collapsed?: boolean;
  parentId?: string | null; // Multi-level session groups: supports tree-like parent-child nesting
}

export interface SerialPortDetail {
  port_name: string;
  port_type: string;
  description: string;
  vid?: number | null;
  pid?: number | null;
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
  jumpHost?: string; // Bastion / Jump host (ProxyJump or SSH Local Tunnel)
  sshAlgorithms?: 'legacy' | 'standard' | 'all';
  defaultMode?: 'native' | 'shell' | 'agent';
  // Serial Console parameters
  serialPort?: string;
  baudRate?: number;
  dataBits?: number;
  stopBits?: number;
  parity?: 'none' | 'even' | 'odd';
  flowControl?: 'none' | 'software' | 'hardware';
  // Cross-Platform RDP parameters
  rdpResolution?: 'smart' | '1920x1080' | '1600x900' | '1366x768' | 'fullscreen';
  rdpClipboard?: boolean;
  rdpAudio?: 0 | 1 | 2; // 0 = play locally, 1 = leave on remote, 2 = mute
  rdpDrives?: boolean;
  // Cross-Platform VNC parameters
  vncViewOnly?: boolean;
  vncScaling?: 'fit' | 'actual';
  // Cross-Platform SPICE (QEMU / KVM / Proxmox VE / oVirt) parameters
  spiceTlsPort?: number;
  spiceProxy?: string;
  spiceCaCert?: string;
  spiceHostSubject?: string;
  spiceUsbRedirect?: boolean;
  spiceRawVv?: string;
  // Hybrid Web Gateway URL (Proxmox VE / Apache Guacamole / JumpServer / Web Console)
  webGatewayUrl?: string;
  // X11 (X Server) & SSH X11 Forwarding parameters
  x11Forwarding?: boolean;
  x11Display?: string;
  x11Mode?: 'embedded' | 'external';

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

export interface AiAttachment {
  id: string;
  name: string;
  kind: 'text' | 'image';
  content: string; // UTF-8 text or data:image/...;base64,...
  sizeBytes: number;
  mimeType?: string;
}

export interface AiSkill {
  id: string;
  name: string;
  slashCommand: string; // e.g. "/net-audit"
  description: string;
  instructions: string;
  scope: 'all' | 'linux' | 'windows' | 'network';
  enabled: boolean;
  builtIn?: boolean;
}

export interface AiSuggestion {
  prompt: string;
  command: string;
  explanation: string;
  risk_level: RiskLevel;
  risk_reason?: string;
  used_tools?: string[];
  matched_skill?: string;
  kb_hits?: string[];
}

export interface KbConfig {
  enabled: boolean;
  sources: string[];
}

export interface KbDocInfo {
  path: string;
  title: string;
  size_bytes: number;
  modified_ts: number;
  is_managed: boolean;
}

export interface KbSearchHit {
  path: string;
  doc_title: string;
  section: string;
  snippet: string;
  score: number;
  start_line: number;
}

export interface McpServerConfig {
  id: string;
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args: string[];
  env: Record<string, string>;
  url?: string;
  headers: Record<string, string>;
  enabled: boolean;
}

export interface McpToolInfo {
  server_id: string;
  server_name: string;
  name: string;
  qualified_name: string;
  description: string;
  input_schema: any;
}

export interface ProposedFileEdit {
  path: string;
  content: string;
  description: string;
}

export interface CopilotToolStep {
  request_id: string;
  step_id: string;
  tool_name: string;
  args_summary: string;
  risk_level: RiskLevel;
  approval_mode: ApprovalMode;
  approval_state:
    | 'waiting_approval'
    | 'manual_approved'
    | 'auto_approved_safe'
    | 'auto_approved_full'
    | 'rejected';
  exec_state: 'pending' | 'running' | 'completed' | 'skipped';
  duration_ms?: number;
  output_preview?: string;
}

export interface CopilotCommandStep {
  request_id: string;
  step_id: string;
  command: string;
  explanation: string;
  risk_level: RiskLevel;
  risk_reason?: string;
  approval_mode: ApprovalMode;
  approval_state:
    | 'waiting_approval'
    | 'manual_approved'
    | 'auto_approved_safe'
    | 'auto_approved_full'
    | 'rejected';
  exec_state: 'pending' | 'running' | 'completed' | 'error' | 'skipped';
  exit_code?: number;
  duration_ms?: number;
  output?: string;
}

export interface X11WindowSummary {
  id: number;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  mapped: boolean;
}

export interface X11ServerStatus {
  running: boolean;
  mode: 'embedded' | 'external' | 'stopped';
  display_num: number;
  display_env: string;
  listen_port: number;
  screen_width: number;
  screen_height: number;
  connected_clients: number;
  windows: X11WindowSummary[];
  external_servers: string[];
  external_client_used?: string | null;
}

export interface CopilotChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  attachments?: AiAttachment[];
  usedTools?: string[];
  toolSteps?: CopilotToolStep[];
  commandSteps?: CopilotCommandStep[];
  kbHits?: string[];
  suggestedCommands?: string[];
  proposedFileEdits?: ProposedFileEdit[];
  matchedSkill?: string;
}

export interface AiChatResponse {
  reply: string;
  used_tools?: string[];
  tool_steps?: CopilotToolStep[];
  command_steps?: CopilotCommandStep[];
  kb_hits?: string[];
  suggested_commands: string[];
  proposed_file_edits: ProposedFileEdit[];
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
  toolsEnabled?: boolean; // Enable autonomous read-only Agent diagnostic tools (default true)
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
