import React from 'react';
import type { ThemeId } from '../utils/theme';
import {
  parsePromptForDisplay,
  type PromptStyle,
} from '../utils/promptStyle';
import { splitPromptSigil, type LocalGitStatus } from '../utils/streamPromptFormatter';

interface SegmentPalette {
  bg: string;
  fg: string;
  pillBg: string;
  pillBorder: string;
  pillFg?: string;
}

interface ThemePromptPalette {
  chevronStroke: string;
  classicPrompt: string;
  classicCyan: string;
  classicMuted: string;
  classicGit: string;
  classicDirty: string;
  classicAhead: string;
  classicBehind: string;
  classicParen: string;
  local: [SegmentPalette, SegmentPalette];
  sshUser: [SegmentPalette, SegmentPalette];
  sshRoot: [SegmentPalette, SegmentPalette];
  gitClean: SegmentPalette;
  gitDirty: SegmentPalette;
  specialBadge: SegmentPalette;
}

const PROMPT_PALETTES: Record<ThemeId, ThemePromptPalette> = {
  default: {
    chevronStroke: 'rgba(255, 255, 255, 0.12)',
    classicPrompt: '#34d399',
    classicCyan: '#22d3ee',
    classicMuted: '#94a3b8',
    classicGit: '#38bdf8',
    classicDirty: '#fbbf24',
    classicAhead: '#34d399',
    classicBehind: '#fb7185',
    classicParen: '#64748b',
    local: [
      { bg: '#1e3a5f', fg: '#dbeafe', pillBg: 'rgba(59, 130, 246, 0.18)', pillBorder: 'rgba(96, 165, 250, 0.36)' },
      { bg: '#152238', fg: '#cbd5e1', pillBg: 'rgba(30, 41, 59, 0.72)', pillBorder: 'rgba(71, 85, 105, 0.52)' },
    ],
    sshUser: [
      { bg: '#1c3259', fg: '#bfdbfe', pillBg: 'rgba(59, 130, 246, 0.18)', pillBorder: 'rgba(96, 165, 250, 0.38)' },
      { bg: '#141f33', fg: '#cbd5e1', pillBg: 'rgba(30, 41, 59, 0.72)', pillBorder: 'rgba(71, 85, 105, 0.52)' },
    ],
    sshRoot: [
      {
        bg: '#1e3a6e',
        fg: '#e0f2fe',
        pillBg: 'rgba(59, 130, 246, 0.20)',
        pillBorder: 'rgba(96, 165, 250, 0.45)',
      },
      { bg: '#162235', fg: '#cbd5e1', pillBg: 'rgba(30, 41, 59, 0.72)', pillBorder: 'rgba(71, 85, 105, 0.52)' },
    ],
    gitClean: {
      bg: '#132d2b',
      fg: '#6ee7b7',
      pillBg: 'rgba(16, 185, 129, 0.14)',
      pillBorder: 'rgba(52, 211, 153, 0.35)',
    },
    gitDirty: {
      bg: '#2b2314',
      fg: '#fcd34d',
      pillBg: 'rgba(245, 158, 11, 0.15)',
      pillBorder: 'rgba(251, 191, 36, 0.38)',
    },
    specialBadge: {
      bg: '#242142',
      fg: '#c4b5fd',
      pillBg: 'rgba(139, 92, 246, 0.16)',
      pillBorder: 'rgba(167, 139, 250, 0.36)',
    },
  },
  dark: {
    chevronStroke: 'rgba(255, 255, 255, 0.10)',
    classicPrompt: '#23d18b',
    classicCyan: '#29b8db',
    classicMuted: '#a1a1aa',
    classicGit: '#60a5fa',
    classicDirty: '#facc15',
    classicAhead: '#4ade80',
    classicBehind: '#f87171',
    classicParen: '#71717a',
    local: [
      { bg: '#2c2c34', fg: '#f4f4f5', pillBg: '#27272d', pillBorder: '#3f3f48' },
      { bg: '#222228', fg: '#d4d4d8', pillBg: '#1f1f24', pillBorder: '#34343c' },
    ],
    sshUser: [
      { bg: '#1f3352', fg: '#bfdbfe', pillBg: 'rgba(59, 130, 246, 0.16)', pillBorder: 'rgba(96, 165, 250, 0.36)' },
      { bg: '#24242a', fg: '#d4d4d8', pillBg: '#1f1f24', pillBorder: '#34343c' },
    ],
    sshRoot: [
      {
        bg: '#273549',
        fg: '#f4f4f5',
        pillBg: 'rgba(59, 130, 246, 0.18)',
        pillBorder: 'rgba(96, 165, 250, 0.42)',
      },
      { bg: '#222228', fg: '#d4d4d8', pillBg: '#1f1f24', pillBorder: '#34343c' },
    ],
    gitClean: {
      bg: '#1b3129',
      fg: '#6ee7b7',
      pillBg: 'rgba(34, 197, 94, 0.13)',
      pillBorder: 'rgba(74, 222, 128, 0.32)',
    },
    gitDirty: {
      bg: '#312819',
      fg: '#fde047',
      pillBg: 'rgba(234, 179, 8, 0.13)',
      pillBorder: 'rgba(250, 204, 21, 0.35)',
    },
    specialBadge: {
      bg: '#2a263a',
      fg: '#d8b4fe',
      pillBg: 'rgba(168, 85, 247, 0.15)',
      pillBorder: 'rgba(192, 132, 252, 0.35)',
    },
  },
  light: {
    chevronStroke: 'rgba(15, 23, 42, 0.09)',
    classicPrompt: '#1a7f37',
    classicCyan: '#0e7490',
    classicMuted: '#57606a',
    classicGit: '#0969da',
    classicDirty: '#9a6700',
    classicAhead: '#116329',
    classicBehind: '#cf222e',
    classicParen: '#94a3b8',
    local: [
      { bg: '#0969da', fg: '#ffffff', pillBg: '#eaf2fb', pillBorder: '#b6d4f5', pillFg: '#0550ae' },
      { bg: '#e6eef8', fg: '#0a3069', pillBg: '#f3f4f6', pillBorder: '#d0d7de', pillFg: '#334155' },
    ],
    sshUser: [
      { bg: '#1f6feb', fg: '#ffffff', pillBg: '#eaf2fb', pillBorder: '#b6d4f5', pillFg: '#0550ae' },
      { bg: '#eef2f6', fg: '#24292f', pillBg: '#f6f8fa', pillBorder: '#d0d7de', pillFg: '#334155' },
    ],
    sshRoot: [
      {
        bg: '#0969da',
        fg: '#ffffff',
        pillBg: '#eaf2fb',
        pillBorder: '#79b8ff',
        pillFg: '#0550ae',
      },
      { bg: '#e6eef8', fg: '#1f2328', pillBg: '#f6f8fa', pillBorder: '#d0d7de', pillFg: '#334155' },
    ],
    gitClean: {
      bg: '#dafbe1',
      fg: '#116329',
      pillBg: '#e8f9ec',
      pillBorder: '#82d699',
      pillFg: '#116329',
    },
    gitDirty: {
      bg: '#fff3cd',
      fg: '#8a5300',
      pillBg: '#fff8dc',
      pillBorder: '#eab308',
      pillFg: '#8a5300',
    },
    specialBadge: {
      bg: '#8250df',
      fg: '#ffffff',
      pillBg: '#f3ecff',
      pillBorder: '#c4b5fd',
      pillFg: '#6639ba',
    },
  },
};

function formatGitRibbonLabel(git: LocalGitStatus): string {
  const parts: string[] = [`${git.branch}${git.dirty ? '*' : ''}`];
  if (git.ahead > 0) parts.push(`↑${git.ahead}`);
  if (git.behind > 0) parts.push(`↓${git.behind}`);
  return parts.join(' ');
}

const PROMPT_BADGE_SELECTOR = '[data-prompt-style="ribbon"], [data-prompt-style="pills"]';

function escapeRegexLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Pure helper to flatten Chromium/WebView2's stray inline-block newlines inside prompt ribbon/pill
 * segments while keeping all genuine newlines in multi-line command outputs intact.
 */
export function flattenPromptBadgeNewlines(rawText: string, badgeSegmentGroups: string[][]): string {
  let text = rawText;
  for (const segTexts of badgeSegmentGroups) {
    const clean = segTexts.map((s) => s.trim()).filter(Boolean);
    if (clean.length === 0) continue;
    const escaped = clean.map(escapeRegexLiteral);
    // Match Chromium's inline-block line breaks between segments and optional break right after the badge
    const pattern = new RegExp(
      escaped.join('[ \\t]*\\r?\\n[ \\t]*') + '([ \\t]*\\r?\\n[ \\t]*)?',
      'g'
    );
    const joined = clean.join(' ');
    text = text.replace(pattern, (match, trailingNl: string | undefined) => {
      if (!match.includes('\n')) return match;
      return trailingNl ? `${joined} ` : joined;
    });
  }
  return text;
}

/**
 * Returns single-line-normalized selection text when a browser Selection intersects any
 * layered ribbon/pill prompt badge, or `null` if no badge is involved (allowing default copy).
 */
export function getNormalizedPromptSelectionText(sel: Selection | null): string | null {
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const rawText = sel.toString();
  if (!rawText.includes('\n')) return null;

  const container = range.commonAncestorContainer;
  const rootEl =
    container.nodeType === Node.ELEMENT_NODE
      ? (container as Element)
      : container.parentElement;
  if (!rootEl) return null;

  const startEl =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;
  const endEl =
    range.endContainer.nodeType === Node.ELEMENT_NODE
      ? (range.endContainer as Element)
      : range.endContainer.parentElement;

  const startBadge = startEl?.closest(PROMPT_BADGE_SELECTOR) || null;
  const endBadge = endEl?.closest(PROMPT_BADGE_SELECTOR) || null;

  // Entire selection is inside a single prompt badge: collapse all inline-block line breaks
  if (startBadge && endBadge && startBadge === endBadge) {
    return rawText.replace(/[ \t]*\r?\n[ \t]*/g, ' ').replace(/ {2,}/g, ' ').trim();
  }

  const badges = Array.from(rootEl.querySelectorAll(PROMPT_BADGE_SELECTOR));
  if (startBadge && !badges.includes(startBadge)) {
    badges.unshift(startBadge);
  }
  if (endBadge && !badges.includes(endBadge)) {
    badges.push(endBadge);
  }
  if (badges.length === 0) return null;

  const groups: string[][] = [];
  for (const badge of badges) {
    if (!sel.containsNode(badge, true)) continue;
    const segEls = Array.from(badge.querySelectorAll('[data-prompt-seg="true"]'));
    const clippedSegs: string[] = [];
    for (const segEl of segEls) {
      if (!sel.containsNode(segEl, true)) continue;
      try {
        const segRange = document.createRange();
        segRange.selectNodeContents(segEl);
        if (range.compareBoundaryPoints(Range.START_TO_START, segRange) > 0) {
          segRange.setStart(range.startContainer, range.startOffset);
        }
        if (range.compareBoundaryPoints(Range.END_TO_END, segRange) < 0) {
          segRange.setEnd(range.endContainer, range.endOffset);
        }
        const part = segRange.toString().trim();
        if (part) clippedSegs.push(part);
      } catch {
        const fallback = (segEl.textContent || '').trim();
        if (fallback) clippedSegs.push(fallback);
      }
    }
    if (clippedSegs.length > 0) {
      groups.push(clippedSegs);
    }
  }

  if (groups.length === 0) return null;
  return flattenPromptBadgeNewlines(rawText, groups);
}

/**
 * React `onCopy` handler preventing Chromium/WebView2 from inserting stray newlines between
 * ribbon/pill prompt segments while leaving multi-line command outputs completely intact.
 */
export function normalizePromptCopyEvent(e: React.ClipboardEvent): void {
  if (typeof window === 'undefined') return;
  const normalized = getNormalizedPromptSelectionText(window.getSelection());
  if (normalized === null) return;
  e.clipboardData.setData('text/plain', normalized);
  e.preventDefault();
}

/**
 * Zero-width visual space rendered as a pure inline span (never flex/block) so Chromium
 * Selection.toString() serializes prompt segments + command on a single unbroken line.
 */
const CopySpace: React.FC = () => (
  <span className="select-text" style={{ fontSize: 0, lineHeight: 0 }}>
    {' '}
  </span>
);

export interface TerminalPromptBadgeProps {
  promptText: string;
  styleMode: PromptStyle;
  themeId: ThemeId;
  gitStatus?: LocalGitStatus | null;
  gitTooltip?: string;
  isSwitch?: boolean;
  isRemote?: boolean;
  isRepl?: boolean;
  isPlainInteractive?: boolean;
  isHistory?: boolean;
  toneOverride?: 'default' | 'muted' | 'cyan';
  trailingSpace?: boolean;
}

export const TerminalPromptBadge: React.FC<TerminalPromptBadgeProps> = ({
  promptText,
  styleMode,
  themeId,
  gitStatus,
  gitTooltip,
  isSwitch = false,
  isRemote = false,
  isRepl = false,
  isPlainInteractive = false,
  isHistory = false,
  toneOverride = 'default',
  trailingSpace = false,
}) => {
  const palette = PROMPT_PALETTES[themeId] || PROMPT_PALETTES.default;
  const isLight = themeId === 'light';
  const trimmed = (promptText || '').trim();
  if (!trimmed) return null;

  const plainColor =
    toneOverride === 'muted'
      ? palette.classicMuted
      : toneOverride === 'cyan'
      ? palette.classicCyan
      : palette.classicPrompt;

  // Classic plain-text mode: preserves Atermio's original monochrome styling 1:1
  if (styleMode === 'classic' || isPlainInteractive || toneOverride !== 'default') {
    const showGit = Boolean(gitStatus && !isPlainInteractive && toneOverride === 'default');
    const split = showGit ? splitPromptSigil(trimmed) : { body: trimmed, sigil: '' };
    return (
      <span
        data-prompt-style="classic"
        className={`inline font-mono text-xs select-text ${
          isHistory ? 'align-baseline' : 'leading-5'
        }`}
      >
        <span
          className="font-semibold whitespace-pre-wrap break-words"
          style={{ color: plainColor }}
        >
          {showGit ? split.body : trimmed}
        </span>
        {showGit && gitStatus && (
          <>
            {' '}
            <span title={gitTooltip} className="inline font-mono text-xs">
              <span style={{ color: palette.classicParen }}>(</span>
              <span className="font-semibold" style={{ color: palette.classicGit }}>
                {gitStatus.branch}
              </span>
              {gitStatus.dirty && (
                <span className="font-bold" style={{ color: palette.classicDirty }}>
                  *
                </span>
              )}
              {gitStatus.ahead > 0 && (
                <span className="ml-1" style={{ color: palette.classicAhead }}>
                  ↑{gitStatus.ahead}
                </span>
              )}
              {gitStatus.behind > 0 && (
                <span className="ml-1" style={{ color: palette.classicBehind }}>
                  ↓{gitStatus.behind}
                </span>
              )}
              <span style={{ color: palette.classicParen }}>)</span>
            </span>
            {split.sigil && (
              <>
                {' '}
                <span className="font-semibold" style={{ color: plainColor }}>
                  {split.sigil}
                </span>
              </>
            )}
          </>
        )}
        {trailingSpace && ' '}
      </span>
    );
  }

  const parsed = parsePromptForDisplay(trimmed, {
    isSwitch,
    isRemote,
    isRepl,
    isPlainInteractive,
  });

  // Unknown / interactive fallback: render clean plain text without mangling
  if (parsed.kind === 'plain') {
    return (
      <span
        data-prompt-style="plain"
        className="font-mono text-xs font-semibold whitespace-pre-wrap break-words select-text"
        style={{ color: plainColor }}
      >
        {parsed.raw}
        {trailingSpace ? ' ' : ''}
      </span>
    );
  }

  // Special environments (REPL, Serial, Copilot/MCP mirror): clean semantic pill + prompt
  if (parsed.kind === 'special') {
    const badgeCol = palette.specialBadge;
    const badgeFg = isLight && badgeCol.pillFg ? badgeCol.pillFg : badgeCol.fg;
    return (
      <span
        data-prompt-style={styleMode}
        data-prompt-kind="special"
        className={`inline font-mono text-xs select-text ${
          isHistory ? 'opacity-80 hover:opacity-100 transition-opacity mr-1.5' : 'mr-0.5'
        }`}
      >
        {parsed.badge && (
          <>
            <span
              className="inline-block align-middle px-1.5 mr-1 rounded text-[11px] font-semibold leading-[18px] whitespace-nowrap select-text"
              style={{
                backgroundColor: badgeCol.pillBg,
                color: badgeFg,
                border: `1px solid ${badgeCol.pillBorder}`,
              }}
            >
              {parsed.badge}
            </span>
            <CopySpace />
          </>
        )}
        <span
          className="font-semibold whitespace-pre-wrap break-words align-middle"
          style={{ color: plainColor }}
        >
          {parsed.label}
        </span>
        {trailingSpace && <CopySpace />}
      </span>
    );
  }

  // Structured shell prompt: [identity] -> [cwd] -> optional [git]
  const basePair = parsed.isRoot
    ? palette.sshRoot
    : parsed.isRemote
    ? palette.sshUser
    : palette.local;

  // Keep full real path in DOM (CSS max-w + truncate clips visually without corrupting copied text)
  const segments: Array<{
    text: string;
    title?: string;
    palette: SegmentPalette;
    bold?: boolean;
    maxWidthClass?: string;
  }> = [
    {
      text: parsed.identity,
      palette: basePair[0],
      bold: true,
      maxWidthClass: 'max-w-[200px]',
    },
    {
      text: parsed.cwd,
      title: parsed.cwd.length > 26 ? parsed.cwd : undefined,
      palette: basePair[1],
      maxWidthClass: 'max-w-[240px]',
    },
  ];

  if (gitStatus) {
    segments.push({
      text: formatGitRibbonLabel(gitStatus),
      title: gitTooltip,
      palette: gitStatus.dirty ? palette.gitDirty : palette.gitClean,
      maxWidthClass: 'max-w-[180px]',
    });
  }

  const heightPx = isHistory ? 18 : 20;
  const chevronW = 8;

  // IMPORTANT: Use pure `inline` / `inline-block` (ZERO `flex`/`inline-flex` containers)
  // so Chromium's Selection.toString() copies segments + command on ONE single line with no `\n` breaks.
  if (styleMode === 'pills') {
    return (
      <span
        data-prompt-style="pills"
        data-prompt-role={parsed.isRoot ? 'root' : parsed.isRemote ? 'remote' : 'local'}
        className={`inline font-mono text-[11.5px] select-text ${
          isHistory ? 'opacity-80 hover:opacity-100 transition-opacity mr-1.5' : 'mr-0.5'
        }`}
      >
        {segments.map((seg, idx) => {
          const fg = isLight && seg.palette.pillFg ? seg.palette.pillFg : seg.palette.fg;
          return (
            <React.Fragment key={`${idx}-${seg.text}`}>
              <span
                data-prompt-seg="true"
                title={seg.title}
                className={`inline-block align-middle px-1.5 rounded-[5px] truncate select-text ${
                  idx < segments.length - 1 ? 'mr-1' : ''
                } ${seg.bold ? 'font-semibold' : 'font-medium'} ${seg.maxWidthClass || ''}`}
                style={{
                  backgroundColor: seg.palette.pillBg,
                  color: fg,
                  border: `1px solid ${seg.palette.pillBorder}`,
                  height: `${heightPx}px`,
                  lineHeight: `${heightPx - 2}px`,
                }}
              >
                {seg.text}
              </span>
              {idx < segments.length - 1 && <CopySpace />}
            </React.Fragment>
          );
        })}
        {trailingSpace && <CopySpace />}
      </span>
    );
  }

  // Default: Layered Powerline Ribbon (pure inline-block + seamless SVG chevrons, single-line copyable)
  return (
    <span
      data-prompt-style="ribbon"
      data-prompt-role={parsed.isRoot ? 'root' : parsed.isRemote ? 'remote' : 'local'}
      className={`inline font-mono text-[11.5px] whitespace-nowrap select-text ${
        isHistory ? 'opacity-80 hover:opacity-100 transition-opacity mr-1.5' : 'mr-0.5'
      }`}
    >
      {segments.map((seg, idx) => {
        const nextSeg = idx + 1 < segments.length ? segments[idx + 1] : null;
        return (
          <React.Fragment key={`${idx}-${seg.text}`}>
            <span
              data-prompt-seg="true"
              title={seg.title}
              className={`inline-block align-middle truncate select-text ${
                seg.bold ? 'font-semibold' : 'font-medium'
              } ${seg.maxWidthClass || ''}`}
              style={{
                backgroundColor: seg.palette.bg,
                color: seg.palette.fg,
                height: `${heightPx}px`,
                lineHeight: `${heightPx}px`,
                paddingLeft: idx === 0 ? '7px' : '6px',
                paddingRight: '6px',
                borderTopLeftRadius: idx === 0 ? '4px' : undefined,
                borderBottomLeftRadius: idx === 0 ? '4px' : undefined,
              }}
            >
              {seg.text}
            </span>
            <svg
              aria-hidden="true"
              width={chevronW}
              height={heightPx}
              viewBox={`0 0 ${chevronW} ${heightPx}`}
              className="inline-block align-middle select-none pointer-events-none"
              style={{ backgroundColor: nextSeg ? nextSeg.palette.bg : 'transparent' }}
            >
              <polygon
                points={`0,0 ${chevronW - 0.6},${heightPx / 2} 0,${heightPx}`}
                fill={seg.palette.bg}
              />
              {nextSeg && (
                <polyline
                  points={`0,0 ${chevronW - 0.6},${heightPx / 2} 0,${heightPx}`}
                  fill="none"
                  stroke={palette.chevronStroke}
                  strokeWidth="1"
                />
              )}
            </svg>
            {nextSeg && <CopySpace />}
          </React.Fragment>
        );
      })}
      {trailingSpace && <CopySpace />}
    </span>
  );
};
