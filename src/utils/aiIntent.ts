/**
 * 自然语言与 AI 交互意图检测引擎 (与 Rust 后端逻辑完全对齐)
 * 智能区分标准 Shell 运维命令与自然语言交互需求
 */
export function isAiIntent(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed) {
    return false;
  }

  // 1. 显式前缀: #, ?, @ai, ai, /ai
  if (
    trimmed.startsWith('#') ||
    trimmed.startsWith('?') ||
    trimmed.startsWith('？') ||
    trimmed.startsWith('@ai') ||
    trimmed.startsWith('/ai')
  ) {
    return true;
  }

  // 2. 以中英文问号结尾
  if (trimmed.endsWith('?') || trimmed.endsWith('？')) {
    return true;
  }

  // 3. 包含中文等自然语言字符 (排除含中文注释的 echo 或 git commit)
  const hasCjk = /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff]/.test(trimmed);
  if (hasCjk) {
    if (!trimmed.startsWith('echo') && !trimmed.startsWith('git commit')) {
      return true;
    }
  }

  // 4. 英文自然语言提问与对话引导前缀
  const lower = trimmed.toLowerCase();
  const conversationalPrefixes = [
    'how to ',
    'how do i ',
    'how can i ',
    'how should i ',
    'how is ',
    'how do ',
    'how can ',
    'where is ',
    'where are ',
    'where can i ',
    'where does ',
    'where to ',
    'where do ',
    'where the ',
    'where should ',
    'what is ',
    'what are ',
    'what does ',
    'what command ',
    'what can ',
    'why is ',
    'why did ',
    'why does ',
    'why are ',
    'who is ',
    'who are ',
    'which file ',
    'which process ',
    'which port ',
    'can you ',
    'could you ',
    'would you ',
    'please ',
    'show me ',
    'tell me ',
    'help me ',
    'explain ',
    'look for ',
    'search for ',
    'search the ',
    'find the ',
    'find my ',
    'find where ',
    'find all ',
    'find any ',
    'find files ',
    'locate ',
    'locate the ',
    'locate all ',
    'check the ',
    'check if ',
    'is there ',
    'are there ',
    'list the ',
    'give me ',
  ];

  for (const prefix of conversationalPrefixes) {
    if (lower.startsWith(prefix) || lower.includes(' ' + prefix)) {
      return true;
    }
  }

  // 5. 英文多词句子结构与功能停用词密度检测
  const words = lower.split(/\s+/).filter(Boolean);
  if (words.length >= 3) {
    const stopwords = new Set([
      'is',
      'are',
      'the',
      'of',
      'in',
      'to',
      'for',
      'with',
      'from',
      'about',
      'that',
      'which',
      'please',
      'file',
      'files',
      'me',
      'my',
      'your',
      'than',
      'all',
      'any',
      'more',
      'less',
    ]);
    const stopwordCount = words.filter((w) => stopwords.has(w)).length;

    // 多词且包含 2 个以上英文功能停用词 (如 "where is the file of mysql.log")
    if (stopwordCount >= 2) {
      if (
        !trimmed.includes('|') &&
        !trimmed.includes('>') &&
        !trimmed.includes(' -') &&
        !trimmed.includes(' /')
      ) {
        return true;
      }
    }
  }

  return false;
}
