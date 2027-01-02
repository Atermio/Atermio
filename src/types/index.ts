export type SessionType = 'local' | 'ssh' | 'telnet' | 'serial' | 'rdp' | 'vnc' | 'spice' | 'x11';
export type SessionEncoding = 'auto' | 'utf-8' | 'gb18030' | 'big5' | 'shift_jis' | 'euc-kr';
export type SshProxyType = 'none' | 'socks5' | 'http';

export interface SessionGroup {
  id: string;
  name: string;
  isDefault?: boolean;
  collapsed?: boolean;
  parentId?: string | null; // Multi-level session groups: supports tree-like parent-child nesting
  color?: string; // Optional custom hex color for the group's left folder icon
}

export interface SerialPortDetail {
  port_name: string;
  port_type: string;
  description: string;
  vid?: number | null;
  pid?: number | null;
  manufacturer?: string | null;
  bluetooth_device?: string | null;
  bluetooth_direction?: 'outgoing' | 'incoming' | string | null;
  bluetooth_address?: string | null;
}

export interface JumpServerSessionMeta {
  configId: string;
  assetId: string;
  assetName: string;
  account: string;
  accountLabel?: string;
  orgId?: string;
  protocols?: string[];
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
  passphrase?: string;
  deviceType?: string;
  managedKeyId?: string; // Cross-platform Vault-managed SSH private key ID
  totpEntryId?: string; // Bound 2FA TOTP/HOTP entry ID for this session
  jumpHostTotpEntryId?: string; // Optional separate 2FA entry ID for jump host / bastion
  totpAutoFill?: boolean; // Auto-inject TOTP on detected 2FA prompts (default false = one-click confirm bar)
  bastionExpectSteps?: BastionExpectStep[]; // Optional menu-driven bastion auto-navigation steps
  jumpHost?: string; // Bastion / Jump host (ProxyJump or SSH Local Tunnel)
  jumpHostAuthType?: 'password' | 'key'; // Independent SSH jump/tunnel auth mode (SSH / RDP / VNC / SPICE)
  jumpHostPassword?: string; // Independent SSH jump/tunnel password (encrypted at rest in sessionStorage)
  jumpHostKeyPath?: string; // Independent SSH jump host private key path (kept separate from target SSH keyPath)
  proxyCommand?: string; // OpenSSH ProxyCommand
  proxyType?: SshProxyType; // Built-in SOCKS5 / HTTP CONNECT upstream proxy for SSH
  proxyHost?: string;
  proxyPort?: number;
  proxyUser?: string;
  proxyPassword?: string; // Encrypted at rest via Vault in sessionStorage
  remoteCommand?: string; // Post-connect command executed automatically after SSH establishes
  tags?: string[];
  sshConfigAlias?: string; // Source ~/.ssh/config alias when managed by SSH config sync
  sshConfigManaged?: boolean;
  sshConfigSourcePath?: string;
  sshConfigRemoteCommandManaged?: boolean;
  sshAlgorithms?: 'legacy' | 'standard' | 'all';
  encoding?: SessionEncoding;
  defaultMode?: 'native' | 'shell' | 'agent';
  sftpOnly?: boolean; // Standalone SFTP file-manager-only tab (spawns zero SSH shell PTY)
  sftpInitialPath?: string; // Optional starting remote path from `sftp://host/path` or `atermio://`
  jumpServerMeta?: JumpServerSessionMeta; // JumpServer API provenance for minting dedicated persistent SFTP tokens
  // Serial Console parameters
  serialPort?: string;
  baudRate?: number;
  dataBits?: number;
  stopBits?: number;
  parity?: 'none' | 'even' | 'odd';
  flowControl?: 'none' | 'software' | 'hardware';
  // Cross-Platform RDP parameters
  rdpDisplayMode?: 'embedded' | 'external' | 'web';
  rdpResolution?: 'smart' | '1920x1080' | '1600x900' | '1366x768' | 'fullscreen';
  rdpClipboard?: boolean;
  rdpAudio?: 0 | 1 | 2; // 0 = play locally, 1 = leave on remote, 2 = mute
  rdpDrives?: boolean;
  // Cross-Platform VNC parameters
  vncViewOnly?: boolean;
  vncScaling?: 'fit' | 'actual';
  // Cross-Platform SPICE (QEMU / KVM / Proxmox VE / oVirt) parameters
  spiceDisplayMode?: 'embedded' | 'external' | 'web';
  spiceScaling?: 'fit' | 'actual';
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
  /** Per-session override to disable bottom telemetry status bar polling (default false = enabled). */
  disableTelemetry?: boolean;

  active: boolean;
  connectionStatus?: 'connected' | 'connecting' | 'disconnected' | 'error';
  connectNonce?: number;
  /** Last detected remote/local OS string (e.g. "Rocky Linux 9.9", "Ubuntu 24.04", "Windows 11") */
  detectedOs?: string;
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
  nameZh?: string;
  slashCommand: string; // e.g. "/net-audit"
  description: string;
  descriptionZh?: string;
  instructions: string;
  scope: 'all' | 'linux' | 'windows' | 'network';
  enabled: boolean;
  builtIn?: boolean;
  defaultCommands?: string;
  recommendedCron?: string;
  executionModeHint?: 'ai_prompt' | 'command';
}

export interface AgentToolStepSummary {
  tool_name: string;
  action?: string;
  status: 'ok' | 'error' | 'running';
  summary: string;
  duration_ms: number;
}

export interface AiSuggestion {
  prompt: string;
  command: string;
  explanation: string;
  risk_level: RiskLevel;
  risk_reason?: string;
  used_tools?: string[];
  tool_steps?: AgentToolStepSummary[];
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
  doc_type?: 'text' | 'chm';
  page_count?: number | null;
  indexed?: boolean;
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

export interface RemoteSessionPayload {
  id: string;
  name: string;
  session_type: string;
  host?: string | null;
  port?: number | null;
  user?: string | null;
  password?: string | null;
  key_path?: string | null;
  passphrase?: string | null;
  managed_key_id?: string | null;
  totp_entry_id?: string | null;
  totp_auto_fill?: boolean | null;
  one_time_otp?: string | null;
  jump_host?: string | null;
  jump_host_auth_type?: string | null;
  jump_host_password?: string | null;
  jump_host_key_path?: string | null;
  jump_host_totp_entry_id?: string | null;
  proxy_command?: string | null;
  proxy_type?: string | null;
  proxy_host?: string | null;
  proxy_port?: number | null;
  proxy_user?: string | null;
  proxy_password?: string | null;
  remote_command?: string | null;
  serial_port?: string | null;
  baud_rate?: number | null;
  data_bits?: number | null;
  stop_bits?: number | null;
  parity?: string | null;
  flow_control?: string | null;
  ssh_algorithms?: string | null;
  device_type?: string | null;
  encoding?: string | null;
  x11_forwarding?: boolean | null;
  x11_display?: string | null;
}

export interface McpToolInfo {
  server_id: string;
  server_name: string;
  name: string;
  qualified_name: string;
  description: string;
  input_schema: Record<string, unknown>;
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

export interface CopilotBatchTargetResult {
  requestId: string;
  targetId: string;
  savedId?: string;
  sessionName: string;
  sessionType: Session['type'];
  host?: string;
  isOpen: boolean;
  status: 'running' | 'completed' | 'error' | 'cancelled';
  reply: string;
  error?: string;
  commandSteps?: CopilotCommandStep[];
  toolSteps?: CopilotToolStep[];
  suggestedCommands?: string[];
  usedTools?: string[];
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
  /** Optional explicit `@` target badge(s) attached to this turn. */
  targetSessionId?: string;
  targetLabels?: string[];
  /** Per-host isolated batch results when executing across multiple `@` sessions. */
  batchResults?: CopilotBatchTargetResult[];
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

export type AtermioContextPreset = 'compact' | 'standard' | 'extended' | 'deep' | 'custom';

export interface AiConfig {
  enabled: boolean;
  providerId?: string; // Selected provider channel preset ID (e.g. 'deepseek', 'qwen', 'openai', 'custom')
  apiKey: string;
  baseUrl: string;
  model: string;
  systemPrompt?: string;
  autoReviewResult?: boolean; // Enable AI execution review (default true)
  agentMode?: boolean; // Agent automation mode toggle (default false)
  maxAgentSteps?: number; // Max steps for Agent automation (default 30, max 100)
  toolsEnabled?: boolean; // Enable autonomous read-only Agent diagnostic tools (default true)
  terminalContextPreset?: AtermioContextPreset; // Terminal context window budget sent to LLM
  terminalContextMaxBlocks?: number; // Recent command/prompt blocks included when preset is 'custom'
  terminalContextMaxCharsPerBlock?: number; // Max characters kept per command output block
  terminalContextTotalMaxChars?: number; // Total max terminal context characters sent to LLM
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

export interface StreamBlockBannerInfo {
  protocol: string;
  isReconnect?: boolean;
  target: string;
  hostname: string;
  osInfo?: string;
}

export interface StreamBlockTuiSummary {
  program?: string;
  durationMs?: number;
  exitCode?: number;
  lastFrame?: string;
}

export interface StreamBlockReplMeta {
  rows?: number | null;
  elapsed?: string | null;
  pagerPartial?: boolean;
  continuation?: boolean;
  errorLine?: string | null;
  dialect?: string;
}

export interface StreamBlockQuickFix {
  correctedCommand: string;
  ruleId: string;
  reasonKey: string;
  reasonParams?: Record<string, string>;
  riskLevel: RiskLevel;
  confidence: 'high' | 'medium';
}

export interface StreamBlockData {
  // user_prompt fields
  promptText?: string;
  promptPrefix?: string;
  isAiIntent?: boolean;
  // ai_approval fields
  suggestion?: AiSuggestion;
  goal?: string;
  targetHostBadge?: string;
  // ai_review fields
  review?: ExecutionReview;
  // command_output / interactive_output fields
  command?: string;
  output?: string | null;
  status?:
    | 'running'
    | 'success'
    | 'error'
    | 'info'
    | 'cancelled'
    | 'completed'
    | 'pending'
    | 'approved'
    | 'rejected'
    | 'executing';
  exitCode?: number;
  durationMs?: number;
  executionTimeMs?: number;
  isWelcome?: boolean;
  isAsyncOutput?: boolean;
  awaitingInlinePrompt?: boolean;
  agentStep?: number;
  bannerInfo?: StreamBlockBannerInfo;
  tuiSummary?: StreamBlockTuiSummary;
  replHeader?: { dialect: string; program?: string; version?: string | null };
  replStatement?: boolean;
  replDialect?: string;
  replOrigin?: string;
  replArchive?: boolean;
  rawShellArchive?: boolean;
  replMeta?: StreamBlockReplMeta;
  quickFix?: StreamBlockQuickFix | null;
  quickFixApplied?: boolean;
  [key: string]: unknown;
}

export interface StreamBlock {
  id: string;
  type: StreamBlockType;
  timestamp: number;
  data: StreamBlockData;
}

export type ApprovalMode = 'manual' | 'safe' | 'full';

export interface TabCompletionResult {
  token: string;
  replace_start: number;
  replace_end: number;
  candidates: string[];
}

export interface InboundMcpConfig {
  enabled: boolean;
  port: number;
  bearer_token: string;
  require_auth: boolean;
  skip_approval?: boolean;
  allow_gui_observe?: boolean;
  allow_gui_control?: boolean;
  gui_lease_minutes?: number;
}

export interface InboundMcpStatus {
  running: boolean;
  endpoint_url: string;
  port: number;
  require_auth: boolean;
  skip_approval?: boolean;
  allow_gui_observe?: boolean;
  allow_gui_control?: boolean;
  gui_lease_minutes?: number;
  total_requests: number;
  last_error?: string | null;
}

export interface McpInboundApprovalRequest {
  request_id: string;
  session_id: string;
  session_name: string;
  command: string;
  explanation: string;
  risk_level: RiskLevel;
  risk_reason?: string | null;
  client_hint: string;
}

// ==================== SSH Config Import & Live Sync ====================

export interface SshConfigProxyHop {
  alias: string;
  host: string;
  user?: string | null;
  port?: number | null;
  identityFile?: string | null;
}

export interface SshConfigHost {
  alias: string;
  hostname: string;
  user?: string | null;
  port: number;
  identityFile?: string | null;
  forwardX11: boolean;
  forwardAgent: boolean;
  connectTimeout?: number | null;
  proxyChain: SshConfigProxyHop[];
  jumpHost?: string | null;
  proxyCommand?: string | null;
  remoteCommand?: string | null;
  remoteCommandDefined: boolean;
  matchedByMatchBlock: boolean;
  sourceFile: string;
}

export interface SshConfigParseResult {
  configPath: string;
  exists: boolean;
  includedFiles: string[];
  hosts: SshConfigHost[];
  warnings: string[];
}

export interface SshConfigWatchStatus {
  enabled: boolean;
  configPath: string;
  watchingFiles: number;
}

export interface SshConfigUpdatedEvent {
  configPath: string;
  hosts: SshConfigHost[];
  includedFiles: string[];
  updatedAt: number;
}

export interface SshConfigSyncSettings {
  enabled: boolean;
  autoImportNew: boolean;
  customPath: string;
  targetGroupId: string;
  lastSyncedAt?: number;
  lastImportedCount?: number;
  lastUpdatedCount?: number;
}

// ==================== Third-Party Client Import ====================

export type ThirdPartyImportSource =
  | 'securecrt'
  | 'xshell'
  | 'termius'
  | 'mobaxterm'
  | 'windterm'
  | 'electerm'
  | 'finalshell'
  | 'xterminal';

export type ImportedAuthType = 'password' | 'key' | 'certificate' | 'agent';

export interface ImportedConnectionDraft {
  id: string;
  source: ThirdPartyImportSource;
  sourcePath: string;
  name: string;
  group?: string | null;
  host: string;
  port: number;
  username: string;
  authType: ImportedAuthType;
  keyPath?: string | null;
  certPath?: string | null;
  tags: string[];
  warnings: string[];
  unsupportedFields: string[];
  duplicate: boolean;
  importable: boolean;
}

export interface ImportErrorInfo {
  sourcePath: string;
  message: string;
}

export interface ConnectionImportPreview {
  source: ThirdPartyImportSource;
  total: number;
  importable: number;
  duplicates: number;
  warnings: number;
  errors: ImportErrorInfo[];
  drafts: ImportedConnectionDraft[];
}

export interface ResolvedImportSession {
  draft: ImportedConnectionDraft;
  password?: string | null;
}

// ==================== Cloud Sync ====================

export type CloudBackendType =
  | 'webdav'
  | 's3'
  | 'git'
  | 'github_gist'
  | 'dropbox'
  | 'onedrive'
  | 'google_drive'
  | 'http_json';

export interface CloudSyncScope {
  sessions: boolean;
  snippets: boolean;
  skills: boolean;
  kbConfig: boolean;
  mcpServers: boolean;
  preferences: boolean;
  totpEntries?: boolean;
  managedKeys?: boolean;
  bastionProviders?: boolean;
  hubSources?: boolean;
  scheduledTasks?: boolean;
}

export interface CloudSyncProviderProfile {
  endpoint: string;
  namespace: string;
  authType: 'none' | 'basic' | 'bearer';
  username: string;
  password: string;
  token: string;
  s3Bucket: string;
  s3Region: string;
  s3AccessKeyId: string;
  s3SecretAccessKey: string;
  s3SessionToken: string;
  gitRepository: string;
  gitBranch: string;
  gistId: string;
  customHeadersText: string;
  lastSyncedAt?: number;
  lastRemoteEtag?: string;
  lastSyncedRevision?: string;
  lastSyncDirection?: 'push' | 'pull' | 'merge' | 'noop';
}

export interface CloudSyncConfig extends CloudSyncProviderProfile {
  enabled: boolean;
  backendType: CloudBackendType;
  syncPassword: string;
  encryptSnapshot: boolean;
  autoSyncIntervalMinutes: number;
  scope: CloudSyncScope;
  deviceId: string;
  /** Per-provider isolated configurations & sync cursors so switching backends never leaks fields. */
  profiles?: Partial<Record<CloudBackendType, CloudSyncProviderProfile>>;
}

export interface CloudRemoteMetadata {
  exists: boolean;
  revision?: string | null;
  etag?: string | null;
  uploadedAt?: string | null;
  deviceId?: string | null;
  encrypted: boolean;
  sizeBytes?: number | null;
  blobPath?: string | null;
  summary?: {
    sessionsCount?: number;
    groupsCount?: number;
    snippetsCount?: number;
    skillsCount?: number;
    mcpCount?: number;
  } | null;
}

export interface CloudSyncTestResult {
  ok: boolean;
  message: string;
  metadata: CloudRemoteMetadata;
}

export interface CloudSyncHistoryEntry {
  id: string;
  timestamp: number;
  backendType: CloudBackendType;
  action: 'sync' | 'push' | 'pull' | 'merge' | 'test';
  status: 'success' | 'conflict' | 'error';
  message: string;
  revision?: string;
}

// ==================== Credential Vault & Managed SSH Keys ====================

export type VaultMode = 'os_keyring' | 'master_password' | 'local_key';

export interface VaultStatus {
  mode: VaultMode;
  unlocked: boolean;
  keyringAvailable: boolean;
  autoLockMinutes: number;
  managedKeysCount: number;
}

export interface ManagedSshKeySummary {
  id: string;
  name: string;
  keyType: string;
  fingerprint: string;
  hasPassphrase: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ManagedSshKeyPortable {
  id: string;
  name: string;
  keyType: string;
  fingerprint: string;
  privateKey: string;
  passphrase?: string | null;
  createdAt: number;
  updatedAt: number;
}

// ==================== 2FA TOTP / HOTP Vault ====================

export type OtpKind = 'totp' | 'hotp';
export type OtpAlgorithm = 'SHA1' | 'SHA256' | 'SHA512';

export interface TotpEntrySummary {
  id: string;
  label: string;
  issuer: string;
  account: string;
  group: string;
  kind: OtpKind;
  algorithm: OtpAlgorithm;
  digits: number;
  period: number;
  counter: number;
  createdAt: number;
  updatedAt: number;
}

export interface TotpLiveCode {
  id: string;
  code: string;
  remainingSeconds: number;
  period: number;
}

export interface TotpEntryInput {
  id?: string | null;
  label: string;
  issuer?: string;
  account?: string;
  group?: string;
  kind?: OtpKind;
  algorithm?: OtpAlgorithm;
  digits?: number;
  period?: number;
  counter?: number;
  secret?: string | null;
}

export interface TotpEntryPortable {
  id: string;
  label: string;
  issuer: string;
  account: string;
  group: string;
  kind: OtpKind;
  algorithm: OtpAlgorithm;
  digits: number;
  period: number;
  counter: number;
  secret: string;
  createdAt: number;
  updatedAt: number;
}

export interface ParsedOtpDraft {
  label: string;
  issuer: string;
  account: string;
  kind: OtpKind;
  algorithm: OtpAlgorithm;
  digits: number;
  period: number;
  counter: number;
  secret: string;
}

// ==================== Terminal Vector Recording & Replay ====================

export interface RecordingMeta {
  id: string;
  path: string;
  filename: string;
  title: string;
  sessionId: string;
  host: string;
  protocol: string;
  cols: number;
  rows: number;
  startedAt: number;
  durationSecs: number;
  sizeBytes: number;
  markersCount: number;
  hasDomReplay?: boolean;
  domEventsCount?: number;
}

export interface RecordingStatus {
  recording: boolean;
  sessionId: string;
  recordingId?: string | null;
  path?: string | null;
  elapsedSecs: number;
  bytesWritten: number;
  markersCount: number;
}

export interface RecordingMarker {
  time: number;
  kind: string; // "cmd" | "error" | "ai" | "manual"
  label: string;
}

export interface CastEvent {
  time: number;
  code: string; // "o" | "r" | "m"
  data: string;
}

export interface CastPlaybackData {
  version: number;
  width: number;
  height: number;
  timestamp: number;
  title: string;
  host: string;
  protocol: string;
  durationSecs: number;
  events: CastEvent[];
  markers: RecordingMarker[];
}

// ==================== Bastion Launcher & Adapters ====================

export interface BastionExpectStep {
  id: string;
  expectPattern: string;
  sendText: string;
  isSecret?: boolean;
  useTotp?: boolean;
  delayMs?: number;
}

export interface ExternalLaunchRequest {
  launchId?: string;
  source: string;
  protocol: string;
  name: string;
  host: string;
  port: number;
  user?: string | null;
  password?: string | null;
  keyPath?: string | null;
  jumpHost?: string | null;
  remoteCommand?: string | null;
  initialPath?: string | null;
  rawHint: string;
  jumpServerMeta?: JumpServerSessionMeta;
}

export interface ProtocolRegistrationStatus {
  scheme: string;
  registered: boolean;
  registeredCommand?: string | null;
  supported: boolean;
}

export interface BastionLauncherInfo {
  executablePath: string;
  osPlatform: string;
  securecrtTemplate: string;
  xshellTemplate: string;
  puttyTemplate: string;
  protocols: ProtocolRegistrationStatus[];
}

export interface JumpServerConfig {
  id: string;
  name: string;
  baseUrl: string;
  token: string;
  orgId?: string;
  sshGatewayHost?: string;
  sshGatewayPort?: number;
  insecureTls?: boolean;
}

export interface JumpServerAccountOption {
  id: string;
  name: string;
  username: string;
  alias?: string;
  hasSecret?: boolean;
}

export interface JumpServerAsset {
  id: string;
  name: string;
  address: string;
  platform: string;
  protocols: string[];
  accounts: JumpServerAccountOption[];
  comment: string;
  orgId?: string;
}

export interface JumpServerTestResult {
  ok: boolean;
  username: string;
  message: string;
}

// ==================== Atermio Hub & One-Click Deploy ====================

export type HubTrustLevel = 'official' | 'community' | 'private';

export interface HubRegistrySource {
  id: string;
  name: string;
  url: string;
  trust: HubTrustLevel;
  enabled: boolean;
}

export interface LocalRuntimeInfo {
  name: string;
  available: boolean;
  version?: string | null;
}

export interface RemoteHostProbeResult {
  osFamily: string;
  distro: string;
  prettyName: string;
  arch: string;
  pkgManager: string;
  isRoot: boolean;
  hasSudo: boolean;
  hasDocker: boolean;
  hasCurl: boolean;
  hasWget: boolean;
  hasSystemd: boolean;
  rawSummary: string;
}

export interface HubSkillItem {
  id: string;
  name: string;
  nameZh: string;
  slashCommand: string;
  description: string;
  descriptionZh: string;
  category: string;
  scope: 'all' | 'linux' | 'windows' | 'network';
  trust: HubTrustLevel;
  author: string;
  version: string;
  tags: string[];
  instructions: string;
  defaultCommands?: string;
  recommendedCron?: string;
  executionModeHint?: 'ai_prompt' | 'command';
}

export interface HubMcpEnvField {
  key: string;
  label: string;
  labelZh: string;
  placeholder: string;
  required?: boolean;
  secret?: boolean;
}

export interface HubMcpItem {
  id: string;
  name: string;
  nameZh: string;
  description: string;
  descriptionZh: string;
  category: string;
  trust: HubTrustLevel;
  author: string;
  version: string;
  runtime: 'npx' | 'uvx' | 'docker' | 'http' | 'binary';
  transport: 'stdio' | 'http';
  command?: string;
  args: string[];
  url?: string;
  headers?: Record<string, string>;
  verifiedStatus?: 'verified' | 'template';
  envFields: HubMcpEnvField[];
  permissions: string[];
  tags: string[];
}

export interface HubDeployParam {
  key: string;
  label: string;
  labelZh: string;
  type: 'text' | 'number' | 'password' | 'select' | 'boolean';
  defaultValue: string;
  options?: { value: string; label: string; labelZh: string }[];
  placeholder?: string;
}

export interface HubDeployStep {
  id: string;
  title: string;
  titleZh: string;
  risk: RiskLevel;
  commandTemplate: string;
  optional?: boolean;
}

export interface HubDeployRecipe {
  id: string;
  name: string;
  nameZh: string;
  description: string;
  descriptionZh: string;
  category: 'diagnostics' | 'containers' | 'monitoring' | 'middleware' | 'network_security';
  trust: HubTrustLevel;
  author: string;
  version: string;
  platforms: ('linux' | 'macos' | 'windows')[];
  supportsOfflineBundle?: boolean;
  offlineHint?: string;
  offlineHintZh?: string;
  params: HubDeployParam[];
  steps: HubDeployStep[];
  verifyCommand: string;
  uninstallCommand?: string;
  tags: string[];
}

export interface HubKbPack {
  id: string;
  name: string;
  nameZh: string;
  description: string;
  descriptionZh: string;
  category: string;
  trust: HubTrustLevel;
  author: string;
  version: string;
  filename: string;
  content: string;
  tags: string[];
}

// ==================== Scheduled Tasks & Intelligent Patrol ====================

export interface ScheduledTaskSchedule {
  kind: 'interval' | 'daily' | 'weekly' | 'once' | 'cron';
  cronExpr: string;
  intervalMinutes: number;
  timeOfDay: string;
  weekdays: number[];
  runAtIso?: string | null;
}

export interface ScheduledTaskOutputConfig {
  saveRawLog: boolean;
  templateId?: string | null;
  enableAiSummary: boolean;
  aiPromptExtra?: string | null;
  reportDir?: string | null;
}

export interface ScheduledRemediationAction {
  id: string;
  label: string;
  command: string;
  verifyCommand?: string | null;
  authHash: string;
}

export interface ScheduledTaskFailurePolicy {
  aiPolicy: 'off' | 'diagnose_only' | 'propose_approval' | 'auto_remediate_allowlisted';
  /** 0 = unlimited read-only diagnostic steps (soft ceiling 50), or positive integer */
  maxDiagSteps: number;
  allowlistedRemediations: ScheduledRemediationAction[];
  cooldownMinutes: number;
}

export interface ScheduledTaskNotifyConfig {
  desktop: 'never' | 'on_failure' | 'always';
  email: 'never' | 'on_failure' | 'always';
  emailRecipients?: string | null;
}

export interface ScheduledTask {
  id: string;
  name: string;
  enabled: boolean;
  targetSessionIds: string[];
  schedule: ScheduledTaskSchedule;
  missedRunPolicy: 'skip' | 'catch_up_once';
  timeoutMs: number;
  executionMode?: 'command' | 'ai_prompt';
  command: string;
  aiPrompt?: string | null;
  skillId?: string | null;
  aiRiskPolicy?: 'follow_global' | 'safe' | 'standard';
  /** Max autonomous AI steps per host (0 = unlimited, soft ceiling 100) */
  aiMaxSteps?: number;
  /** Optional IDs of enabled outbound MCP servers this AI prompt task may invoke */
  mcpServerIds?: string[];
  precheckCommand?: string | null;
  riskLevel: RiskLevel;
  allowUnattendedHighRisk: boolean;
  authorizationHash?: string | null;
  maxRuns?: number | null;
  runCount: number;
  expiresAtMs?: number | null;
  mcpTriggerable: boolean;
  output: ScheduledTaskOutputConfig;
  onFailure: ScheduledTaskFailurePolicy;
  notify: ScheduledTaskNotifyConfig;
  lastRunAtMs?: number | null;
  lastStatus?: string | null;
  lastRemediationAtMs?: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ReportTemplate {
  id: string;
  name: string;
  format: 'markdown' | 'html' | 'json';
  content: string;
  builtin?: boolean;
  updatedAtMs: number;
}

export interface EmailNotifyConfig {
  enabled: boolean;
  smtpHost: string;
  smtpPort: number;
  security: 'starttls' | 'tls' | 'none';
  username: string;
  password: string;
  fromAddress: string;
  toAddresses: string;
  subjectPrefix: string;
}

export interface ScheduledHostRunResult {
  sessionId: string;
  sessionName: string;
  hostLabel: string;
  precheckPassed?: boolean | null;
  exitCode: number;
  durationMs: number;
  output: string;
  error?: string | null;
}

export interface ScheduledRunRecord {
  runId: string;
  taskId: string;
  taskName: string;
  trigger: 'schedule' | 'manual' | 'mcp' | string;
  startedAtMs: number;
  finishedAtMs: number;
  durationMs: number;
  status: string;
  hostResults: ScheduledHostRunResult[];
  renderedReport?: string | null;
  reportFilePath?: string | null;
  rawLogPath?: string | null;
  aiSummary?: string | null;
  aiDiagnosis?: string | null;
  diagStepsRun: number;
  proposedRemediation?: string[] | null;
  remediationExecuted?: string | null;
  emailSent: boolean;
  emailError?: string | null;
}

export interface ScheduledNotificationEvent {
  taskId: string;
  runId: string;
  title: string;
  body: string;
  severity: 'info' | 'warning' | 'error';
  hasProposedRemediation: boolean;
}
