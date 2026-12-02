/**
 * Incremental partial-JSON field extractors for live SSE streaming of structured
 * AI responses (`ask_ai` and `review_command_execution`).
 *
 * Designed to be 100% safe on arbitrary truncated / incomplete JSON buffers with
 * linear O(n) scanning and zero backtracking risk.
 */

function decodeJsonStringAt(src: string, startQuoteIdx: number): { value: string; nextIdx: number; closed: boolean } {
  let out = '';
  let i = startQuoteIdx + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"') {
      return { value: out, nextIdx: i + 1, closed: true };
    }
    if (ch === '\\') {
      if (i + 1 >= src.length) {
        // Incomplete escape sequence at end of stream; wait for next chunk
        return { value: out, nextIdx: src.length, closed: false };
      }
      const esc = src[i + 1];
      switch (esc) {
        case '"':
          out += '"';
          i += 2;
          break;
        case '\\':
          out += '\\';
          i += 2;
          break;
        case '/':
          out += '/';
          i += 2;
          break;
        case 'n':
          out += '\n';
          i += 2;
          break;
        case 'r':
          out += '\r';
          i += 2;
          break;
        case 't':
          out += '\t';
          i += 2;
          break;
        case 'b':
          out += '\b';
          i += 2;
          break;
        case 'f':
          out += '\f';
          i += 2;
          break;
        case 'u': {
          if (i + 5 < src.length) {
            const hex = src.slice(i + 2, i + 6);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
              out += String.fromCharCode(parseInt(hex, 16));
              i += 6;
              break;
            }
          }
          // Incomplete \uXXXX at tail of stream
          return { value: out, nextIdx: src.length, closed: false };
        }
        default:
          out += esc;
          i += 2;
          break;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return { value: out, nextIdx: src.length, closed: false };
}

function findJsonFieldValueStart(raw: string, key: string): number {
  const needle = `"${key}"`;
  let searchFrom = 0;
  while (searchFrom < raw.length) {
    const idx = raw.indexOf(needle, searchFrom);
    if (idx === -1) return -1;
    let j = idx + needle.length;
    while (j < raw.length && /\s/.test(raw[j])) j++;
    if (raw[j] === ':') {
      j++;
      while (j < raw.length && /\s/.test(raw[j])) j++;
      return j;
    }
    searchFrom = idx + needle.length;
  }
  return -1;
}

/**
 * Extracts a string field value from a potentially incomplete JSON stream.
 */
export function extractPartialJsonString(raw: string, key: string): string {
  const valStart = findJsonFieldValueStart(raw, key);
  if (valStart === -1 || valStart >= raw.length) return '';
  if (raw[valStart] !== '"') return '';
  return decodeJsonStringAt(raw, valStart).value;
}

/**
 * Extracts completed and in-progress string elements of an array field (e.g. `analysis: [...]`)
 * from a potentially incomplete JSON stream.
 */
export function extractPartialJsonStringArray(raw: string, key: string): string[] {
  const valStart = findJsonFieldValueStart(raw, key);
  if (valStart === -1 || valStart >= raw.length || raw[valStart] !== '[') return [];
  const items: string[] = [];
  let i = valStart + 1;
  while (i < raw.length) {
    while (i < raw.length && /[\s,]/.test(raw[i])) i++;
    if (i >= raw.length || raw[i] === ']') break;
    if (raw[i] === '"') {
      const decoded = decodeJsonStringAt(raw, i);
      if (decoded.value.trim().length > 0) {
        items.push(decoded.value);
      }
      i = decoded.nextIdx;
      if (!decoded.closed) break;
    } else {
      break;
    }
  }
  return items;
}
