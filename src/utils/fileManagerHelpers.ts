/**
 * Pure formatting, permission, breadcrumb, and parent-directory resolution helpers
 * extracted from FileManager.tsx for cross-platform (POSIX, Windows, Network Switch) testability.
 */

export interface BreadcrumbSegment {
  name: string;
  path: string;
}

/**
 * Converts numeric permissions (e.g. `0755`, `644`) or raw strings into readable symbolic
 * permissions (e.g. `drwxr-xr-x`).
 */
export function formatPermissions(perm: string, isDir?: boolean): string {
  if (!perm) return isDir ? 'drwxr-xr-x' : '-rw-r--r--';
  const trimmed = perm.trim();
  // Already symbolic
  if (trimmed.includes('r') || trimmed.includes('w') || trimmed.includes('x')) {
    return trimmed;
  }
  // Octal numbers e.g. 0755, 755, 644
  const clean = trimmed.replace(/^0+/, '');
  const digits = clean.length === 3 ? clean : clean.padStart(3, '0').slice(-3);
  const octalToRwx = (d: string) => {
    const n = parseInt(d, 10);
    return (n & 4 ? 'r' : '-') + (n & 2 ? 'w' : '-') + (n & 1 ? 'x' : '-');
  };
  const prefix = isDir ? 'd' : '-';
  if (digits.length === 3 && !isNaN(parseInt(digits, 10))) {
    return prefix + octalToRwx(digits[0]) + octalToRwx(digits[1]) + octalToRwx(digits[2]);
  }
  return trimmed;
}

/** Formats a Unix timestamp (seconds) or raw formatted string into `YYYY-MM-DD HH:MM`. */
export function formatFileTime(timestamp: number, rawStr?: string | null): string {
  if (rawStr && rawStr.trim()) return rawStr.trim();
  if (!timestamp || timestamp <= 0) return '-';
  const d = new Date(timestamp * 1000);
  const pad = (n: number) => n.toString().padStart(2, '0');
  const year = d.getFullYear();
  const month = pad(d.getMonth() + 1);
  const day = pad(d.getDate());
  const hours = pad(d.getHours());
  const mins = pad(d.getMinutes());
  return `${year}-${month}-${day} ${hours}:${mins}`;
}

/** Formats a byte count into a bounded human-readable string (`B`..`PB`). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(sizes.length - 1, Math.max(0, Math.floor(Math.log(bytes) / Math.log(k))));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

/** Formats transfer speed in bytes/sec. */
export function formatSpeed(bps: number): string {
  return `${formatBytes(bps)}/s`;
}

/**
 * Builds remote directory breadcrumbs supporting both POSIX `/` roots and network switch
 * storage roots (e.g., `flash:/`, `slot1#flash:/diagfile`).
 */
export function buildRemoteBreadcrumbs(currentPath: string): BreadcrumbSegment[] {
  if (!currentPath || currentPath === '~') {
    return [{ name: '~', path: '~' }];
  }
  const swMatch = currentPath.match(/^([a-zA-Z0-9#_-]+:)\/?(.*)$/);
  if (swMatch) {
    const rootPrefix = `${swMatch[1]}/`;
    const rest = (swMatch[2] || '').replace(/^\/+|\/+$/g, '');
    const result: BreadcrumbSegment[] = [{ name: rootPrefix, path: rootPrefix }];
    if (rest) {
      const parts = rest.split('/').filter(Boolean);
      let accum = swMatch[1];
      for (const part of parts) {
        accum += '/' + part;
        result.push({ name: part, path: accum });
      }
    }
    return result;
  }
  const clean = currentPath.startsWith('/') ? currentPath : '/' + currentPath;
  const parts = clean.split('/').filter(Boolean);
  const result: BreadcrumbSegment[] = [{ name: '/', path: '/' }];
  let accum = '';
  for (const part of parts) {
    accum += '/' + part;
    result.push({ name: part, path: accum });
  }
  return result;
}

/** Builds local filesystem breadcrumbs for both Windows drive paths and POSIX roots. */
export function buildLocalBreadcrumbs(localCurrentPath: string): BreadcrumbSegment[] {
  if (!localCurrentPath) return [];
  const normalized = localCurrentPath.replace(/\\/g, '/');
  const isWindows = /^[A-Za-z]:\//.test(normalized);
  const parts = normalized.split('/').filter(Boolean);

  if (isWindows && parts.length > 0) {
    const drive = parts[0] + '/';
    const result: BreadcrumbSegment[] = [{ name: parts[0], path: drive }];
    let accum = parts[0];
    for (let i = 1; i < parts.length; i++) {
      accum += '/' + parts[i];
      result.push({ name: parts[i], path: accum });
    }
    return result;
  }
  const result: BreadcrumbSegment[] = [{ name: '/', path: '/' }];
  let accum = '';
  for (const part of parts) {
    accum += '/' + part;
    result.push({ name: part, path: accum });
  }
  return result;
}

/**
 * Computes the parent directory for a remote POSIX or network-switch path,
 * returning `null` when already at the filesystem root.
 */
export function resolveRemoteParentPath(currentPath: string): string | null {
  const swMatch = currentPath.match(/^([a-zA-Z0-9#_-]+:)\/?(.*)$/);
  if (swMatch) {
    const rootPrefix = `${swMatch[1]}/`;
    const rest = (swMatch[2] || '').replace(/^\/+|\/+$/g, '');
    if (!rest) return null;
    const lastSlash = rest.lastIndexOf('/');
    if (lastSlash < 0) return rootPrefix;
    return `${swMatch[1]}/${rest.substring(0, lastSlash)}`;
  }
  const clean = currentPath.replace(/\/+$/, '');
  if (clean === '' || clean === '/') return null;
  const lastSlash = clean.lastIndexOf('/');
  if (lastSlash <= 0) return '/';
  return clean.substring(0, lastSlash);
}
