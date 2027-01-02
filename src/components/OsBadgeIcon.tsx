import React from 'react';
import { Network } from 'lucide-react';

export type DetectedOsFamily =
  | 'ubuntu'
  | 'debian'
  | 'rocky'
  | 'centos'
  | 'rhel'
  | 'alma'
  | 'fedora'
  | 'alpine'
  | 'arch'
  | 'opensuse'
  | 'oracle'
  | 'kali'
  | 'windows'
  | 'macos'
  | 'freebsd'
  | 'linux'
  | 'network'
  | 'unknown';

export function resolveOsFamily(detectedOs?: string | null): DetectedOsFamily {
  if (!detectedOs) return 'unknown';
  const s = detectedOs.trim().toLowerCase();
  if (!s) return 'unknown';

  if (
    s.includes('switch') ||
    s.includes('router') ||
    s.includes('network appliance') ||
    s.includes('comware') ||
    s.includes('h3c') ||
    s.includes('huawei') ||
    s.includes('vrp') ||
    s.includes('cisco') ||
    s.includes('ios xe') ||
    s.includes('nx-os') ||
    s.includes('ruijie') ||
    s.includes('rgos') ||
    s.includes('junos') ||
    s.includes('fortigate') ||
    s.includes('mikrotik') ||
    s.includes('routeros')
  ) {
    return 'network';
  }
  if (s.includes('ubuntu')) return 'ubuntu';
  if (s.includes('debian')) return 'debian';
  if (s.includes('rocky')) return 'rocky';
  if (s.includes('almalinux') || s.includes('alma')) return 'alma';
  if (s.includes('centos')) return 'centos';
  if (s.includes('red hat') || s.includes('rhel')) return 'rhel';
  if (s.includes('fedora')) return 'fedora';
  if (s.includes('alpine')) return 'alpine';
  if (s.includes('arch') || s.includes('manjaro')) return 'arch';
  if (s.includes('opensuse') || s.includes('suse') || s.includes('sles')) return 'opensuse';
  if (s.includes('oracle linux') || s.includes('oracle')) return 'oracle';
  if (s.includes('kali')) return 'kali';
  if (s.includes('windows') || s.includes('win32') || s.includes('win64') || s.includes('powershell')) {
    return 'windows';
  }
  if (s.includes('macos') || s.includes('darwin') || s.includes('mac os') || s.includes('osx')) {
    return 'macos';
  }
  if (s.includes('freebsd') || s.includes('openbsd') || s.includes('netbsd')) return 'freebsd';
  if (s.includes('linux') || s.includes('unix')) return 'linux';
  return 'unknown';
}

interface OsBadgeIconProps {
  osName?: string | null;
  className?: string;
  /** When true, render the generic Linux Tux icon instead of null for unrecognized OS strings. */
  fallbackToLinux?: boolean;
}

/**
 * Renders a compact, crisp inline SVG icon representing the detected OS/platform.
 * Shared across the session list (Sidebar) and telemetry bar (RemoteStatusBar).
 */
export const OsBadgeIcon: React.FC<OsBadgeIconProps> = ({
  osName,
  className = 'w-3.5 h-3.5',
  fallbackToLinux = false,
}) => {
  const rawFamily = resolveOsFamily(osName);
  if (rawFamily === 'unknown' && !fallbackToLinux) return null;
  const family = rawFamily === 'unknown' ? 'linux' : rawFamily;

  const title = osName?.trim() || family;

  if (family === 'network') {
    return (
      <span className="inline-flex items-center justify-center flex-shrink-0" title={title}>
        <Network className={`${className} text-amber-400`} />
      </span>
    );
  }

  const wrap = (svg: React.ReactNode) => (
    <span className="inline-flex items-center justify-center flex-shrink-0" title={title}>
      {svg}
    </span>
  );

  switch (family) {
    case 'ubuntu':
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <circle cx="12" cy="12" r="10" fill="#E95420" />
          <circle cx="12" cy="12" r="4.2" stroke="#fff" strokeWidth="1.8" />
          <circle cx="12" cy="5.4" r="1.5" fill="#fff" />
          <circle cx="6.3" cy="15.3" r="1.5" fill="#fff" />
          <circle cx="17.7" cy="15.3" r="1.5" fill="#fff" />
        </svg>
      );
    case 'debian':
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <path
            d="M12.2 3C7.2 3 3.5 7 3.5 11.7c0 4.9 3.6 8.8 8.3 9.3-.8-.7-1.2-1.4-1.2-2.2 0-.6.3-1 .8-1.4-2.5-.6-4.1-2.8-4.1-5.6 0-3.2 2.4-5.7 5.6-5.7 2.8 0 4.9 1.8 4.9 4.5 0 2.3-1.5 4.2-3.6 4.2-1.3 0-2.2-.8-2.2-2 0-1 .7-1.7 1.6-1.7.7 0 1.2.4 1.3 1.1.3-.3.5-.8.5-1.4 0-1.4-1.1-2.5-2.6-2.5-2 0-3.5 1.5-3.5 3.6 0 2.5 1.9 4.4 4.5 4.4 3.5 0 6.1-2.7 6.1-6.5C20.5 6.4 16.9 3 12.2 3z"
            fill="#D70A53"
          />
        </svg>
      );
    case 'rocky':
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <circle cx="12" cy="12" r="10" fill="#10B981" />
          <path d="M5.5 16.5l6.5-7 3.5 3.7 3-3.2" stroke="#fff" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'centos':
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <rect x="4" y="4" width="7.2" height="7.2" rx="1.2" fill="#932279" />
          <rect x="12.8" y="4" width="7.2" height="7.2" rx="1.2" fill="#EFA724" />
          <rect x="4" y="12.8" width="7.2" height="7.2" rx="1.2" fill="#9CCD2A" />
          <rect x="12.8" y="12.8" width="7.2" height="7.2" rx="1.2" fill="#262577" />
        </svg>
      );
    case 'rhel':
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <path d="M3 15.5c2.2 2.4 5.5 3.5 9 3.5 4.8 0 8.8-2 9-4.7 0-1.4-1.3-2.5-3.4-2.8l-.6-2.5C16.6 7.4 15.3 6.5 14 7l-1.5.5c-.5.2-1 .2-1.5 0L9.5 7C8.2 6.5 7 7.4 6.6 9l-.6 2.5C4.1 11.9 3 13 3 14.3v1.2z" fill="#EE0000" />
        </svg>
      );
    case 'fedora':
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <circle cx="12" cy="12" r="10" fill="#294172" />
          <path d="M13 17V9.8a2.6 2.6 0 012.6-2.6c1 0 1.8.6 2.1 1.4M9.8 14.4a2.6 2.6 0 112.6 2.6H9.8v-2.6zm0 0H15" stroke="#fff" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'alma':
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <path d="M12 3l2.2 5.4L20 7.6l-3.6 4.7L20 17l-5.8-.8L12 21l-2.2-4.8L4 17l3.6-4.7L4 7.6l5.8.8L12 3z" fill="#38BDF8" />
          <circle cx="12" cy="12" r="2.6" fill="#0F172A" />
        </svg>
      );
    case 'alpine':
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <polygon points="12,3 21,8.2 21,15.8 12,21 3,15.8 3,8.2" fill="#0D597F" />
          <path d="M6.5 14.5l3.5-4 2.5 2.8 1.8-2 3.2 3.2" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'arch':
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <path d="M12 3c-1.5 3.6-2.9 6.5-4.3 9.2-.7 1.4-2.1 4-4.7 8.3 2.5-1.5 4.9-2.4 7-2.7-.2-.8-.3-1.4-.1-2.2.3-1.2 1.2-2.1 2.1-2.1s1.8.9 2.1 2.1c.2.8.1 1.4-.1 2.2 2.1.3 4.5 1.2 7 2.7-2.6-4.3-4-6.9-4.7-8.3C14.9 9.5 13.5 6.6 12 3z" fill="#1793D1" />
        </svg>
      );
    case 'opensuse':
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <circle cx="12" cy="12" r="10" fill="#73BA25" />
          <path d="M6.5 13.5c1.5-2.5 4.5-3.5 8-3 1.5.2 2.8.8 3 1.8-.8.5-2 .6-3.2.5-2.6-.2-5.1.8-7.8 2.2z" fill="#fff" />
          <circle cx="15.5" cy="11.2" r="1" fill="#1E293B" />
        </svg>
      );
    case 'oracle':
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <rect x="2.5" y="6.5" width="19" height="11" rx="5.5" stroke="#F80000" strokeWidth="2.8" />
        </svg>
      );
    case 'kali':
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <circle cx="12" cy="12" r="10" fill="#1E293B" stroke="#38BDF8" strokeWidth="1.6" />
          <path d="M7 14c1.5-3 4.5-5 8-5l2 1.2-2.2 1.5c-1.5 0-2.8.7-3.6 2 1.3.2 2.5.8 3.3 1.8-2.8-.2-5.2.3-7.5-1.5z" fill="#38BDF8" />
        </svg>
      );
    case 'windows':
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <path d="M3 5.5l7.5-1v6.8H3V5.5zm8.8-1.2L21 3v8.3h-9.2V4.3zM3 12.7h7.5v6.8L3 18.5v-5.8zm8.8 0H21V21l-9.2-1.3v-7z" fill="#38BDF8" />
        </svg>
      );
    case 'macos':
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <path d="M16.5 12.7c0-2.1 1.7-3.2 1.8-3.2-1-1.4-2.5-1.6-3-1.7-1.3-.1-2.5.8-3.1.8s-1.6-.7-2.6-.7c-1.4 0-2.6.8-3.3 2-1.4 2.4-.4 6 1 8 .7 1 1.5 2 2.5 2 1 0 1.4-.6 2.6-.6 1.2 0 1.6.6 2.6.6 1.1 0 1.8-1 2.4-2 .8-1.1 1.1-2.2 1.1-2.3 0 0-2-.8-2-2.9zM14.4 6.5c.5-.7.9-1.6.8-2.5-.8 0-1.8.5-2.3 1.2-.5.6-.9 1.5-.8 2.4.9.1 1.8-.4 2.3-1.1z" fill="#CBD5E1" />
        </svg>
      );
    case 'freebsd':
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <circle cx="12" cy="13" r="8" fill="#AB2B28" />
          <path d="M5.5 7.5l2.5 1-1.2 2.8-1.3-3.8zm13 0l-2.5 1 1.2 2.8 1.3-3.8z" fill="#AB2B28" />
        </svg>
      );
    case 'linux':
    default:
      return wrap(
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-label={title}>
          <path d="M12 3c-2.2 0-3.5 1.8-3.5 4.2 0 1.4-.3 2.5-.9 3.6C6.4 13 5.5 15 5.8 17c.2 1.3 1.1 2.2 2.4 2.5h7.6c1.3-.3 2.2-1.2 2.4-2.5.3-2-.6-4-1.8-6.2-.6-1.1-.9-2.2-.9-3.6C15.5 4.8 14.2 3 12 3z" fill="#E2E8F0" />
          <ellipse cx="12" cy="15.2" rx="3.4" ry="3.2" fill="#0F172A" fillOpacity="0.18" />
          <circle cx="10.7" cy="7.3" r="0.8" fill="#0F172A" />
          <circle cx="13.3" cy="7.3" r="0.8" fill="#0F172A" />
          <path d="M10.8 9h2.4L12 10.6 10.8 9z" fill="#F59E0B" />
          <path d="M7.2 19.6l2.4-.6.8 1.4H7.2v-.8zm9.6 0l-2.4-.6-.8 1.4h3.2v-.8z" fill="#F59E0B" />
        </svg>
      );
  }
};
