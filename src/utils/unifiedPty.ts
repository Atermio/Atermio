/**
 * TypeScript protocol DTOs for the Unified Real PTY + Shell Integration execution engine.
 *
 * Local PowerShell/Bash/Zsh and Linux/macOS SSH sessions run unconditionally on a single
 * persistent Real PTY per session with stacked launch-time nested shell hooks, neutral live
 * stdin, and same-PTY Native/Alt-Screen canvas support.
 * Network switches (Huawei VRP, H3C Comware, Cisco IOS, Ruijie), Telnet, and Serial COM sessions
 * remain isolated on the independent DeviceSessionManager engine.
 */

export interface UnifiedShellFrameInfo {
  depth: number;
  host_key: string;
  user: string;
  hostname: string;
  cwd: string;
  os_name: string;
  os_kernel: string;
  shell_kind: string;
}

export interface UnifiedSessionStateEvent {
  session_id: string;
  phase: 'idle' | 'running' | 'native_canvas' | 'alt_screen';
  stack: UnifiedShellFrameInfo[];
  active_depth: number;
  session_chain: string;
}

export interface UnifiedSessionInfo {
  session_id: string;
  cwd: string;
  hostname: string;
  user: string;
  os_name: string;
  os_kernel: string;
  welcome_banner: string;
  shell_kind: string;
  is_switch: boolean;
}

export interface UnifiedCommandResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  duration_ms: number;
  cwd?: string;
  hostname?: string;
  user?: string;
  os_name?: string;
  host_key?: string;
  nesting_depth?: number;
  used_interactive_canvas?: boolean;
}

export interface UnifiedStreamUpdate {
  session_id: string;
  execution_id: string;
  output: string;
  active_line: string;
  is_password_hint: boolean;
  waiting_for_input?: boolean;
}

export interface UnifiedAltScreenEvent {
  session_id: string;
  active: boolean;
  mode?: 'alt_screen' | 'native';
  allow_hook_inject?: boolean;
  initial_data?: string | null;
}

export interface UnifiedAltDataChunk {
  data: string;
  seq: number;
}

export interface UnifiedSessionExitEvent {
  session_id: string;
}
