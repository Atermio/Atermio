import React from 'react';

/**
 * Get terminal highlight styling based on filename extension or name
 */
function getFileNameColor(fileName: string): string {
  const lower = fileName.toLowerCase().trim();

  // Directory (ends with /)
  if (lower.endsWith('/')) {
    return 'text-cyan-300 font-bold';
  }

  // Executables and system scripts: vibrant emerald green
  if (
    lower.endsWith('*') ||
    lower.endsWith('.exe') ||
    lower.endsWith('.cmd') ||
    lower.endsWith('.bat') ||
    lower.endsWith('.ps1') ||
    lower.endsWith('.sh') ||
    lower.endsWith('.vbs') ||
    lower.endsWith('.bin') ||
    lower.endsWith('.dll') ||
    lower.endsWith('.so') ||
    lower.endsWith('.AppImage')
  ) {
    return 'text-emerald-400 font-semibold';
  }

  // Source code and core programming languages: sky blue
  if (
    lower.endsWith('.ts') ||
    lower.endsWith('.tsx') ||
    lower.endsWith('.js') ||
    lower.endsWith('.jsx') ||
    lower.endsWith('.rs') ||
    lower.endsWith('.py') ||
    lower.endsWith('.go') ||
    lower.endsWith('.c') ||
    lower.endsWith('.cpp') ||
    lower.endsWith('.h') ||
    lower.endsWith('.hpp') ||
    lower.endsWith('.java') ||
    lower.endsWith('.html') ||
    lower.endsWith('.css') ||
    lower.endsWith('.scss') ||
    lower.endsWith('.vue') ||
    lower.endsWith('.sql')
  ) {
    return 'text-sky-300 font-medium';
  }

  // Configuration files and data exchange formats: amber yellow
  if (
    lower.endsWith('.json') ||
    lower.endsWith('.toml') ||
    lower.endsWith('.yaml') ||
    lower.endsWith('.yml') ||
    lower.endsWith('.xml') ||
    lower.endsWith('.ini') ||
    lower.endsWith('.env') ||
    lower.endsWith('.config') ||
    lower.endsWith('.conf') ||
    lower.endsWith('.cfg') ||
    lower.endsWith('.service') ||
    lower.endsWith('.repo') ||
    lower.endsWith('.properties')
  ) {
    return 'text-amber-300 font-medium';
  }

  // Documentation, logs, and notes: indigo / soft purple
  if (
    lower.endsWith('.md') ||
    lower.endsWith('.txt') ||
    lower.endsWith('.log') ||
    lower.endsWith('.rst') ||
    lower.endsWith('.pdf') ||
    lower.endsWith('.doc') ||
    lower.endsWith('.docx')
  ) {
    return 'text-indigo-300';
  }

  // Lock files, archives, and disk images: rose / coral orange
  if (
    lower.endsWith('.lock') ||
    lower.endsWith('.zip') ||
    lower.endsWith('.tar') ||
    lower.endsWith('.gz') ||
    lower.endsWith('.xz') ||
    lower.endsWith('.bz2') ||
    lower.endsWith('.7z') ||
    lower.endsWith('.rar') ||
    lower.endsWith('.tgz') ||
    lower.endsWith('.rpm') ||
    lower.endsWith('.deb') ||
    lower.endsWith('.iso')
  ) {
    return 'text-rose-400 font-medium';
  }

  // Hidden files and metadata configs (.gitignore, .bashrc, etc.): muted italic
  if (lower.startsWith('.')) {
    return 'text-slate-400 italic';
  }

  return 'text-slate-200';
}

/**
 * ANSI standard 16 colors and attributes mapping table
 */
const ANSI_COLOR_MAP: Record<number, string> = {
  30: 'text-slate-500',
  31: 'text-rose-400 font-medium',
  32: 'text-emerald-400 font-medium',
  33: 'text-amber-400 font-medium',
  34: 'text-cyan-400 font-semibold', // Linux ls default directory color 34 (enhanced to high-contrast cyan on dark background)
  35: 'text-purple-400 font-medium',
  36: 'text-cyan-300 font-medium',
  37: 'text-slate-200',
  90: 'text-slate-500',
  91: 'text-rose-300 font-medium',
  92: 'text-emerald-300 font-semibold',
  93: 'text-amber-300 font-medium',
  94: 'text-sky-300 font-bold',
  95: 'text-purple-300 font-medium',
  96: 'text-cyan-300 font-semibold',
  97: 'text-white font-semibold',
};

/**
 * 256-color common index mapping table
 */
function mapAnsi256Color(idx: number): string {
  if (idx === 0) return 'text-slate-500';
  if (idx === 1 || idx === 9 || idx === 160 || idx === 196) return 'text-rose-400 font-medium';
  if (idx === 2 || idx === 10 || idx === 34 || idx === 40 || idx === 46 || idx === 82) return 'text-emerald-400 font-semibold';
  if (idx === 3 || idx === 11 || idx === 178 || idx === 214 || idx === 220 || idx === 226) return 'text-amber-300 font-medium';
  if (idx === 4 || idx === 12 || idx === 27 || idx === 33 || idx === 39 || idx === 45 || idx === 75) return 'text-cyan-300 font-bold';
  if (idx === 5 || idx === 13 || idx === 135 || idx === 141 || idx === 201) return 'text-purple-300 font-medium';
  if (idx === 6 || idx === 14 || idx === 44 || idx === 51 || idx === 87) return 'text-cyan-300 font-medium';
  if (idx >= 232 && idx <= 255) {
    if (idx < 240) return 'text-slate-500';
    if (idx < 248) return 'text-slate-400';
    return 'text-slate-200';
  }
  if (idx >= 16 && idx <= 231) {
    const val = idx - 16;
    const r = Math.floor(val / 36);
    const g = Math.floor((val % 36) / 6);
    const b = val % 6;
    if (r === g && g === b) return 'text-slate-300';
    if (g > r && g >= b) return 'text-emerald-400 font-semibold';
    if (b > r && b > g) return 'text-cyan-300 font-bold';
    if (r > g && r > b) return 'text-rose-400 font-medium';
    if (r >= 3 && g >= 3 && b <= 2) return 'text-amber-300 font-medium';
    if (r >= 3 && b >= 3 && g <= 2) return 'text-purple-300 font-medium';
  }
  return 'text-sky-300';
}

/**
 * Strips all non-color terminal escape codes, OSC sequences, DEC modes, and control characters.
 * When preserveColors is true, keeps SGR color sequences \x1b[...m.
 */
export function stripTerminalEscapes(str: string, preserveColors: boolean = false): string {
  if (!str) return '';

  let res = str
    // 1. OSC sequences: \x1b] ... (\x07 | \x1b\ | \n | $) or raw ^] ... ^G, or unescaped ]0;title
    .replace(/(?:\x1b\]|\x9d|\]0;)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|[\r\n]|$)/g, '')
    .replace(/\^\][^\^]*(?:\^G|[\r\n]|$)/g, '')
    // 2. DEC private mode sequences: \x1b[?...[a-zA-Z] or [?digits[a-zA-Z] (e.g. ?2004l, ?1004l, ?25h, ?9001l)
    .replace(/(?:\x1b\[|\x9b)\?[0-9;]*[a-zA-Z]|\[\?[0-9;]+[a-zA-Z]/g, '')
    // 3. Terminal modes, character set selections, and keypad sequences
    .replace(/\x1b[=><]/g, '')
    .replace(/\x1b\([AB012]/g, '')
    // 4. Standalone bell, backspace, and non-printable control characters (preserving \n, \r and \t)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, '');

  if (preserveColors) {
    // Normalize orphaned ANSI SGR codes without ESC (e.g. [34m, [1m, [38;5;34m, standalone [m) into valid \x1b[...m
    res = res.replace(/(?<!\x1b)\[((?:\d+(?:;\d+)*)m|m(?![a-zA-Z0-9_\]/-]))/g, '\x1b[$1');
    // Strip non-SGR CSI codes (everything other than lowercase m)
    res = res.replace(/(?:\x1b\[|\x9b)[\d;?><=]*[\x20-\x2f]*[A-Za-ln-z]/g, '');
    // Strip any dangling ESC/C1 characters not part of \x1b[...m
    res = res.replace(/\x1b(?!\[[0-9;:]*m)/g, '');
    res = res.replace(/\x9b(?!\[?[0-9;:]*m)/g, '');
  } else {
    // Strip all CSI codes including colors and orphaned unescaped SGR codes (never stripping words like [yes/no] or [mac])
    res = res.replace(/(?:\x1b\[|\x9b)[\d;?><=]*[\x20-\x2f]*[a-zA-Z]/g, '');
    res = res.replace(/(?<!\x1b)\[(?:(?:\d+(?:;\d+)*)m|m(?![a-zA-Z0-9_\]/-]))/g, '');
    // Strip corrupted CSI sequences where ESC became NUL (\x00) or 0 before numeric CSI parameters
    res = res.replace(/(?:\x00\[\??\d*(?:;\d+)*[a-zA-Z=]|0\[\d+(?:;\d+)*[a-zA-Z=])/g, '');
    res = res.replace(/(?:\x00|0)\[K|\[K(?![a-zA-Z0-9_\]/-])/g, '');
    res = res.replace(/(?:\x00|0)\[H|\[H(?![a-zA-Z0-9_\]/-])/g, '');
    res = res.replace(/(?:\x00|0)?\[2J/g, '');
    // Strip all remaining ESC characters
    res = res.replace(/[\x1b\x9b\x9c\x9d]/g, '');
  }

  return res;
}

/**
 * Parse lines with native ANSI escape color sequences (ls --color, grep, Cargo, Git, Docker, etc.)
 */
function parseAnsiLine(rawLine: string): React.ReactNode[] | null {
  const line = stripTerminalEscapes(rawLine, true);
  if (!line.includes('\x1b[')) return null;

  // If there are no printable visible characters at all, return null
  const visible = stripTerminalEscapes(line, false).trim();
  if (!visible) return null;

  const regex = /\x1b\[([0-9;:]*)m/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const elements: React.ReactNode[] = [];
  let currentColor: string | undefined;
  let isBold = false;
  let isDim = false;
  let isItalic = false;
  let isUnderline = false;

  while ((match = regex.exec(line)) !== null) {
    const textSegment = line.slice(lastIndex, match.index);
    if (textSegment) {
      const classes = [
        currentColor || 'text-slate-200',
        isBold ? 'font-bold' : '',
        isDim ? 'opacity-75' : '',
        isItalic ? 'italic' : '',
        isUnderline ? 'underline' : '',
      ]
        .filter(Boolean)
        .join(' ');

      elements.push(
        <span key={elements.length} className={classes}>
          {textSegment}
        </span>
      );
    }

    const codeStr = match[1];
    if (!codeStr || codeStr === '0' || codeStr === '00') {
      currentColor = undefined;
      isBold = false;
      isDim = false;
      isItalic = false;
      isUnderline = false;
    } else {
      const codes = codeStr.split(/[;:]/).map((c) => parseInt(c, 10));
      let i = 0;
      while (i < codes.length) {
        const code = codes[i];
        if (code === 0) {
          currentColor = undefined;
          isBold = false;
          isDim = false;
          isItalic = false;
          isUnderline = false;
        } else if (code === 1) {
          isBold = true;
        } else if (code === 2) {
          isDim = true;
        } else if (code === 3) {
          isItalic = true;
        } else if (code === 4) {
          isUnderline = true;
        } else if (code === 22) {
          isBold = false;
          isDim = false;
        } else if (code === 23) {
          isItalic = false;
        } else if (code === 24) {
          isUnderline = false;
        } else if (code === 39) {
          currentColor = undefined;
        } else if (code === 38 && codes[i + 1] === 5 && codes[i + 2] !== undefined) {
          currentColor = mapAnsi256Color(codes[i + 2]);
          i += 2;
        } else if (code === 38 && codes[i + 1] === 2 && codes[i + 4] !== undefined) {
          const r = codes[i + 2];
          const g = codes[i + 3];
          const b = codes[i + 4];
          if (g > r && g >= b) currentColor = 'text-emerald-400 font-semibold';
          else if (b > r && b > g) currentColor = 'text-cyan-300 font-bold';
          else if (r > g && r > b) currentColor = 'text-rose-400 font-medium';
          else if (r > 150 && g > 150 && b < 100) currentColor = 'text-amber-300 font-medium';
          else if (r > 150 && b > 150 && g < 100) currentColor = 'text-purple-300 font-medium';
          else currentColor = 'text-sky-300';
          i += 4;
        } else if (code === 48 && codes[i + 1] === 5) {
          i += 2;
        } else if (code === 48 && codes[i + 1] === 2) {
          i += 4;
        } else if (ANSI_COLOR_MAP[code]) {
          currentColor = ANSI_COLOR_MAP[code];
        }
        i++;
      }
    }

    lastIndex = regex.lastIndex;
  }

  const remaining = line.slice(lastIndex);
  if (remaining) {
    const classes = [
      currentColor || 'text-slate-200',
      isBold ? 'font-bold' : '',
      isDim ? 'opacity-75' : '',
      isItalic ? 'italic' : '',
      isUnderline ? 'underline' : '',
    ]
      .filter(Boolean)
      .join(' ');

    elements.push(
      <span key={elements.length} className={classes}>
        {remaining}
      </span>
    );
  }

  return elements.length > 0 ? elements : null;
}

/**
 * Tokenize and colorize specific ops keywords/network states/IPs while 100% preserving spacing and column alignment
 */
function colorizeTokensInline(line: string): React.ReactNode {
  const tokenRegex =
    /(\b(?:LISTEN|LISTENING|ESTABLISHED|ESTAB|CONNECTED|RUNNING|ACTIVE|OK|SUCCESS|ONLINE)\b|\b(?:TIME_WAIT|CLOSE_WAIT|SYN_SENT|SYN_RECV|FIN_WAIT1|FIN_WAIT2|UNCONN|WARNING|WARN)\b|\b(?:FAILED|ERROR|DEAD|INACTIVE|REFUSED|UNREACHABLE|DISCONNECTED|CLOSED)\b|\b(?:tcp6?|udp6?|icmp6?|unix|raw)\b|\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+|\/\d+)?\b|\b\d+(?:\.\d+)?%\b)/gi;

  const parts = line.split(tokenRegex);
  if (parts.length <= 1) {
    return line || ' ';
  }

  return parts.map((part, idx) => {
    if (!part) return null;
    const upper = part.toUpperCase();
    if (
      upper === 'LISTEN' ||
      upper === 'LISTENING' ||
      upper === 'ESTABLISHED' ||
      upper === 'ESTAB' ||
      upper === 'CONNECTED' ||
      upper === 'RUNNING' ||
      upper === 'ACTIVE' ||
      upper === 'OK' ||
      upper === 'SUCCESS' ||
      upper === 'ONLINE'
    ) {
      return (
        <span key={idx} className="text-emerald-400 font-semibold">
          {part}
        </span>
      );
    }
    if (
      upper === 'TIME_WAIT' ||
      upper === 'CLOSE_WAIT' ||
      upper === 'SYN_SENT' ||
      upper === 'SYN_RECV' ||
      upper === 'FIN_WAIT1' ||
      upper === 'FIN_WAIT2' ||
      upper === 'UNCONN' ||
      upper === 'WARNING' ||
      upper === 'WARN'
    ) {
      return (
        <span key={idx} className="text-amber-400 font-medium">
          {part}
        </span>
      );
    }
    if (
      upper === 'FAILED' ||
      upper === 'ERROR' ||
      upper === 'DEAD' ||
      upper === 'INACTIVE' ||
      upper === 'REFUSED' ||
      upper === 'UNREACHABLE' ||
      upper === 'DISCONNECTED' ||
      upper === 'CLOSED'
    ) {
      return (
        <span key={idx} className="text-rose-400 font-semibold">
          {part}
        </span>
      );
    }
    if (/^(tcp6?|udp6?|icmp6?|unix|raw)$/i.test(part)) {
      return (
        <span key={idx} className="text-purple-300 font-medium">
          {part}
        </span>
      );
    }
    if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+|\/\d+)?$/.test(part)) {
      return (
        <span key={idx} className="text-sky-300 font-medium">
          {part}
        </span>
      );
    }
    if (/^\d+(?:\.\d+)?%$/.test(part)) {
      const val = parseFloat(part);
      const pctColor =
        val >= 85 ? 'text-rose-400 font-bold' : val >= 70 ? 'text-amber-400 font-semibold' : 'text-emerald-400 font-medium';
      return (
        <span key={idx} className={pctColor}>
          {part}
        </span>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

/**
 * Format single line general terminal output (100% preserves original spaces and alignment)
 */
function colorizeLine(line: string, index: number): React.ReactNode {
  try {
    return colorizeLineInner(line, index);
  } catch (_e) {
    const clean = stripTerminalEscapes(line, false);
    if (!clean.trim() && line.trim()) return null;
    return (
      <div key={index} className="text-slate-200 leading-snug font-mono whitespace-pre-wrap break-all select-text">
        {clean}
      </div>
    );
  }
}

function colorizeLineInner(rawLine: string, index: number): React.ReactNode {
  // If line has no visible printable text, or is solely a stray reset token [m / [0m
  const cleanLine = stripTerminalEscapes(rawLine, false).trim();
  if (!cleanLine || cleanLine === '[m' || cleanLine === '[0m') {
    if (rawLine.trim() !== '') {
      // It was an ANSI escape code or stray reset token on its own line, suppress it completely
      return null;
    }
  }

  // 0. Network switch pagination pause indicator (check FIRST so ANSI styling sequences don't bypass pager detection)
  if (isPagerMarker(cleanLine)) {
    return (
      <div key={index} className="leading-snug font-mono select-none my-1">
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-bold bg-cyan-950/90 text-cyan-300 border border-cyan-500/50 shadow-[0_0_8px_rgba(6,182,212,0.35)] tracking-wider">
          <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-pulse" />
          <span>---- More ----</span>
        </span>
      </div>
    );
  }

  // 0.1 Native ANSI escape sequence parsing (supports ls --color, grep, Cargo, Vite, Docker, Git, etc.)
  const ansiElements = parseAnsiLine(rawLine);
  if (ansiElements) {
    return (
      <div key={index} className="leading-snug whitespace-pre-wrap break-all font-mono select-text">
        {ansiElements}
      </div>
    );
  }

  // Ensure line is completely cleaned of any non-printable or escape characters
  const line = stripTerminalEscapes(rawLine, false);
  if (!line.trim() && rawLine.trim()) {
    return null;
  }

  // 1. Linux ls -l / ll header line: "total 128"
  const totalMatch = line.match(/^(\s*(?:total|总用量)\s+)(\d+[KMGTPB]?\s*)$/i);
  if (totalMatch) {
    return (
      <div key={index} className="leading-snug whitespace-pre-wrap break-all font-mono select-text">
        <span className="text-slate-400">{totalMatch[1]}</span>
        <span className="text-amber-300 font-semibold">{totalMatch[2]}</span>
      </div>
    );
  }

  // 2. Linux ls -la / ll row match with permissions, links, and file size
  const linuxLsMatch = line.match(
    /^([ \t]*([dlcbsp-])[rwxstST-]{9}[.+@]?)([ \t]+\d+[ \t]+\S+[ \t]+\S+[ \t]+)([0-9.,]+[KMGTPB]?[ \t]+)(\S+[ \t]+\S+[ \t]+\S+[ \t]+)(.+)$/
  );
  if (linuxLsMatch) {
    const [, permPart, fileType, ownerPart, sizePart, datePart, namePart] = linuxLsMatch;
    const isDir = fileType === 'd';
    const isLink = fileType === 'l';
    const isExec = !isDir && !isLink && permPart.includes('x');

    const permColor = isDir
      ? 'text-cyan-400 font-medium'
      : isLink
      ? 'text-purple-400 font-medium'
      : isExec
      ? 'text-emerald-400'
      : 'text-slate-400';

    return (
      <div key={index} className="leading-snug whitespace-pre-wrap break-all font-mono select-text">
        <span className={permColor}>{permPart}</span>
        <span className="text-slate-400">{ownerPart}</span>
        <span className="text-amber-300">{sizePart}</span>
        <span className="text-slate-400">{datePart}</span>
        {isDir ? (
          <span className="text-cyan-300 font-bold">{namePart}</span>
        ) : isLink && namePart.includes(' -> ') ? (
          <>
            <span className="text-purple-300 font-semibold">{namePart.split(' -> ')[0]}</span>
            <span className="text-slate-500">{' -> '}</span>
            <span className="text-cyan-300 font-medium">{namePart.split(' -> ').slice(1).join(' -> ')}</span>
          </>
        ) : isExec ? (
          <span className="text-emerald-400 font-semibold">{namePart}</span>
        ) : (
          <span className={getFileNameColor(namePart)}>{namePart}</span>
        )}
      </div>
    );
  }

  // 3. Windows PowerShell directory header line
  const dirHeaderMatch = line.match(/^(\s*)(Directory|目录):\s*(.+)$/i);
  if (dirHeaderMatch) {
    return (
      <div key={index} className="leading-snug whitespace-pre-wrap break-all font-mono select-text">
        <span className="text-slate-500 font-semibold">{dirHeaderMatch[1] + dirHeaderMatch[2]}: </span>
        <span className="text-cyan-400 font-bold">{dirHeaderMatch[3]}</span>
      </div>
    );
  }

  // 3.5. Linux top system summary header
  if (/^top\s*-\s*\d{2}:\d{2}:\d{2}/i.test(line)) {
    return (
      <div key={index} className="text-cyan-300 font-semibold leading-snug whitespace-pre-wrap break-all font-mono select-text">
        {line}
      </div>
    );
  }
  if (/^Last login:\s+/i.test(line)) {
    return (
      <div key={index} className="text-slate-400 font-mono leading-snug whitespace-pre-wrap break-all select-text">
        {line}
      </div>
    );
  }
  if (/^Last failed login:\s+/i.test(line)) {
    return (
      <div key={index} className="text-rose-400 font-mono leading-snug whitespace-pre-wrap break-all select-text">
        {line}
      </div>
    );
  }
  if (/^(?:Tasks|任务|%Cpu\(s\)|[KMGTPEi]?[iB]?\s*Mem\s*[:：]|[KMGTPEi]?[iB]?\s*Swap\s*[:：])/i.test(line)) {
    return (
      <div key={index} className="text-slate-300 leading-snug whitespace-pre-wrap break-all font-mono select-text">
        {colorizeTokensInline(line)}
      </div>
    );
  }

  // 4. System monitoring table headers (df -h, free -h, ps aux, netstat)
  if (
    /^\s*Mode\s+LastWriteTime\s+Length\s+Name\s*$/i.test(line) ||
    /^\s*(?:Filesystem|文件系统)\s+(?:Size|容量|1K-blocks|1M-blocks)/i.test(line) ||
    /^\s*USER\s+PID\s+%CPU\s+%MEM/i.test(line) ||
    /^\s*PID\s+USER\s+PR\s+NI\s+VIRT/i.test(line) ||
    /^\s*total\s+used\s+free\s+shared/i.test(line) ||
    /^\s*(?:Proto|Netid)\s+(?:Recv-Q|State)\s+/i.test(line)
  ) {
    return (
      <div
        key={index}
        className="text-cyan-300 font-semibold border-b border-slate-800/80 pb-0.5 leading-snug whitespace-pre-wrap break-all font-mono select-text"
      >
        {line}
      </div>
    );
  }

  // 5. Divider line: "----   -------------   ------ ----"
  if (/^[-=\s]{10,}$/.test(line)) {
    return (
      <div key={index} className="text-slate-600 select-none leading-tight py-0.5 whitespace-pre-wrap break-all font-mono">
        {line}
      </div>
    );
  }

  // 6. PowerShell directory row (Mode starts with "d")
  const pwshDirMatch = line.match(/^([ \t]*d[a-zA-Z-]{4,6})([ \t]+\d{4}[-/]\d{2}[-/]\d{2}[ \t]+\d{1,2}:\d{2}[ \t]+)(.+)$/);
  if (pwshDirMatch) {
    const [, modePart, datePart, name] = pwshDirMatch;
    return (
      <div key={index} className="leading-snug whitespace-pre-wrap break-all font-mono select-text">
        <span className="text-cyan-500 font-medium">{modePart}</span>
        <span className="text-slate-400">{datePart}</span>
        <span className="text-cyan-300 font-bold">{name}</span>
      </div>
    );
  }

  // 7. PowerShell file row (Mode starts with "-")
  const pwshFileMatch = line.match(
    /^([ \t]*-[a-zA-Z-]{4,6}[ \t]+\d{4}[-/]\d{2}[-/]\d{2}[ \t]+\d{1,2}:\d{2}[ \t]+)(\d+)([ \t]+)(.+)$/
  );
  if (pwshFileMatch) {
    const [, prefixPart, length, spacePart, fileName] = pwshFileMatch;
    const nameColor = getFileNameColor(fileName);
    return (
      <div key={index} className="leading-snug whitespace-pre-wrap break-all font-mono select-text">
        <span className="text-slate-400">{prefixPart}</span>
        <span className="text-amber-400">{length}</span>
        <span>{spacePart}</span>
        <span className={nameColor}>{fileName}</span>
      </div>
    );
  }

  // 8. Ping response line highlight
  if (
    /\b(?:icmp_seq|ttl|time)=/i.test(line) ||
    line.includes('时间=') ||
    line.includes('时间<') ||
    /^PING\s+\S+/i.test(line) ||
    /packets transmitted/i.test(line) ||
    /^rtt min\/avg\/max/i.test(line)
  ) {
    const pingParts = line.split(
      /(time=[0-9.<]+\s*ms|时间[=<][0-9.]+\s*ms|icmp_seq=\d+|ttl=\d+|TTL=\d+|\b\d{1,3}(?:\.\d{1,3}){3}\b|\b\d+(?:\.\d+)?%\s*packet loss)/gi
    );
    return (
      <div key={index} className="leading-snug whitespace-pre-wrap break-all font-mono select-text">
        {pingParts.map((p, pIdx) => {
          if (!p) return null;
          if (/^(time=[0-9.<]+\s*ms|时间[=<][0-9.]+\s*ms)$/i.test(p)) {
            return (
              <span key={pIdx} className="text-emerald-400 font-bold">
                {p}
              </span>
            );
          }
          if (/^icmp_seq=\d+$/i.test(p)) {
            return (
              <span key={pIdx} className="text-cyan-300 font-medium">
                {p}
              </span>
            );
          }
          if (/^ttl=\d+$/i.test(p)) {
            return (
              <span key={pIdx} className="text-purple-300 font-medium">
                {p}
              </span>
            );
          }
          if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(p)) {
            return (
              <span key={pIdx} className="text-amber-300 font-semibold">
                {p}
              </span>
            );
          }
          if (/packet loss/i.test(p)) {
            const isZeroLoss = p.startsWith('0%');
            return (
              <span key={pIdx} className={isZeroLoss ? 'text-emerald-400 font-bold' : 'text-rose-400 font-bold'}>
                {p}
              </span>
            );
          }
          return (
            <span key={pIdx} className="text-slate-200">
              {p}
            </span>
          );
        })}
      </div>
    );
  }

  // 9. Memory usage statistics line (Mem: / Swap:)
  const freeMatch = line.match(/^(\s*(?:Mem|Swap|内存|交换)[:：])(\s+.+)$/i);
  if (freeMatch) {
    const [, label, rest] = freeMatch;
    const valParts = rest.split(/(\b\d+(?:\.\d+)?[BKMGTPEi]+\b)/g);
    return (
      <div key={index} className="leading-snug whitespace-pre-wrap break-all font-mono select-text">
        <span className="text-cyan-400 font-bold">{label}</span>
        {valParts.map((vp, i) =>
          /^\d+(?:\.\d+)?[BKMGTPEi]+$/.test(vp) ? (
            <span key={i} className="text-emerald-300 font-medium">
              {vp}
            </span>
          ) : (
            <span key={i} className="text-slate-300">
              {vp}
            </span>
          )
        )}
      </div>
    );
  }

  // 10. Git status / branch / log semantic coloring
  if (line.startsWith('On branch ') || line.startsWith('位于分支 ')) {
    const branchName = line.replace(/^(On branch|位于分支)\s*/, '');
    return (
      <div key={index} className="leading-snug whitespace-pre-wrap break-all font-mono select-text">
        <span className="text-slate-400">On branch </span>
        <span className="text-cyan-400 font-bold">{branchName}</span>
      </div>
    );
  }
  if (line.includes('modified:') || line.includes('修改：')) {
    return (
      <div key={index} className="text-rose-400 font-mono leading-snug whitespace-pre-wrap break-all select-text">
        {line}
      </div>
    );
  }
  if (line.includes('new file:') || line.includes('新文件：') || line.includes('Changes to be committed:')) {
    return (
      <div key={index} className="text-emerald-400 font-mono leading-snug whitespace-pre-wrap break-all select-text">
        {line}
      </div>
    );
  }
  if (line.startsWith('commit ') && /^[0-9a-f]{7,40}$/i.test(line.split(' ')[1] || '')) {
    return (
      <div key={index} className="leading-snug whitespace-pre-wrap break-all font-mono select-text">
        <span className="text-amber-400 font-bold">{line}</span>
      </div>
    );
  }

  // 11. Error and exception message highlight
  if (
    line.includes('Error:') ||
    line.includes('Exception:') ||
    line.includes('CategoryInfo') ||
    line.includes('FullyQualifiedErrorId') ||
    line.includes('command not found') ||
    line.includes('No such file or directory') ||
    line.includes('无法将') ||
    line.includes('找不到路径') ||
    line.includes('拒绝访问') ||
    line.includes('Permission denied') ||
    line.includes('Unrecognized command') ||
    line.includes('Ambiguous command') ||
    line.includes('Incomplete command') ||
    line.includes('Invalid input')
  ) {
    return (
      <div key={index} className="text-rose-400 leading-snug font-mono whitespace-pre-wrap break-all select-text">
        {line}
      </div>
    );
  }

  // 12. Empty or pure whitespace lines should preserve standard terminal line height without inflating
  if (!line || !line.trim()) {
    return <div key={index} className="h-3.5 font-mono select-text" />;
  }

  // 13. Inline token coloring (IPs, ports, status flags)
  return (
    <div key={index} className="text-slate-200 leading-snug font-mono whitespace-pre-wrap break-all select-text">
      {colorizeTokensInline(line)}
    </div>
  );
}

/**
 * Terminal semantic syntax colorizer
 * Renders formatted terminal output while preserving spacing and alignment
 */
/**
 * Eliminates VT100 backspaces (\b / \x08 / \x7f) and associated erased spaces
 */
export function applyBackspaces(text: string): string {
  if (!text) return '';
  if (!text.includes('\b') && !text.includes('\x08') && !text.includes('\x7f') && !text.includes('\r')) {
    return text;
  }
  const lines: string[] = [];
  let currentLine: string[] = [];
  let col = 0;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\b' || c === '\x08' || c === '\x7f') {
      col = Math.max(0, col - 1);
    } else if (c === '\r') {
      if (i + 1 < text.length && text[i + 1] === '\n') {
        // CRLF: standard line break
        lines.push(currentLine.join(''));
        currentLine = [];
        col = 0;
        i++; // skip \n
      } else {
        // Bare \r: Carriage return to column 0 without creating an extra newline
        col = 0;
      }
    } else if (c === '\n') {
      lines.push(currentLine.join(''));
      currentLine = [];
      col = 0;
    } else {
      while (currentLine.length < col) {
        currentLine.push(' ');
      }
      if (col < currentLine.length) {
        currentLine[col] = c;
      } else {
        currentLine.push(c);
      }
      col++;
    }
  }
  if (currentLine.length > 0) {
    lines.push(currentLine.join(''));
  }
  return lines.join('\n');
}

/**
 * Detects whether a line or fragment is a network switch pager marker
 * (e.g. ---- More ----, --More--, or wrapped/fragmented ---- More / ----)
 */
export function isPagerMarker(text: string): boolean {
  if (!text) return false;
  const t = stripTerminalEscapes(text, false).trim();
  return (
    t === '---- More ----' ||
    t === '--More--' ||
    t === '---- More' ||
    t === '----' ||
    t.includes('---- More') ||
    (t.startsWith('---- More') && t.endsWith('----')) ||
    t.includes('---- More ----') ||
    t.includes('--More--')
  );
}

/**
 * Cleans embedded device pager markers (---- More ---- / --More--)
 * and strips terminal erasure spaces left by switch paging prompts while preserving indentation.
 */
export function cleanPagerLine(line: string): string {
  if (!line) return '';
  const stripped = stripTerminalEscapes(line, false).trim();
  // Do not alter error caret indicator lines: every leading space is column-significant for alignment!
  if (stripped === '^') {
    return line;
  }
  if (isPagerMarker(stripped)) {
    return '---- More ----';
  }
  let res = line;

  // 1. Clean Comware / Huawei style embedded "---- More ----"
  const moreIdx = res.indexOf('---- More');
  if (moreIdx !== -1) {
    const endIdx = res.indexOf('----', moreIdx + 9);
    if (endIdx !== -1) {
      const markerEnd = endIdx + 4;
      const after = res.slice(markerEnd);
      if (after.trim().length > 0) {
        const before = res.slice(0, moreIdx);
        let leadSpaces = 0;
        while (leadSpaces < after.length && after[leadSpaces] === ' ') {
          leadSpaces++;
        }
        const strip = leadSpaces >= 15 ? 15 : leadSpaces;
        res = before + after.slice(strip);
      }
    }
  }

  // 2. Clean Cisco style embedded "--More--"
  const ciscoIdx = res.indexOf('--More--');
  if (ciscoIdx !== -1) {
    const after = res.slice(ciscoIdx + 8);
    if (after.trim().length > 0) {
      const before = res.slice(0, ciscoIdx);
      let leadSpaces = 0;
      while (leadSpaces < after.length && after[leadSpaces] === ' ') {
        leadSpaces++;
      }
      const strip = leadSpaces >= 8 ? 8 : leadSpaces;
      res = before + after.slice(strip);
    }
  }

  return res;
}

export function renderTerminalColorizedOutput(
  output: string,
  _isSwitch?: boolean,
  promptPrefix?: string,
  _command?: string
): React.ReactNode {
  if (!output) return null;
  try {
    const cleanBackspaces = applyBackspaces(output);
    const normalized = cleanBackspaces
      .replace(/\r\r\n/g, '\n')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .trimEnd();

    const rawLines = normalized
      .split('\n')
      .map(cleanPagerLine);
    // Strip leading phantom empty lines
    while (rawLines.length > 0 && rawLines[0].trim() === '') {
      rawLines.shift();
    }
    // Strip trailing empty lines
    while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() === '') {
      rawLines.pop();
    }
    // Preserve authentic line spacing from command output
    const lines = rawLines;

    if (lines.length === 0) return null;

    // In network switch paging output, ensure only the last active pager pause marker is kept;
    // previous pagination pauses that have been scrolled past must not remain in the output.
    const filteredLines: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const t = stripTerminalEscapes(l, false).trim();
      const isPager = isPagerMarker(t);
      if (isPager) {
        // Check if there are any non-empty content lines after this pager marker
        let hasContentAfter = false;
        for (let j = i + 1; j < lines.length; j++) {
          const nextTrimmed = stripTerminalEscapes(lines[j], false).trim();
          if (nextTrimmed !== '' && !isPagerMarker(nextTrimmed)) {
            hasContentAfter = true;
            break;
          }
        }
        if (hasContentAfter) {
          // Scrolled past: do not render this earlier pager marker
          continue;
        }
        // Deduplicate consecutive pager marker lines (e.g. "---- More" followed by "----")
        if (filteredLines.length > 0 && isPagerMarker(filteredLines[filteredLines.length - 1])) {
          continue;
        }
      }
      filteredLines.push(l);
    }

    if (filteredLines.length === 0) return null;

    // Check if the current context has a bracketed switch prompt (<Sysname> or [Sysname], e.g. H3C / Huawei).
    // On physical H3C / Huawei switch consoles, commands are typed immediately after '>' or ']' without a space (<Sysname>cmd).
    // In our UI, a space is inserted after the prompt for clean readability (<Sysname> cmd).
    // Therefore, any switch error caret (^) pointing to the command offset must be shifted right by 1 space to align perfectly.
    // Unbracketed switch prompts (like Ruijie 'JXXF_Jifang_sw9>' or Cisco 'Switch#') already include a space natively on the device.
    const cleanPrefix = (promptPrefix || '').trim();
    const isBracketed = Boolean(
      (cleanPrefix.startsWith('<') && cleanPrefix.endsWith('>')) ||
      (cleanPrefix.startsWith('[') && cleanPrefix.endsWith(']')) ||
      normalized.includes("found at '^' position.")
    );

    const linesToRender = filteredLines.map((line) => {
      const stripped = stripTerminalEscapes(line, false);
      if (stripped.trim() === '^' && isBracketed) {
        return ' ' + line;
      }
      return line;
    });

    return (
      <div className="font-mono text-xs select-text leading-snug whitespace-pre-wrap break-all">
        {linesToRender.map((line, idx) => colorizeLine(line, idx))}
      </div>
    );
  } catch (_err) {
    return (
      <div className="font-mono text-xs select-text leading-snug whitespace-pre-wrap break-all">
        {output}
      </div>
    );
  }
}

/**
 * Formats prompt and command into ANSI color string
 */
export function colorizePromptToAnsi(promptPrefix: string, commandText: string): string {
  const cleanPrefix = (promptPrefix || '').trim();
  const coloredPrompt = `\x1b[1;38;2;52;211;153m${cleanPrefix}\x1b[0m`;
  const coloredCmd = commandText ? ` \x1b[1;37m${commandText}\x1b[0m` : '';
  return `${coloredPrompt}${coloredCmd}`;
}

/**
 * Formats connection banner into ANSI color string
 */
export function colorizeBannerToAnsi(bannerInfo: {
  protocol?: string;
  isReconnect?: boolean;
  target?: string;
  hostname?: string;
  osInfo?: string;
}): string {
  const statusTag = bannerInfo.isReconnect ? 'RESTORED' : 'ESTABLISHED';
  const header = `\x1b[1;38;2;52;211;153m[● ${bannerInfo.protocol || 'SSH'} SESSION ${statusTag}]\x1b[0m`;
  const target = bannerInfo.target ? ` \x1b[38;2;103;232;249mTarget: ${bannerInfo.target}\x1b[0m` : '';
  const host = bannerInfo.hostname ? ` \x1b[90m│\x1b[0m \x1b[38;2;226;232;240mHost: ${bannerInfo.hostname}\x1b[0m` : '';
  const system = bannerInfo.osInfo ? ` \x1b[90m│\x1b[0m \x1b[38;2;203;213;225mSystem: ${bannerInfo.osInfo}\x1b[0m` : '';
  return `${header}${target}${host}${system}`;
}

/**
 * Single line ANSI conversion
 */
export function colorizeLineToAnsi(line: string): string {
  if (!line || !line.trim()) return line;
  if (line.includes('\x1b[') || line.includes('\x9b') || /(?<!\x1b)\[[0-9;:]*m/.test(line)) return line;

  const prefixMatch = line.match(/^((?:\r|\x1b\[[0-9;?]*[a-zA-Z])+)(.*)$/);
  const prefix = prefixMatch ? prefixMatch[1] : '';
  const text = prefixMatch ? prefixMatch[2] : line;

  if (!text || !text.trim()) return line;

  // 0. Shell prompt recognition and highlight
  const promptMatch = text.match(
    /^(\[?[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+(?:\s+[^\]#$]+|:[^#$]+)?\]?[#$]|\w+@[a-zA-Z0-9_.-]+:[^#$]+[#$])(\s*)(.*)$/
  );
  if (promptMatch) {
    const [, prompt, space, cmd] = promptMatch;
    const coloredPrompt = `\x1b[1;38;2;52;211;153m${prompt}\x1b[0m`;
    const coloredCmd = cmd ? ` \x1b[1;37m${cmd}\x1b[0m` : '';
    return `${prefix}${coloredPrompt}${space}${coloredCmd}`;
  }

  // 0.1 Authentication prompt highlight
  if (/^(?:[a-zA-Z0-9_.-]+@.+['’]s\s+password|Password|Enter passphrase):\s*$/i.test(text.trim())) {
    return `${prefix}\x1b[1;33m${text}\x1b[0m`;
  }

  // 0.2 SSH login banner styling
  if (/^Last login:\s+/i.test(text)) {
    return `${prefix}\x1b[90m${text}\x1b[0m`;
  }

  // 1. Linux ls -l / ll total line
  const totalMatch = text.match(/^(\s*(?:total|总用量)\s+)(\d+[KMGTPB]?\s*)$/i);
  if (totalMatch) {
    return `${prefix}\x1b[90m${totalMatch[1]}\x1b[0m\x1b[1;33m${totalMatch[2]}\x1b[0m`;
  }

  // 2. Linux ls -la row
  const linuxLsMatch = text.match(
    /^([ \t]*([dlcbsp-])[rwxstST-]{9}[.+@]?)([ \t]+\d+[ \t]+\S+[ \t]+\S+[ \t]+)([0-9.,]+[KMGTPB]?[ \t]+)(\S+[ \t]+\S+[ \t]+\S+[ \t]+)(.+)$/
  );
  if (linuxLsMatch) {
    const [, permPart, fileType, ownerPart, sizePart, datePart, namePart] = linuxLsMatch;
    const isDir = fileType === 'd';
    const isLink = fileType === 'l';
    const isExec = !isDir && !isLink && permPart.includes('x');
    const permColor = isDir ? '\x1b[36m' : isLink ? '\x1b[35m' : isExec ? '\x1b[32m' : '\x1b[90m';
    const nameColor = isDir ? '\x1b[1;36m' : isLink ? '\x1b[1;35m' : isExec ? '\x1b[1;32m' : '\x1b[37m';
    return `${prefix}${permColor}${permPart}\x1b[0m\x1b[90m${ownerPart}\x1b[0m\x1b[33m${sizePart}\x1b[0m\x1b[90m${datePart}\x1b[0m${nameColor}${namePart}\x1b[0m`;
  }

  // 3. System headers (df -h, ps aux, top, free -h, netstat)
  if (
    /^\s*(?:Filesystem|文件系统)\s+(?:Size|容量|1K-blocks|1M-blocks)/i.test(text) ||
    /^\s*USER\s+PID\s+%CPU\s+%MEM/i.test(text) ||
    /^\s*PID\s+USER\s+PR\s+NI\s+VIRT/i.test(text) ||
    /^\s*total\s+used\s+free\s+shared/i.test(text) ||
    /^\s*(?:Proto|Netid)\s+(?:Recv-Q|State)\s+/i.test(text) ||
    /^\s*Mode\s+LastWriteTime\s+Length\s+Name\s*$/i.test(text)
  ) {
    return `${prefix}\x1b[1;36m${text}\x1b[0m`;
  }

  // 4. Separator line
  if (/^[-=\s]{10,}$/.test(text)) {
    return `${prefix}\x1b[90m${text}\x1b[0m`;
  }

  // 5. Key-value pairs (os-release, configs)
  const kvMatch = text.match(/^([a-zA-Z_][a-zA-Z0-9_]*=)(.+)$/);
  if (kvMatch) {
    return `${prefix}\x1b[36m${kvMatch[1]}\x1b[33m${kvMatch[2]}\x1b[0m`;
  }

  // 6. Free -h memory summary
  const freeMatch = text.match(/^(\s*(?:Mem|Swap|内存|交换)[:：])(\s+.+)$/i);
  if (freeMatch) {
    const [, label, rest] = freeMatch;
    const coloredRest = rest.replace(/(\b\d+(?:\.\d+)?[BKMGTPEi]+\b)/g, '\x1b[32m$1\x1b[0m');
    return `${prefix}\x1b[1;36m${label}\x1b[0m${coloredRest}`;
  }

  // 7. Git status
  if (text.startsWith('On branch ') || text.startsWith('位于分支 ')) {
    return `${prefix}\x1b[90m${text.slice(0, 10)}\x1b[0m\x1b[1;36m${text.slice(10)}\x1b[0m`;
  }
  if (text.includes('modified:') || text.includes('修改：')) {
    return `${prefix}\x1b[31m${text}\x1b[0m`;
  }
  if (text.includes('new file:') || text.includes('新文件：') || text.includes('Changes to be committed:')) {
    return `${prefix}\x1b[32m${text}\x1b[0m`;
  }
  if (text.startsWith('commit ') && /^[0-9a-f]{7,40}$/i.test(text.split(' ')[1] || '')) {
    return `${prefix}\x1b[1;33m${text}\x1b[0m`;
  }

  // 8. Errors & Exceptions
  if (
    text.includes('Error:') ||
    text.includes('Exception:') ||
    text.includes('command not found') ||
    text.includes('No such file or directory') ||
    text.includes('Permission denied') ||
    text.includes('拒绝访问')
  ) {
    return `${prefix}\x1b[1;31m${text}\x1b[0m`;
  }

  // 9. General token colorizer: IPs, sizes, percentages, keywords
  const coloredText = text.replace(
    /(\b(?:LISTEN|LISTENING|ESTABLISHED|ESTAB|CONNECTED|RUNNING|ACTIVE|OK|SUCCESS|ONLINE|UP|LOWER_UP)\b|\b(?:TIME_WAIT|CLOSE_WAIT|SYN_SENT|SYN_RECV|WARNING|WARN)\b|\b(?:FAILED|ERROR|DEAD|INACTIVE|REFUSED|UNREACHABLE)\b|\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+|\/\d+)?\b|\d+(?:\.\d+)?%|\b\d+(?:\.\d+)?[BKMGTPEi]+\b)/gi,
    (m) => {
      const u = m.toUpperCase();
      if (/LISTEN|ESTABLISHED|ESTAB|CONNECTED|RUNNING|ACTIVE|OK|SUCCESS|ONLINE|UP|LOWER_UP/.test(u)) return `\x1b[1;32m${m}\x1b[0m`;
      if (/WAIT|WARN/.test(u)) return `\x1b[33m${m}\x1b[0m`;
      if (/FAIL|ERROR|DEAD|INACTIVE|REFUSED|UNREACHABLE/.test(u)) return `\x1b[1;31m${m}\x1b[0m`;
      if (/%$/.test(m)) return `\x1b[33m${m}\x1b[0m`;
      if (/\d[BKMGTPEi]+$/i.test(m)) return `\x1b[32m${m}\x1b[0m`;
      if (/\d+\.\d+\.\d+\.\d+/.test(m)) return `\x1b[36m${m}\x1b[0m`;
      return m;
    }
  );
  return `${prefix}${coloredText}`;
}

/**
 * Converts multiline text stream into ANSI formatted text
 */
/**
 * Real-time terminal stream colorizer
 * Applies semantic coloring only when output lacks native ANSI formatting
 */
export function colorizeStreamPayload(payload: string, isAlternate: boolean = false): string {
  if (!payload || isAlternate) return payload;
  if (
    payload.includes('\x1b[?1049') ||
    payload.includes('\x1b[2J') ||
    payload.includes('\x1b[H') ||
    payload.includes('\x1b[r')
  ) {
    return payload;
  }

  const parts = payload.split(/(\r?\n)/);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === '\r\n' || part === '\n') {
      out.push(part);
    } else {
      out.push(colorizeLineToAnsi(part));
    }
  }
  return out.join('');
}

export function colorizeOutputToAnsi(output: string, _isSwitch?: boolean, promptPrefix?: string): string {
  if (!output) return '';
  const cleanPrefix = (promptPrefix || '').trim();
  const isBracketed = Boolean(
    (cleanPrefix.startsWith('<') && cleanPrefix.endsWith('>')) ||
    (cleanPrefix.startsWith('[') && cleanPrefix.endsWith(']')) ||
    output.includes("found at '^' position.")
  );
  const lines = output.split(/\r?\n/);
  return lines
    .map((l) => {
      const stripped = stripTerminalEscapes(l, false);
      if (stripped.trim() === '^' && isBracketed) {
        return colorizeLineToAnsi(' ' + l);
      }
      return colorizeLineToAnsi(l);
    })
    .join('\r\n');
}

