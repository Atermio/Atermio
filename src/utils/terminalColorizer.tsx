import React from 'react';

/**
 * 根据文件名后缀获取终端高亮配色
 */
function getFileNameColor(fileName: string): string {
  const lower = fileName.toLowerCase().trim();

  // 可执行文件与系统脚本：鲜明翡翠绿
  if (
    lower.endsWith('.exe') ||
    lower.endsWith('.cmd') ||
    lower.endsWith('.bat') ||
    lower.endsWith('.ps1') ||
    lower.endsWith('.sh') ||
    lower.endsWith('.vbs') ||
    lower.endsWith('.bin') ||
    lower.endsWith('.dll')
  ) {
    return 'text-emerald-400 font-semibold';
  }

  // 源代码与核心编程语言：天青蓝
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
    lower.endsWith('.vue')
  ) {
    return 'text-sky-300 font-medium';
  }

  // 配置文件与数据交换格式：琥珀暖黄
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
    lower.endsWith('.properties')
  ) {
    return 'text-amber-300 font-medium';
  }

  // 文档、日志与说明：明亮靛蓝 / 浅紫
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

  // 依赖锁定、压缩包与包管理工件：浅玫红 / 珊瑚橙
  if (
    lower.endsWith('.lock') ||
    lower.endsWith('.zip') ||
    lower.endsWith('.tar') ||
    lower.endsWith('.gz') ||
    lower.endsWith('.7z') ||
    lower.endsWith('.rar') ||
    lower.endsWith('.tgz')
  ) {
    return 'text-rose-300';
  }

  // 隐藏文件与项目元数据配置 (.gitignore, .npmrc 等)：优雅柔和斜体
  if (lower.startsWith('.')) {
    return 'text-slate-400 italic';
  }

  return 'text-slate-200';
}

/**
 * ANSI 标准 16 色与属性映射表
 */
const ANSI_COLOR_MAP: Record<number, string> = {
  30: 'text-slate-800',
  31: 'text-rose-400 font-medium',
  32: 'text-emerald-400 font-medium',
  33: 'text-amber-400 font-medium',
  34: 'text-blue-400 font-medium',
  35: 'text-purple-400 font-medium',
  36: 'text-cyan-400 font-medium',
  37: 'text-slate-200',
  90: 'text-slate-500',
  91: 'text-rose-300',
  92: 'text-emerald-300',
  93: 'text-amber-300',
  94: 'text-sky-300',
  95: 'text-purple-300',
  96: 'text-cyan-300',
  97: 'text-white font-semibold',
};

/**
 * 解析带有原生 ANSI 转义色彩序列的行 (Cargo, Git, Vite, Docker 等)
 */
function parseAnsiLine(line: string): React.ReactNode[] | null {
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
        isDim ? 'opacity-70' : '',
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

    const codeStr = match[1] || '0';
    const codes = codeStr.split(';').map((c) => parseInt(c, 10));

    for (const code of codes) {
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
      } else if (ANSI_COLOR_MAP[code]) {
        currentColor = ANSI_COLOR_MAP[code];
      }
    }

    lastIndex = regex.lastIndex;
  }

  const remaining = line.slice(lastIndex);
  if (remaining) {
    const classes = [
      currentColor || 'text-slate-200',
      isBold ? 'font-bold' : '',
      isDim ? 'opacity-70' : '',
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
 * 格式化单行通用终端命令输出（100% 绝对保护原生所有空格和对齐）
 */
function colorizeLine(line: string, index: number): React.ReactNode {
  // 0. 原生 ANSI 转义序列解析 (支持 Cargo, Vite, Docker, Git 等原生输出)
  const ansiElements = parseAnsiLine(line);
  if (ansiElements) {
    return (
      <div key={index} className="leading-relaxed whitespace-pre font-mono select-text">
        {ansiElements}
      </div>
    );
  }

  // 1. 目录标题路径: "Directory: C:\..." 或 "目录: C:\..."
  const dirHeaderMatch = line.match(/^(\s*)(Directory|目录):\s*(.+)$/i);
  if (dirHeaderMatch) {
    return (
      <div key={index} className="leading-relaxed whitespace-pre font-mono select-text">
        <span className="text-slate-500 font-semibold">{dirHeaderMatch[1] + dirHeaderMatch[2]}: </span>
        <span className="text-cyan-400 font-bold">{dirHeaderMatch[3]}</span>
      </div>
    );
  }

  // 2. 表头行: "Mode   LastWriteTime   Length Name"
  if (/^\s*Mode\s+LastWriteTime\s+Length\s+Name\s*$/i.test(line)) {
    return (
      <div key={index} className="text-slate-400 font-semibold border-b border-slate-700/60 pb-0.5 leading-relaxed whitespace-pre font-mono select-text">
        {line}
      </div>
    );
  }

  // 3. 分割线: "----   -------------   ------ ----"
  if (/^[-=\s]{10,}$/.test(line)) {
    return (
      <div key={index} className="text-slate-600 select-none leading-tight py-0.5 whitespace-pre font-mono">
        {line}
      </div>
    );
  }

  // 4. PowerShell 目录项: Mode 以 'd' 开头 (如 "d-----", "d-r---", "d----l")
  // 关键：严格保持 mode 与日期、日期与目录名之间的所有原生空格！
  const pwshDirMatch = line.match(/^([ \t]*d[a-zA-Z-]{4,6})([ \t]+\d{4}[-/]\d{2}[-/]\d{2}[ \t]+\d{1,2}:\d{2}[ \t]+)(.+)$/);
  if (pwshDirMatch) {
    const [, modePart, datePart, name] = pwshDirMatch;
    return (
      <div key={index} className="leading-relaxed whitespace-pre font-mono select-text">
        <span className="text-cyan-500 font-medium">{modePart}</span>
        <span className="text-slate-400">{datePart}</span>
        <span className="text-cyan-300 font-bold">{name}</span>
      </div>
    );
  }

  // 5. PowerShell 文件项: Mode 以 '-' 开头 (如 "-a----", "-a--s", "la---")
  // 结构: Mode+空格+日期+空格 + 文件长度 + 空格 + 文件名
  const pwshFileMatch = line.match(/^([ \t]*-[a-zA-Z-]{4,6}[ \t]+\d{4}[-/]\d{2}[-/]\d{2}[ \t]+\d{1,2}:\d{2}[ \t]+)(\d+)([ \t]+)(.+)$/);
  if (pwshFileMatch) {
    const [, prefixPart, length, spacePart, fileName] = pwshFileMatch;
    const nameColor = getFileNameColor(fileName);
    return (
      <div key={index} className="leading-relaxed whitespace-pre font-mono select-text">
        <span className="text-slate-400">{prefixPart}</span>
        <span className="text-amber-400">{length}</span>
        <span>{spacePart}</span>
        <span className={nameColor}>{fileName}</span>
      </div>
    );
  }

  // 6. Linux ls -la 目录项 (d 开头，保持原有排版格式)
  const linuxDirMatch = line.match(/^([ \t]*d[rwx-]{9}[ \t]+.+?[ \t]+)([^ \t]+)$/);
  if (linuxDirMatch) {
    const [, prefix, dirName] = linuxDirMatch;
    return (
      <div key={index} className="leading-relaxed whitespace-pre font-mono select-text">
        <span className="text-slate-400">{prefix}</span>
        <span className="text-cyan-300 font-bold">{dirName}</span>
      </div>
    );
  }

  // Linux ls -la 文件项 (- 开头)
  const linuxFileMatch = line.match(/^([ \t]*-[rwx-]{9}[ \t]+.+?[ \t]+)([^ \t]+)$/);
  if (linuxFileMatch) {
    const [, prefix, fileName] = linuxFileMatch;
    const nameColor = getFileNameColor(fileName);
    return (
      <div key={index} className="leading-relaxed whitespace-pre font-mono select-text">
        <span className="text-slate-400">{prefix}</span>
        <span className={nameColor}>{fileName}</span>
      </div>
    );
  }

  // 7. Git 命令语义着色 (git status, git branch, git log)
  if (line.startsWith('On branch ') || line.startsWith('位于分支 ')) {
    const branchName = line.replace(/^(On branch|位于分支)\s*/, '');
    return (
      <div key={index} className="leading-relaxed whitespace-pre font-mono select-text">
        <span className="text-slate-400">On branch </span>
        <span className="text-cyan-400 font-bold">{branchName}</span>
      </div>
    );
  }
  if (line.includes('modified:') || line.includes('修改：')) {
    return (
      <div key={index} className="text-rose-400 font-mono leading-relaxed whitespace-pre select-text">
        {line}
      </div>
    );
  }
  if (line.includes('new file:') || line.includes('新文件：') || line.includes('Changes to be committed:')) {
    return (
      <div key={index} className="text-emerald-400 font-mono leading-relaxed whitespace-pre select-text">
        {line}
      </div>
    );
  }
  if (line.startsWith('commit ') && /^[0-9a-f]{7,40}$/i.test(line.split(' ')[1] || '')) {
    return (
      <div key={index} className="leading-relaxed whitespace-pre font-mono select-text">
        <span className="text-amber-400 font-bold">{line}</span>
      </div>
    );
  }

  // 8. 网络命令高亮 (ping, ipconfig, netstat) - 严格保持空格与原有格式
  if (line.includes('time=') || line.includes('时间=')) {
    const parts = line.split(/(time=\d+ms|时间=\d+ms)/);
    return (
      <div key={index} className="leading-relaxed whitespace-pre font-mono select-text">
        {parts.map((p, pIdx) => {
          if (/^time=\d+ms|时间=\d+ms$/.test(p)) {
            return <span key={pIdx} className="text-emerald-400 font-semibold">{p}</span>;
          }
          return <span key={pIdx} className="text-slate-300">{p}</span>;
        })}
      </div>
    );
  }
  if (line.includes('LISTENING') || line.includes('ESTABLISHED')) {
    return (
      <div key={index} className="leading-relaxed whitespace-pre font-mono select-text">
        <span className="text-slate-200">{line}</span>
      </div>
    );
  }

  // 9. 异常与报错信息高亮
  if (
    line.includes('Error:') ||
    line.includes('Exception:') ||
    line.includes('CategoryInfo') ||
    line.includes('FullyQualifiedErrorId') ||
    line.includes('无法将') ||
    line.includes('找不到路径') ||
    line.includes('拒绝访问') ||
    line.includes('Permission denied')
  ) {
    return (
      <div key={index} className="text-rose-400 leading-relaxed font-mono whitespace-pre select-text">
        {line}
      </div>
    );
  }

  // 10. 成功或强调指示
  if (line.includes('✓') || line.includes('Success') || line.includes('成功')) {
    return (
      <div key={index} className="text-emerald-400 leading-relaxed font-mono whitespace-pre select-text">
        {line}
      </div>
    );
  }

  // 11. 常规普通文本行（保留 100% 原始缩进与空格）
  return (
    <div key={index} className="text-slate-200 leading-relaxed font-mono whitespace-pre select-text">
      {line || ' '}
    </div>
  );
}

/**
 * 终端高亮着色渲染引擎
 * 将原生纯文本命令输出流转为带色彩区分的高保真终端排版（绝对保留所有空格与对齐）
 */
export function renderTerminalColorizedOutput(output: string): React.ReactNode {
  if (!output) return null;
  const lines = output.split(/\r?\n/);
  return (
    <div className="font-mono text-xs select-text leading-relaxed whitespace-pre">
      {lines.map((line, idx) => colorizeLine(line, idx))}
    </div>
  );
}
