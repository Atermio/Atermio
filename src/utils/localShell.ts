import { detectRuntimePlatform } from './updater';
import type { Session } from '../types';
import type { I18nKey } from './i18n';

let detectedLocalShellLabel: string | null = null;

/**
 * Normalizes a backend-reported shell kind/name (e.g. `zsh`, `bash`, `fish`, `powershell`)
 * into a concise user-facing display label.
 */
export function normalizeLocalShellLabel(raw?: string | null): string | null {
  const lower = (raw || '').trim().toLowerCase();
  if (!lower) return null;
  if (lower.includes('zsh')) return 'Zsh';
  if (lower.includes('bash')) return 'Bash';
  if (lower.includes('fish')) return 'Fish';
  if (lower === 'nu' || lower.includes('nushell')) return 'Nushell';
  if (lower.includes('pwsh') || lower.includes('powershell')) return 'PowerShell';
  if (lower === 'sh' || lower === 'ash' || lower === 'dash') return 'Sh';
  return null;
}

/** Records the real detected local shell label from backend `get_local_shell_context` / PTY open. */
export function setDetectedLocalShellLabel(raw?: string | null): void {
  const norm = normalizeLocalShellLabel(raw);
  if (norm) {
    detectedLocalShellLabel = norm;
  }
}

/**
 * Returns the platform-appropriate local shell display label (`PowerShell` on Windows,
 * `Zsh` on macOS, `Bash` on Linux), preferring the live detected backend shell when available.
 */
export function getDefaultLocalShellLabel(): string {
  if (detectedLocalShellLabel) {
    return detectedLocalShellLabel;
  }
  const platform = detectRuntimePlatform();
  if (platform === 'macos') return 'Zsh';
  if (platform === 'linux') return 'Bash';
  return 'PowerShell';
}

/** Default English internal session name for newly created local terminal sessions. */
export function getDefaultLocalSessionName(): string {
  return `Local Terminal (${getDefaultLocalShellLabel()})`;
}

/**
 * Formats a saved/active session display name with OS-accurate local shell localization
 * (e.g. `本地终端 (Zsh)` on macOS, `本地终端 (Bash)` on Linux, `本地终端 (PowerShell)` on Windows).
 */
export function formatLocalizedSessionName(
  name: string,
  type: Session['type'],
  t: (key: I18nKey) => string
): string {
  if (type === 'local') {
    if (
      name.includes('PowerShell') ||
      name === '本地终端 (PowerShell)' ||
      name === 'Local Terminal (PowerShell)' ||
      /^本地终端\s*\((?:PowerShell|Zsh|Bash|Fish|Nushell|Sh)\)$/i.test(name) ||
      /^Local Terminal\s*\((?:PowerShell|Zsh|Bash|Fish|Nushell|Sh)\)$/i.test(name) ||
      name.includes('控制台') ||
      name.includes('Console')
    ) {
      return `${t('local_terminal')} (${getDefaultLocalShellLabel()})`;
    }
    if (name.startsWith('本地终端 #') || name.startsWith('Local Terminal #')) {
      const num = name.replace(/[^0-9]/g, '');
      return `${t('local_terminal')} #${num}`;
    }
    if (name === '本地终端' || name === 'Local Terminal') {
      return t('local_terminal');
    }
  }
  return name;
}
