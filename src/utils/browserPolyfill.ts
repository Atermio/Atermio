/**
 * Browser Polyfill for Tauri IPC.
 * When running in standard web browsers (e.g. during development, web automation, or headless testing),
 * provides an in-browser mock and event dispatcher so the entire UI and terminal flow canvas
 * can be tested without crashing on missing native Tauri internals.
 */

interface TauriInternalsMock {
  transformCallback: (cb: (data: unknown) => void, once?: boolean) => number;
  unregisterCallback: (id: number) => void;
  convertFileSrc: (filePath: string) => string;
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
}

const tauriWindow = typeof window !== 'undefined'
  ? (window as Window & { __TAURI_INTERNALS__?: TauriInternalsMock })
  : undefined;

if (tauriWindow && !tauriWindow.__TAURI_INTERNALS__) {
  let callbackIdCounter = 1;
  const callbacks = new Map<number, (data: unknown) => void>();
  const eventListeners = new Map<string, Set<number>>();

  tauriWindow.__TAURI_INTERNALS__ = {
    transformCallback(cb: (data: unknown) => void, _once = false) {
      const id = callbackIdCounter++;
      callbacks.set(id, cb);
      return id;
    },

    unregisterCallback(id: number) {
      callbacks.delete(id);
    },

    convertFileSrc(filePath: string) {
      return filePath;
    },

    async invoke(cmd: string, args: Record<string, unknown> = {}) {
      const strArg = (key: string): string => (typeof args[key] === 'string' ? args[key] : '');
      switch (cmd) {
        case 'log_debug':
        case 'show_main_window':
        case 'append_session_log':
        case 'append_native_command_history':
        case 'stop_session_monitor':
        case 'close_pty':
        case 'close_telnet_session':
          return {};

        case 'check_session_alive':
        case 'check_host_port_reachable':
          return true;

        case 'check_ssh_session_is_switch':
          return strArg('sessionId').includes('switch') || strArg('sessionId').includes('telnet');

        case 'open_path_in_os':
          return {};

        case 'pick_local_save_path':
          return 'C:/AITerminal/backups/' + (strArg('defaultName') || 'backup.aiterm');

        case 'save_local_text_file':
          return strArg('path') || 'C:/AITerminal/backups/backup.aiterm';

        case 'read_local_text_file':
          return '{}';

        case 'get_default_log_dir':
          return 'C:\\AITerminal\\logs';

        case 'list_session_logs':
        case 'list_all_session_logs':
        case 'list_serial_ports':
        case 'get_session_command_history':
          return [];

        case 'get_tab_completions': {
          const input = strArg('input').trim();
          if (input.startsWith('sh')) {
            return { token: input, replace_start: 0, replace_end: input.length, candidates: ['show', 'shutdown'] };
          }
          if (input.startsWith('di')) {
            return { token: input, replace_start: 0, replace_end: input.length, candidates: ['display', 'dir'] };
          }
          return { token: '', replace_start: 0, replace_end: 0, candidates: [] };
        }

        case 'probe_switch_help': {
          const raw = strArg('currentInput').trim();
          if (raw.startsWith('di')) {
            return '  diagnostic-logfile  Diagnostic log file configuration\r\n  dir                 Display files and directories on the storage media\r\n  display             Display current system information';
          }
          if (raw.includes('show run')) {
            return '% Unrecognized command.';
          }
          return '  clock               Display the system clock\r\n  interfaces          Interface status and configuration\r\n  version             System hardware and software status';
        }

        case 'execute_session_command': {
          const command = strArg('command').trim();
          const executionId = strArg('executionId') || 'mock-exec';

          // Simulate streaming chunk emission for live view
          setTimeout(() => {
            for (const [eventName, idSet] of eventListeners.entries()) {
              if (eventName === 'command-output-chunk') {
                for (const cbId of idSet) {
                  const cb = callbacks.get(cbId);
                  if (cb) {
                    cb({
                      execution_id: executionId,
                      line: `Executing: ${command}...`,
                    });
                  }
                }
              }
            }
          }, 30);

          // Return query response for test switches and Linux commands
          if (command === 'show run' || command === 'show running-config') {
            // Unprivileged Ruijie switch error with caret alignment
            return {
              stdout: '                     ^\n% Invalid input detected at \'^\' marker.',
              stderr: '',
              exit_code: 1,
              duration_ms: 18,
              hostname: 'JXXF_Jifang_sw9>',
            };
          }

          if (command === 'show version') {
            return {
              stdout: 'Ruijie Networks Switch NBS5552XG\nSystem description : Ruijie 48-Port 10G SFP+ Managed Switch\nSystem software version : 11.4(1)B79P1\nSystem hardware version : 1.00\nSystem Uptime : 48 days, 12 hours, 32 minutes',
              stderr: '',
              exit_code: 0,
              duration_ms: 22,
              hostname: 'JXXF_Jifang_sw9>',
            };
          }

          if (command === 'display version') {
            return {
              stdout: 'H3C Comware Platform Software\nComware Software, Version 7.1.070, Release 6340P06\nCopyright (c) 2004-2022 New H3C Technologies Co., Ltd. All rights reserved.\nH3C S5560X-54C-EI uptime is 120 weeks, 3 days, 4 hours, 10 minutes',
              stderr: '',
              exit_code: 0,
              duration_ms: 26,
              hostname: '<BL3F-JG10-10.0.0.27>',
            };
          }

          if (command === 'free -h') {
            return {
              stdout: '               total        used        free      shared  buff/cache   available\nMem:            31Gi       8.2Gi        18Gi       412Mi       5.1Gi        22Gi\nSwap:          4.0Gi          0B       4.0Gi',
              stderr: '',
              exit_code: 0,
              duration_ms: 14,
            };
          }

          if (command === 'uname -a') {
            return {
              stdout: 'Linux ks-server 5.14.0-362.8.1.el9_3.x86_64 #1 SMP PREEMPT_DYNAMIC x86_64 GNU/Linux',
              stderr: '',
              exit_code: 0,
              duration_ms: 10,
            };
          }

          // Default fallback query command output
          return {
            stdout: `[Query result for: ${command}]\nStatus: OK, read-only inspection completed.`,
            stderr: '',
            exit_code: 0,
            duration_ms: 15,
          };
        }

        default:
          return {};
      }
    },
  };

  // Polyfill event listeners for Tauri `listen`
  const origAddEventListener = window.addEventListener;
  window.addEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ) {
    if (type.startsWith('tauri://') || type === 'command-output-chunk') {
      let set = eventListeners.get(type);
      if (!set) {
        set = new Set();
        eventListeners.set(type, set);
      }
    }
    return origAddEventListener.call(this, type, listener, options);
  };
}
