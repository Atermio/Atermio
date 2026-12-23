/**
 * Lightweight, synchronous VT100/ANSI screen-buffer emulator for line-streamed subshells
 * (nested `ssh`, `su`, `sudo -i`, etc.) running through Windows ConPTY / Unix PTY.
 *
 * Why this exists:
 * Windows ConPTY does NOT forward raw stdout bytes; it maintains a 2D console screen buffer
 * and serializes screen-diff updates using VT100 cursor-addressing sequences (`CSI row;colH`,
 * `CSI nC`, `CSI nD`, `CSI nK`, `CSI nX`, `\r`, `\b`, and soft-wrap re-emission at the right
 * margin: `CSI row;colsH` + last-char + continuation). Stripping escapes with regex loses cursor
 * coordinates and duplicates the last character on every wrapped line.
 *
 * Feeding the raw PTY stream through this synchronous VT100 screen grid reconstructs exact
 * column alignment, eliminates ConPTY wrap character duplication, preserves ANSI SGR colors,
 * and rejoins soft-wrapped continuation rows into clean logical lines.
 */

export interface VtCell {
  ch: string;
  sgr: string;
  /** 1 = normal cell, 2 = leading cell of wide CJK/emoji char, 0 = trailing placeholder cell */
  width: 0 | 1 | 2;
}

interface VtRow {
  cells: VtCell[];
  /** True when this physical row is a soft-wrapped continuation of the preceding row */
  wrapped: boolean;
}

export interface ExtractOptions {
  preserveColors?: boolean;
}

const MAX_SCROLLBACK = 10000;

function createBlankCell(): VtCell {
  return { ch: ' ', sgr: '', width: 1 };
}

function createBlankRow(cols: number, wrapped = false): VtRow {
  const cells: VtCell[] = new Array(cols);
  for (let i = 0; i < cols; i++) {
    cells[i] = createBlankCell();
  }
  return { cells, wrapped };
}

/**
 * Fast East Asian / Emoji display-width check (1 or 2 terminal cells).
 */
function charDisplayWidth(codePoint: number): 1 | 2 {
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
    (codePoint >= 0x3040 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1f9ff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function rowToText(row: VtRow, preserveColors: boolean, trimTrailingSpaces: boolean): string {
  let end = row.cells.length;
  if (trimTrailingSpaces) {
    while (end > 0) {
      const c = row.cells[end - 1];
      if (c.width === 1 && c.ch === ' ' && !c.sgr) {
        end--;
      } else if (c.width === 1 && c.ch === ' ') {
        // Also trim trailing colored blank padding emitted by ConPTY erase-to-EOL
        end--;
      } else {
        break;
      }
    }
  }
  if (end === 0) return '';

  if (!preserveColors) {
    let out = '';
    for (let i = 0; i < end; i++) {
      const cell = row.cells[i];
      if (cell.width === 0) continue;
      out += cell.ch;
    }
    return out;
  }

  let out = '';
  let activeSgr = '';
  for (let i = 0; i < end; i++) {
    const cell = row.cells[i];
    if (cell.width === 0) continue;
    if (cell.sgr !== activeSgr) {
      if (!cell.sgr) {
        out += '\x1b[0m';
      } else {
        out += cell.sgr;
      }
      activeSgr = cell.sgr;
    }
    out += cell.ch;
  }
  if (activeSgr) {
    out += '\x1b[0m';
  }
  return out;
}

function isRowVisuallyEmpty(row: VtRow): boolean {
  for (let i = 0; i < row.cells.length; i++) {
    const c = row.cells[i];
    if (c.width !== 0 && c.ch !== ' ') {
      return false;
    }
  }
  return true;
}

export class SubshellVtEmulator {
  private cols: number;
  private rows: number;
  private screen: VtRow[];
  private scrollback: VtRow[] = [];
  private droppedScrollback = 0;

  private cursorRow = 0;
  private cursorCol = 0;
  private pendingWrap = false;
  /**
   * Tracks Windows ConPTY's bottom-row space-wrap quirk where ConPTY emits
   * `CSI bottomRow ; (>cols) H` (e.g. `\x1b[32;126H` on a 106-col PTY)
   * immediately followed by `\r\n` before writing the wrapped continuation text.
   */
  private conptyOverColWrap = false;
  private scrollTop = 0;
  private scrollBottom: number;

  private savedRow = 0;
  private savedCol = 0;
  private savedSgr = '';
  private currentSgr = '';

  /** Carries incomplete escape sequences across chunk boundaries */
  private pendingEscape = '';

  constructor(cols: number, rows: number) {
    this.cols = Math.max(20, Math.min(512, Math.floor(cols) || 120));
    this.rows = Math.max(5, Math.min(200, Math.floor(rows) || 36));
    this.scrollBottom = this.rows - 1;
    this.screen = [];
    for (let r = 0; r < this.rows; r++) {
      this.screen.push(createBlankRow(this.cols));
    }
  }

  public getCols(): number {
    return this.cols;
  }

  public getRows(): number {
    return this.rows;
  }

  /**
   * Monotonic absolute row index of the current cursor line (never shrinks even if scrollback caps).
   */
  public getAbsoluteCursorRow(): number {
    return this.droppedScrollback + this.scrollback.length + this.cursorRow;
  }

  public resize(newCols: number, newRows: number): void {
    const targetCols = Math.max(20, Math.min(512, Math.floor(newCols) || this.cols));
    const targetRows = Math.max(5, Math.min(200, Math.floor(newRows) || this.rows));
    if (targetCols === this.cols && targetRows === this.rows) return;

    // Resize existing screen rows horizontally
    for (let r = 0; r < this.screen.length; r++) {
      const row = this.screen[r];
      if (targetCols > row.cells.length) {
        while (row.cells.length < targetCols) {
          row.cells.push(createBlankCell());
        }
      } else if (targetCols < row.cells.length) {
        row.cells.length = targetCols;
        if (targetCols > 0 && row.cells[targetCols - 1].width === 2) {
          row.cells[targetCols - 1] = createBlankCell();
        }
      }
    }

    // Resize vertically
    if (targetRows > this.rows) {
      while (this.screen.length < targetRows) {
        this.screen.push(createBlankRow(targetCols));
      }
    } else if (targetRows < this.rows) {
      // Push top rows above cursor into scrollback first when shrinking vertically
      while (this.screen.length > targetRows && this.cursorRow > 0) {
        const shifted = this.screen.shift();
        if (shifted) this.pushScrollback(shifted);
        this.cursorRow--;
      }
      if (this.screen.length > targetRows) {
        this.screen.length = targetRows;
      }
    }

    this.cols = targetCols;
    this.rows = targetRows;
    this.scrollTop = 0;
    this.scrollBottom = this.rows - 1;
    this.cursorRow = Math.max(0, Math.min(this.rows - 1, this.cursorRow));
    this.cursorCol = Math.max(0, Math.min(this.cols - 1, this.cursorCol));
    this.pendingWrap = false;
  }

  private pushScrollback(row: VtRow): void {
    this.scrollback.push(row);
    if (this.scrollback.length > MAX_SCROLLBACK) {
      const excess = this.scrollback.length - MAX_SCROLLBACK;
      this.scrollback.splice(0, excess);
      this.droppedScrollback += excess;
    }
  }

  private scrollUp(count = 1): void {
    const n = Math.max(1, Math.min(count, this.scrollBottom - this.scrollTop + 1));
    for (let i = 0; i < n; i++) {
      const removed = this.screen.splice(this.scrollTop, 1)[0];
      if (removed && this.scrollTop === 0) {
        this.pushScrollback(removed);
      }
      this.screen.splice(this.scrollBottom, 0, createBlankRow(this.cols));
    }
  }

  private scrollDown(count = 1): void {
    const n = Math.max(1, Math.min(count, this.scrollBottom - this.scrollTop + 1));
    for (let i = 0; i < n; i++) {
      this.screen.splice(this.scrollBottom, 1);
      this.screen.splice(this.scrollTop, 0, createBlankRow(this.cols));
    }
  }

  private lineFeed(isSoftWrap = false): void {
    this.pendingWrap = false;
    if (this.cursorRow === this.scrollBottom) {
      this.scrollUp(1);
    } else if (this.cursorRow < this.rows - 1) {
      this.cursorRow++;
    }
    this.screen[this.cursorRow].wrapped = isSoftWrap;
  }

  private reverseIndex(): void {
    this.pendingWrap = false;
    if (this.cursorRow === this.scrollTop) {
      this.scrollDown(1);
    } else if (this.cursorRow > 0) {
      this.cursorRow--;
    }
  }

  private writeChar(ch: string, width: 1 | 2): void {
    this.conptyOverColWrap = false;
    if (this.pendingWrap) {
      this.cursorCol = 0;
      this.lineFeed(true);
    }

    // Wide char at the very last column cannot fit; wrap to next row first
    if (width === 2 && this.cursorCol === this.cols - 1) {
      this.screen[this.cursorRow].cells[this.cursorCol] = createBlankCell();
      this.cursorCol = 0;
      this.lineFeed(true);
    }

    const row = this.screen[this.cursorRow];

    // If overwriting the trailing half of an existing wide char, clear its leading cell
    if (row.cells[this.cursorCol].width === 0 && this.cursorCol > 0) {
      row.cells[this.cursorCol - 1] = createBlankCell();
    }
    // If overwriting the leading half of an existing wide char with a narrow char, clear its trailing cell
    if (width === 1 && row.cells[this.cursorCol].width === 2 && this.cursorCol + 1 < this.cols) {
      row.cells[this.cursorCol + 1] = createBlankCell();
    }

    row.cells[this.cursorCol] = {
      ch,
      sgr: this.currentSgr,
      width,
    };

    if (width === 2 && this.cursorCol + 1 < this.cols) {
      if (row.cells[this.cursorCol + 1].width === 2 && this.cursorCol + 2 < this.cols) {
        row.cells[this.cursorCol + 2] = createBlankCell();
      }
      row.cells[this.cursorCol + 1] = {
        ch: '',
        sgr: this.currentSgr,
        width: 0,
      };
    }

    if (this.cursorCol + width >= this.cols) {
      this.cursorCol = this.cols - 1;
      this.pendingWrap = true;
    } else {
      this.cursorCol += width;
    }
  }

  private applySgr(paramsRaw: string): void {
    if (!paramsRaw) {
      this.currentSgr = '';
      return;
    }
    const parts = paramsRaw.split(';');
    if (parts.length === 1 && (parts[0] === '' || parts[0] === '0')) {
      this.currentSgr = '';
      return;
    }
    // If sequence starts with an explicit reset (0;...), replace active SGR cleanly
    if (parts[0] === '0' || parts[0] === '') {
      const rest = parts.slice(1).join(';');
      this.currentSgr = rest ? `\x1b[0;${rest}m` : '';
      return;
    }
    // If sequence ends with reset (0) and nothing follows, clear
    if (parts[parts.length - 1] === '0') {
      this.currentSgr = '';
      return;
    }
    // Preserve exact SGR code (replace if already has 16/256/RGB or combine succinctly)
    const seq = `\x1b[${paramsRaw}m`;
    if (!this.currentSgr || this.currentSgr.length > 48) {
      this.currentSgr = seq;
    } else {
      this.currentSgr += seq;
    }
  }

  private handleCsi(paramsRaw: string, intermediate: string, finalChar: string): void {
    // Ignore DEC private modes (`?`), secondary DA (`>`), etc.
    if (paramsRaw.startsWith('?') || paramsRaw.startsWith('>') || paramsRaw.startsWith('=') || paramsRaw.startsWith('<')) {
      return;
    }
    if (intermediate) {
      return;
    }

    const nums = paramsRaw
      ? paramsRaw.split(';').map((p) => {
          const v = parseInt(p, 10);
          return Number.isNaN(v) ? 0 : v;
        })
      : [];
    const p1 = nums[0] || 0;
    const p2 = nums[1] || 0;

    switch (finalChar) {
      case 'm':
        this.applySgr(paramsRaw);
        break;
      case 'H':
      case 'f': {
        const rawRow = Math.max(1, p1 || 1);
        const rawCol = Math.max(1, p2 || 1);
        const targetRow = rawRow - 1;
        const targetCol = rawCol - 1;
        this.conptyOverColWrap = rawCol > this.cols;
        this.cursorRow = Math.max(0, Math.min(this.rows - 1, targetRow));
        this.cursorCol = Math.max(0, Math.min(this.cols - 1, targetCol));
        this.pendingWrap = false;
        break;
      }
      case 'A':
        this.cursorRow = Math.max(this.scrollTop, this.cursorRow - Math.max(1, p1));
        this.pendingWrap = false;
        break;
      case 'B':
        this.cursorRow = Math.min(this.scrollBottom, this.cursorRow + Math.max(1, p1));
        this.pendingWrap = false;
        break;
      case 'C':
        this.cursorCol = Math.min(this.cols - 1, this.cursorCol + Math.max(1, p1));
        this.pendingWrap = false;
        break;
      case 'D':
        this.cursorCol = Math.max(0, this.cursorCol - Math.max(1, p1));
        this.pendingWrap = false;
        break;
      case 'E':
        this.cursorRow = Math.min(this.scrollBottom, this.cursorRow + Math.max(1, p1));
        this.cursorCol = 0;
        this.pendingWrap = false;
        break;
      case 'F':
        this.cursorRow = Math.max(this.scrollTop, this.cursorRow - Math.max(1, p1));
        this.cursorCol = 0;
        this.pendingWrap = false;
        break;
      case 'G':
      case '`':
        this.cursorCol = Math.max(0, Math.min(this.cols - 1, Math.max(1, p1) - 1));
        this.pendingWrap = false;
        break;
      case 'd':
        this.cursorRow = Math.max(0, Math.min(this.rows - 1, Math.max(1, p1) - 1));
        this.pendingWrap = false;
        break;
      case 'K': {
        const row = this.screen[this.cursorRow];
        if (p1 === 0) {
          for (let c = this.cursorCol; c < this.cols; c++) {
            row.cells[c] = createBlankCell();
          }
        } else if (p1 === 1) {
          for (let c = 0; c <= this.cursorCol && c < this.cols; c++) {
            row.cells[c] = createBlankCell();
          }
        } else if (p1 === 2) {
          for (let c = 0; c < this.cols; c++) {
            row.cells[c] = createBlankCell();
          }
          row.wrapped = false;
        }
        break;
      }
      case 'J': {
        if (p1 === 0) {
          const cur = this.screen[this.cursorRow];
          for (let c = this.cursorCol; c < this.cols; c++) {
            cur.cells[c] = createBlankCell();
          }
          for (let r = this.cursorRow + 1; r < this.rows; r++) {
            this.screen[r] = createBlankRow(this.cols);
          }
        } else if (p1 === 1) {
          for (let r = 0; r < this.cursorRow; r++) {
            this.screen[r] = createBlankRow(this.cols);
          }
          const cur = this.screen[this.cursorRow];
          for (let c = 0; c <= this.cursorCol && c < this.cols; c++) {
            cur.cells[c] = createBlankCell();
          }
        } else if (p1 === 2 || p1 === 3) {
          // Preserve non-empty screen lines into scrollback before clearing display
          // so command outputs preceding a ConPTY viewport repaint are never lost.
          let lastNonEmpty = -1;
          for (let r = this.rows - 1; r >= 0; r--) {
            if (!isRowVisuallyEmpty(this.screen[r])) {
              lastNonEmpty = r;
              break;
            }
          }
          for (let r = 0; r <= lastNonEmpty; r++) {
            this.pushScrollback(this.screen[r]);
          }
          for (let r = 0; r < this.rows; r++) {
            this.screen[r] = createBlankRow(this.cols);
          }
        }
        break;
      }
      case 'X': {
        const n = Math.max(1, p1);
        const row = this.screen[this.cursorRow];
        for (let c = this.cursorCol; c < Math.min(this.cols, this.cursorCol + n); c++) {
          row.cells[c] = createBlankCell();
        }
        break;
      }
      case 'P': {
        const n = Math.max(1, Math.min(p1, this.cols - this.cursorCol));
        const row = this.screen[this.cursorRow];
        row.cells.splice(this.cursorCol, n);
        while (row.cells.length < this.cols) {
          row.cells.push(createBlankCell());
        }
        break;
      }
      case '@': {
        const n = Math.max(1, Math.min(p1, this.cols - this.cursorCol));
        const row = this.screen[this.cursorRow];
        const blanks: VtCell[] = [];
        for (let i = 0; i < n; i++) blanks.push(createBlankCell());
        row.cells.splice(this.cursorCol, 0, ...blanks);
        row.cells.length = this.cols;
        break;
      }
      case 'L': {
        if (this.cursorRow >= this.scrollTop && this.cursorRow <= this.scrollBottom) {
          const n = Math.max(1, Math.min(p1, this.scrollBottom - this.cursorRow + 1));
          for (let i = 0; i < n; i++) {
            this.screen.splice(this.scrollBottom, 1);
            this.screen.splice(this.cursorRow, 0, createBlankRow(this.cols));
          }
        }
        break;
      }
      case 'M': {
        if (this.cursorRow >= this.scrollTop && this.cursorRow <= this.scrollBottom) {
          const n = Math.max(1, Math.min(p1, this.scrollBottom - this.cursorRow + 1));
          for (let i = 0; i < n; i++) {
            this.screen.splice(this.cursorRow, 1);
            this.screen.splice(this.scrollBottom, 0, createBlankRow(this.cols));
          }
        }
        break;
      }
      case 'S':
        this.scrollUp(Math.max(1, p1));
        break;
      case 'T':
        this.scrollDown(Math.max(1, p1));
        break;
      case 'r': {
        const top = Math.max(1, p1 || 1) - 1;
        const bot = Math.min(this.rows, p2 || this.rows) - 1;
        if (top < bot) {
          this.scrollTop = top;
          this.scrollBottom = bot;
        } else {
          this.scrollTop = 0;
          this.scrollBottom = this.rows - 1;
        }
        this.cursorRow = 0;
        this.cursorCol = 0;
        this.pendingWrap = false;
        break;
      }
      case 's':
        this.savedRow = this.cursorRow;
        this.savedCol = this.cursorCol;
        this.savedSgr = this.currentSgr;
        break;
      case 'u':
        this.cursorRow = Math.max(0, Math.min(this.rows - 1, this.savedRow));
        this.cursorCol = Math.max(0, Math.min(this.cols - 1, this.savedCol));
        this.currentSgr = this.savedSgr;
        this.pendingWrap = false;
        break;
      default:
        break;
    }
  }

  /**
   * Synchronously feeds a raw PTY chunk into the VT100 screen buffer.
   */
  public feed(chunk: string): void {
    if (!chunk) return;
    const data = this.pendingEscape ? this.pendingEscape + chunk : chunk;
    this.pendingEscape = '';

    const len = data.length;
    let i = 0;

    while (i < len) {
      const code = data.charCodeAt(i);

      // ESC (0x1b)
      if (code === 0x1b) {
        if (i + 1 >= len) {
          this.pendingEscape = data.slice(i);
          return;
        }
        const next = data.charCodeAt(i + 1);

        // CSI: ESC [
        if (next === 0x5b) {
          let j = i + 2;
          let params = '';
          let inter = '';
          let foundFinal = false;
          while (j < len) {
            const c = data.charCodeAt(j);
            if (c >= 0x30 && c <= 0x3f) {
              params += data[j];
              j++;
            } else if (c >= 0x20 && c <= 0x2f) {
              inter += data[j];
              j++;
            } else if (c >= 0x40 && c <= 0x7e) {
              this.handleCsi(params, inter, data[j]);
              i = j + 1;
              foundFinal = true;
              break;
            } else {
              // Malformed CSI: abandon ESC[
              i = j;
              foundFinal = true;
              break;
            }
          }
          if (!foundFinal) {
            this.pendingEscape = data.slice(i);
            return;
          }
          continue;
        }

        // OSC: ESC ] ... (BEL | ESC \)
        if (next === 0x5d) {
          let j = i + 2;
          let terminated = false;
          while (j < len) {
            const c = data.charCodeAt(j);
            if (c === 0x07) {
              i = j + 1;
              terminated = true;
              break;
            }
            if (c === 0x1b) {
              if (j + 1 >= len) {
                this.pendingEscape = data.slice(i);
                return;
              }
              if (data.charCodeAt(j + 1) === 0x5c) {
                i = j + 2;
                terminated = true;
                break;
              }
            }
            // Safety cap: abandon runaway OSC longer than 2048 chars
            if (j - i > 2048) {
              i = j;
              terminated = true;
              break;
            }
            j++;
          }
          if (!terminated) {
            this.pendingEscape = data.slice(i);
            return;
          }
          continue;
        }

        // DCS / APC / PM / SOS: ESC P / _ / ^ / X ... ESC \
        if (next === 0x50 || next === 0x5f || next === 0x5e || next === 0x58) {
          let j = i + 2;
          let terminated = false;
          while (j < len) {
            if (data.charCodeAt(j) === 0x1b) {
              if (j + 1 >= len) {
                this.pendingEscape = data.slice(i);
                return;
              }
              if (data.charCodeAt(j + 1) === 0x5c) {
                i = j + 2;
                terminated = true;
                break;
              }
            }
            if (j - i > 2048) {
              i = j;
              terminated = true;
              break;
            }
            j++;
          }
          if (!terminated) {
            this.pendingEscape = data.slice(i);
            return;
          }
          continue;
        }

        // Character set designation: ESC ( X, ESC ) X, ESC * X, ESC + X
        if (next === 0x28 || next === 0x29 || next === 0x2a || next === 0x2b) {
          if (i + 2 >= len) {
            this.pendingEscape = data.slice(i);
            return;
          }
          i += 3;
          continue;
        }

        // Two-byte ESC sequences
        switch (data[i + 1]) {
          case 'M':
            this.reverseIndex();
            break;
          case 'D':
            this.lineFeed(false);
            break;
          case 'E':
            this.cursorCol = 0;
            this.lineFeed(false);
            break;
          case '7':
            this.savedRow = this.cursorRow;
            this.savedCol = this.cursorCol;
            this.savedSgr = this.currentSgr;
            break;
          case '8':
            this.cursorRow = Math.max(0, Math.min(this.rows - 1, this.savedRow));
            this.cursorCol = Math.max(0, Math.min(this.cols - 1, this.savedCol));
            this.currentSgr = this.savedSgr;
            this.pendingWrap = false;
            break;
          case 'c':
            this.currentSgr = '';
            this.scrollTop = 0;
            this.scrollBottom = this.rows - 1;
            this.cursorRow = 0;
            this.cursorCol = 0;
            this.pendingWrap = false;
            for (let r = 0; r < this.rows; r++) {
              this.screen[r] = createBlankRow(this.cols);
            }
            break;
          default:
            break;
        }
        i += 2;
        continue;
      }

      // C0 Control Characters
      if (code < 0x20 || code === 0x7f) {
        switch (code) {
          case 0x0d: // CR (preserve conptyOverColWrap across `\r\n`)
            this.cursorCol = 0;
            this.pendingWrap = false;
            break;
          case 0x0a: // LF
          case 0x0b: // VT
          case 0x0c: // FF
            if (this.conptyOverColWrap) {
              this.conptyOverColWrap = false;
              this.lineFeed(true);
            } else {
              this.lineFeed(false);
            }
            break;
          case 0x08: // BS
            this.conptyOverColWrap = false;
            if (this.pendingWrap) {
              this.pendingWrap = false;
            } else if (this.cursorCol > 0) {
              this.cursorCol--;
            }
            break;
          case 0x09: // TAB
            this.conptyOverColWrap = false;
            this.pendingWrap = false;
            this.cursorCol = Math.min(this.cols - 1, (Math.floor(this.cursorCol / 8) + 1) * 8);
            break;
          default:
            break;
        }
        i++;
        continue;
      }

      // Printable UTF-16 code point (handles surrogate pairs for emoji / supplementary CJK)
      const cp = data.codePointAt(i)!;
      const charLen = cp > 0xffff ? 2 : 1;
      const glyph = data.slice(i, i + charLen);
      const width = charDisplayWidth(cp);
      this.writeChar(glyph, width);
      i += charLen;
    }
  }

  private getPhysicalRowByAbsolute(absRow: number): VtRow | null {
    const rel = absRow - this.droppedScrollback;
    if (rel < 0) return null;
    if (rel < this.scrollback.length) {
      return this.scrollback[rel];
    }
    const screenIdx = rel - this.scrollback.length;
    if (screenIdx >= 0 && screenIdx < this.screen.length) {
      return this.screen[screenIdx];
    }
    return null;
  }

  /**
   * Returns the plain-text logical line currently containing the cursor, and whether
   * the cursor is sitting at the start of an empty fresh line (i.e. previous output ended with LF).
   */
  public getActiveCursorLine(): { text: string; isAtFreshLine: boolean } {
    const absCursor = this.getAbsoluteCursorRow();
    // Walk backward across wrapped rows to find the start of the active logical line
    let startAbs = absCursor;
    while (startAbs > this.droppedScrollback) {
      const row = this.getPhysicalRowByAbsolute(startAbs);
      if (row && row.wrapped) {
        startAbs--;
      } else {
        break;
      }
    }

    let combined = '';
    for (let r = startAbs; r <= absCursor; r++) {
      const row = this.getPhysicalRowByAbsolute(r);
      if (!row) continue;
      combined += rowToText(row, false, r === absCursor);
    }

    const isAtFreshLine = this.cursorCol === 0 && !this.pendingWrap && combined.trim() === '';
    return { text: combined, isAtFreshLine };
  }

  /**
   * Extracts clean logical lines from `startAbsRow` through the current end of output,
   * seamlessly rejoining soft-wrapped physical continuation rows into single logical lines.
   */
  public extractLogicalLinesSince(startAbsRow: number, opts: ExtractOptions = {}): string[] {
    const preserveColors = Boolean(opts.preserveColors);
    const minAbs = this.droppedScrollback;
    const totalEndAbs = this.droppedScrollback + this.scrollback.length + this.rows - 1;
    const fromAbs = Math.max(minAbs, Math.min(startAbsRow, totalEndAbs));

    // Find the last meaningful row (at least cursorRow, or any non-empty row below it)
    let lastAbs = this.getAbsoluteCursorRow();
    for (let r = totalEndAbs; r > lastAbs; r--) {
      const row = this.getPhysicalRowByAbsolute(r);
      if (row && !isRowVisuallyEmpty(row)) {
        lastAbs = r;
        break;
      }
    }
    // Trim trailing completely blank rows beyond output if cursor sits on a blank row after LF
    while (lastAbs > fromAbs) {
      const row = this.getPhysicalRowByAbsolute(lastAbs);
      if (row && isRowVisuallyEmpty(row)) {
        lastAbs--;
      } else {
        break;
      }
    }

    const logicalLines: string[] = [];
    let r = fromAbs;
    while (r <= lastAbs) {
      // Collect all physical rows belonging to this logical line
      const group: VtRow[] = [];
      const firstRow = this.getPhysicalRowByAbsolute(r);
      if (firstRow) {
        group.push(firstRow);
      }
      r++;
      while (r <= lastAbs) {
        const nextRow = this.getPhysicalRowByAbsolute(r);
        if (nextRow && nextRow.wrapped) {
          group.push(nextRow);
          r++;
        } else {
          break;
        }
      }

      if (group.length === 0) {
        logicalLines.push('');
        continue;
      }

      // Join wrapped rows without trimming interior trailing spaces; only trim the final row
      let line = '';
      for (let g = 0; g < group.length; g++) {
        const isLastInGroup = g === group.length - 1;
        line += rowToText(group[g], preserveColors, isLastInGroup);
      }
      // Clean adjacent redundant SGR resets at wrapped boundaries
      if (preserveColors && group.length > 1) {
        line = line.replace(/\x1b\[0m(\x1b\[[0-9;]*m)/g, '$1');
      }
      logicalLines.push(line);
    }

    return logicalLines;
  }
}
