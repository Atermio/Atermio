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
  if (idx >= 232 && idx <= 246) return 'text-slate-400';
  return 'text-sky-300';
}

/**
 * Parse lines with native ANSI escape color sequences (ls --color, grep, Cargo, Git, Docker, etc.)
 */
function parseAnsiLine(rawLine: string): React.ReactNode[] | null {
  if (!rawLine.includes('\x1b[')) return null;

  // Strip non-color control sequences (e.g. \x1b[K clear line, \x1b[?25h cursor control)
  const line = rawLine.replace(/\x1b\[[0-9;?]*[A-LN-Za-ln-z]/g, '');
  if (!line.includes('\x1b[')) return null;

  const regex = /\x1b\[([0-9;]*)m/g;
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
      const codes = codeStr.split(';').map((c) => parseInt(c, 10));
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
        } else if (code === 38 && codes[i + 1] === 5 && codes[i + 2] !== undefined) {
          currentColor = mapAnsi256Color(codes[i + 2]);
          i += 2;
        } else if (code === 38 && codes[i + 1] === 2) {
          i += 4;
        } else if (code === 48 && codes[i + 1] === 5) {
          i += 2;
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
    return (
      <div key={index} className="text-slate-200 leading-relaxed font-mono whitespace-pre-wrap break-all select-text">
        {line}
      </div>
    );
  }
}

function colorizeLineInner(line: string, index: number): React.ReactNode {
  // 0. Native ANSI escape sequence parsing (supports ls --color, grep, Cargo, Vite, Docker, Git, etc.)
  const ansiElements = parseAnsiLine(line);
  if (ansiElements) {
    return (
      <div key={index} className="leading-relaxed whitespace-pre-wrap break-all font-mono select-text">
        {ansiElements}
      </div>
    );
  }

  // 0.5 Network switch pagination pause indicator (---- More ---- / --More--)
  const trimmedPager = line.trim();
  if (
    trimmedPager === '---- More ----' ||
    trimmedPager === '--More--' ||
    (trimmedPager.startsWith('---- More') && trimmedPager.endsWith('----'))
  ) {
    return (
      <div key={index} className="leading-relaxed font-mono select-none my-1">
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-bold bg-cyan-950/90 text-cyan-300 border border-cyan-500/50 shadow-[0_0_8px_rgba(6,182,212,0.35)] tracking-wider">
          <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-pulse" />
          <span>{trimmedPager}</span>
        </span>
      </div>
    );
  }

  // 1. Linux ls -l / ll header line: "total 128"
  const totalMatch = line.match(/^(\s*(?:total|总用量)\s+)(\d+[KMGTPB]?\s*)$/i);
  if (totalMatch) {
    return (
      <div key={index} className="leading-relaxed whitespace-pre-wrap break-all font-mono select-text">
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
      <div key={index} className="leading-relaxed whitespace-pre-wrap break-all font-mono select-text">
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
      <div key={index} className="leading-relaxed whitespace-pre-wrap break-all font-mono select-text">
        <span className="text-slate-500 font-semibold">{dirHeaderMatch[1] + dirHeaderMatch[2]}: </span>
        <span className="text-cyan-400 font-bold">{dirHeaderMatch[3]}</span>
      </div>
    );
  }

  // 3.5. Linux top system summary header
  if (/^top\s*-\s*\d{2}:\d{2}:\d{2}/i.test(line)) {
    return (
      <div key={index} className="text-cyan-300 font-semibold leading-relaxed whitespace-pre-wrap break-all font-mono select-text">
        {line}
      </div>
    );
  }
  if (/^Last login:\s+/i.test(line)) {
    return (
      <div key={index} className="text-slate-400 font-mono leading-relaxed whitespace-pre-wrap break-all select-text">
        {line}
      </div>
    );
  }
  if (/^Last failed login:\s+/i.test(line)) {
    return (
      <div key={index} className="text-rose-400 font-mono leading-relaxed whitespace-pre-wrap break-all select-text">
        {line}
      </div>
    );
  }
  if (/^(?:Tasks|任务|%Cpu\(s\)|[KMGTPEi]?[iB]?\s*Mem\s*[:：]|[KMGTPEi]?[iB]?\s*Swap\s*[:：])/i.test(line)) {
    return (
      <div key={index} className="text-slate-300 leading-relaxed whitespace-pre-wrap break-all font-mono select-text">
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
        className="text-cyan-300 font-semibold border-b border-slate-800/80 pb-0.5 leading-relaxed whitespace-pre-wrap break-all font-mono select-text"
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
      <div key={index} className="leading-relaxed whitespace-pre-wrap break-all font-mono select-text">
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
      <div key={index} className="leading-relaxed whitespace-pre-wrap break-all font-mono select-text">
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
      <div key={index} className="leading-relaxed whitespace-pre-wrap break-all font-mono select-text">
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
      <div key={index} className="leading-relaxed whitespace-pre-wrap break-all font-mono select-text">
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
      <div key={index} className="leading-relaxed whitespace-pre-wrap break-all font-mono select-text">
        <span className="text-slate-400">On branch </span>
        <span className="text-cyan-400 font-bold">{branchName}</span>
      </div>
    );
  }
  if (line.includes('modified:') || line.includes('修改：')) {
    return (
      <div key={index} className="text-rose-400 font-mono leading-relaxed whitespace-pre-wrap break-all select-text">
        {line}
      </div>
    );
  }
  if (line.includes('new file:') || line.includes('新文件：') || line.includes('Changes to be committed:')) {
    return (
      <div key={index} className="text-emerald-400 font-mono leading-relaxed whitespace-pre-wrap break-all select-text">
        {line}
      </div>
    );
  }
  if (line.startsWith('commit ') && /^[0-9a-f]{7,40}$/i.test(line.split(' ')[1] || '')) {
    return (
      <div key={index} className="leading-relaxed whitespace-pre-wrap break-all font-mono select-text">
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
    line.includes('Permission denied')
  ) {
    return (
      <div key={index} className="text-rose-400 leading-relaxed font-mono whitespace-pre-wrap break-all select-text">
        {line}
      </div>
    );
  }

  // 12. Empty or pure whitespace lines should preserve standard terminal line height without inflating
  if (!line || !line.trim()) {
    return <div key={index} className="h-4 font-mono select-text" />;
  }

  // 13. Inline token coloring (IPs, ports, status flags)
  return (
    <div key={index} className="text-slate-200 leading-relaxed font-mono whitespace-pre-wrap break-all select-text">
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
  if (!text.includes('\b') && !text.includes('\x08') && !text.includes('\x7f')) {
    return text;
  }
  const chars: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\b' || c === '\x08' || c === '\x7f') {
      if (chars.length > 0 && chars[chars.length - 1] !== '\n') {
        chars.pop();
      }
    } else {
      chars.push(c);
    }
  }
  return chars.join('');
}

/**
 * Cleans embedded device pager markers (---- More ---- / --More--)
 * and strips terminal erasure spaces left by switch paging prompts while preserving indentation.
 */
export function cleanPagerLine(line: string): string {
  const trimmed = line.trim();
  if (trimmed === '---- More ----' || trimmed === '--More--' || (trimmed.startsWith('---- More') && trimmed.endsWith('----'))) {
    return trimmed;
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

  // 3. Strip switch pager erasure spaces (>= 15 leading spaces) left on lines
  let leadSpaces = 0;
  while (leadSpaces < res.length && res[leadSpaces] === ' ') {
    leadSpaces++;
  }
  if (leadSpaces >= 15) {
    const remainder = res.slice(15);
    if (remainder.startsWith(' ')) {
      const innerTrimmed = remainder.trimStart();
      const firstWord = (innerTrimmed.split(/\s+/)[0] || '').toLowerCase();
      const topKeywords = [
        '#', 'vlan', 'interface', 'undo', 'sysname', 'stp', 'return', 'quit',
        'display', 'version', 'telnet', 'irf', 'lldp', 'password-recovery',
        'user-interface', 'ip', 'radius', 'domain', 'local-user', 'acl'
      ];
      if (topKeywords.includes(firstWord)) {
        res = remainder.slice(1);
      } else {
        res = remainder;
      }
    } else {
      res = remainder;
    }
  }

  return res;
}

export function renderTerminalColorizedOutput(output: string): React.ReactNode {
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
    // Deduplicate consecutive empty lines to at most one empty line
    const lines: string[] = [];
    let prevBlank = false;
    for (const l of rawLines) {
      const isBlank = l.trim() === '';
      if (isBlank) {
        if (!prevBlank) {
          lines.push('');
          prevBlank = true;
        }
      } else {
        lines.push(l);
        prevBlank = false;
      }
    }

    if (lines.length === 0) return null;

    return (
      <div className="font-mono text-xs select-text leading-relaxed whitespace-pre-wrap break-all">
        {lines.map((line, idx) => colorizeLine(line, idx))}
      </div>
    );
  } catch (_err) {
    return (
      <div className="font-mono text-xs select-text leading-relaxed whitespace-pre-wrap break-all">
        {output}
      </div>
    );
  }
}

/**
 * Formats prompt and command into ANSI color string
 */
export function colorizePromptToAnsi(promptPrefix: string, commandText: string): string {
  const coloredPrompt = `\x1b[1;38;2;52;211;153m${promptPrefix}\x1b[0m`;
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
  if (/\x1b\[(?:[0-9;]*;)?(?:3[0-8]|4[0-8]|9[0-7]|10[0-7])m/.test(line)) return line;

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

export function colorizeOutputToAnsi(output: string): string {
  if (!output) return '';
  const lines = output.split(/\r?\n/);
  return lines.map(colorizeLineToAnsi).join('\r\n');
}

