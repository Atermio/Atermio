import * as ZmodemModule from 'zmodem.js';
import type {
  ZmodemDetection,
  ZmodemModuleShape,
  ZmodemReceiveOffer,
  ZmodemSentryInstance,
  ZmodemSession,
} from 'zmodem.js';
import { invoke } from '@tauri-apps/api/core';
import { ignoreNonFatal, reportNonFatalError } from './errorHandling';

const Zmodem: ZmodemModuleShape =
  (ZmodemModule as { default?: ZmodemModuleShape }).default || (ZmodemModule as unknown as ZmodemModuleShape);
if (typeof window !== 'undefined') {
  (window as Window & { Zmodem?: ZmodemModuleShape }).Zmodem = Zmodem;
}

export interface ZmodemTransferState {
  type: 'upload' | 'download';
  fileName: string;
  fileSize: number;
  transferredBytes: number;
  percentage: number;
  speed: string;
  status: 'transferring' | 'completed' | 'aborted' | 'error';
  savedPath?: string;
  error?: string;
  conptyCorrupted?: boolean;
}

export interface ZmodemTransferSummary {
  type: 'upload' | 'download';
  fileName: string;
  fileSize: number;
  savedPath?: string;
}

export function base64ToUint8Array(b64: string): Uint8Array {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function formatZmodemSpeed(bytes: number, elapsedSec: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0 || !Number.isFinite(elapsedSec) || elapsedSec <= 0) {
    return '0 KB/s';
  }
  const bps = bytes / Math.max(elapsedSec, 0.05);
  if (bps >= 1024 * 1024) {
    return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  return `${(bps / 1024).toFixed(1)} KB/s`;
}

export class ZmodemHandler {
  private ptyId: string;
  private sentry: ZmodemSentryInstance | null = null;
  private activeZSession: ZmodemSession | null = null;
  private onTerminalData: (data: Uint8Array) => void;
  private onStateChange: (state: ZmodemTransferState | null) => void;
  private onTransferComplete?: (summary: ZmodemTransferSummary) => void;
  private isAborted = false;
  private transferStartTime = 0;
  private lastBytes = 0;
  private lastTime = 0;
  private lastSpeed = '0 KB/s';

  constructor(
    ptyId: string,
    onTerminalData: (data: Uint8Array) => void,
    onStateChange: (state: ZmodemTransferState | null) => void,
    onTransferComplete?: (summary: ZmodemTransferSummary) => void
  ) {
    this.ptyId = ptyId;
    this.onTerminalData = onTerminalData;
    this.onStateChange = onStateChange;
    this.onTransferComplete = onTransferComplete;

    try {
      this.sentry = new Zmodem.Sentry({
        to_terminal: (octets: number[]) => {
          this.onTerminalData(new Uint8Array(octets));
        },
        sender: (octets: number[]) => {
          invoke('write_pty_raw', {
            id: this.ptyId,
            data: Array.from(octets),
          }).catch((err) => {
            console.error('[ZMODEM] Failed to write raw PTY:', err);
          });
        },
        on_detect: (detection: ZmodemDetection) => {
          this.handleDetection(detection);
        },
        on_retract: () => {
          this.activeZSession = null;
          this.releaseRawMode();
          this.onStateChange(null);
        },
      });
    } catch (err) {
      console.error('[ZMODEM] Failed to instantiate Zmodem.Sentry:', err);
    }
  }

  private releaseRawMode() {
    invoke('set_pty_raw_mode', { id: this.ptyId, enabled: false }).catch(ignoreNonFatal('zmodem'));
  }

  public consume(data: string | Uint8Array) {
    if (!this.sentry) return;
    try {
      if (typeof data === 'string') {
        // Detect Windows ConPTY UTF-16 corruption of 8-bit ZMODEM frames (U+FFFD inside frame)
        // when running inside Native Terminal so we fail fast with a clear guidance message
        // instead of hanging at 0% or dumping corrupted binary garbage.
        const hasReplacementChar = data.includes('\uFFFD');
        const looksLikeCorruptedZmodemFrame =
          hasReplacementChar &&
          (this.activeZSession !== null ||
            /\*(?:\x18)?[A-C].*\uFFFD/.test(data) ||
            /\*{2}(?:\x18)?B0[0-9a-fA-F]{12}/.test(data));
        if (looksLikeCorruptedZmodemFrame) {
          this.abort();
          this.onStateChange({
            type: this.activeZSession?.type === 'send' ? 'upload' : 'download',
            fileName: 'ZMODEM',
            fileSize: 0,
            transferredBytes: 0,
            percentage: 0,
            speed: '0 KB/s',
            status: 'error',
            conptyCorrupted: true,
          });
          setTimeout(() => {
            this.onStateChange(null);
          }, 6000);
          return;
        }

        // Fast regex fallback: if incoming text contains ZMODEM header (e.g. **B01... or **B00...)
        // where trailing 0x8a may have been replaced or corrupted by UTF-8 decoding
        const m = data.match(/\*{2}(?:\x18)?B0([01])([0-9a-fA-F]{12})/);
        if (m && !this.activeZSession) {
          const fullHex = 'B0' + m[1] + m[2];
          const bytes = [42, 42, 24]; // ** ZDLE
          for (let i = 0; i < fullHex.length; i++) {
            bytes.push(fullHex.charCodeAt(i));
          }
          bytes.push(13, 0x8a); // CR + LF (0x8a)
          this.sentry.consume(bytes);
          return;
        }

        const bytes = new TextEncoder().encode(data);
        this.sentry.consume(Array.from(bytes));
      } else {
        this.sentry.consume(Array.from(data));
      }
    } catch (err) {
      console.warn('[ZMODEM] Error consuming terminal data:', err);
    }
  }

  public abort() {
    this.isAborted = true;
    if (this.activeZSession) {
      try {
        this.activeZSession.abort();
      } catch (nonFatalErr) { reportNonFatalError('zmodem', nonFatalErr); }
      this.activeZSession = null;
    }
    // Standard ZMODEM protocol cancellation sequence:
    // 5 consecutive CAN (0x18) bytes followed by 10 backspaces (0x08)
    const canBytes = [0x18, 0x18, 0x18, 0x18, 0x18, 0x08, 0x08, 0x08, 0x08, 0x08];
    invoke('write_pty_raw', {
      id: this.ptyId,
      data: canBytes,
    }).catch(ignoreNonFatal('zmodem'));
    this.releaseRawMode();
    this.onStateChange(null);
  }

  private handleDetection(detection: ZmodemDetection) {
    let zsession: ZmodemSession;
    try {
      zsession = detection.confirm();
      this.activeZSession = zsession;
      this.isAborted = false;
    } catch (err) {
      console.error('[ZMODEM] Failed to confirm detection:', err);
      try {
        detection.deny();
      } catch (nonFatalErr) { reportNonFatalError('zmodem', nonFatalErr); }
      return;
    }

    // 1. Remote host ran `rz` / `rc`: Remote is waiting to receive files from us (upload)
    if (zsession.type === 'send') {
      (async () => {
        try {
          const localPath = await invoke<string | null>('pick_local_file_to_upload');
          if (!localPath || this.isAborted) {
            this.abort();
            return;
          }

          const fileName = localPath.split(/[/\\]/).pop() || 'upload.bin';
          const fileBytes = await invoke<number[]>('read_local_file_bytes', { path: localPath });
          const uint8 = new Uint8Array(fileBytes);

          this.transferStartTime = Date.now();
          this.lastBytes = 0;
          this.lastTime = this.transferStartTime;
          this.lastSpeed = '0 KB/s';

          this.onStateChange({
            type: 'upload',
            fileName,
            fileSize: uint8.length,
            transferredBytes: 0,
            percentage: 0,
            speed: '0 KB/s',
            status: 'transferring',
          });

          const xfer = await zsession.send_offer({
            name: fileName,
            size: uint8.length,
            mtime: new Date(),
            files_remaining: 1,
            bytes_remaining: uint8.length,
          });

          if (xfer && !this.isAborted) {
            const CHUNK_SIZE = 8192;
            let offset = 0;
            while (offset < uint8.length) {
              if (this.isAborted) break;
              const end = Math.min(offset + CHUNK_SIZE, uint8.length);
              const chunk = uint8.subarray(offset, end);
              await xfer.send(chunk);
              offset = end;

              const now = Date.now();
              const elapsedSec = (now - this.lastTime) / 1000;
              if (elapsedSec >= 0.25) {
                const bytesDiff = offset - this.lastBytes;
                this.lastSpeed = formatZmodemSpeed(bytesDiff, elapsedSec);
                this.lastBytes = offset;
                this.lastTime = now;
              } else {
                const totalElapsed = (now - this.transferStartTime) / 1000;
                this.lastSpeed = formatZmodemSpeed(offset, totalElapsed);
              }

              const pct = uint8.length > 0 ? Math.min(100, Math.round((offset / uint8.length) * 100)) : 100;
              this.onStateChange({
                type: 'upload',
                fileName,
                fileSize: uint8.length,
                transferredBytes: offset,
                percentage: pct,
                speed: this.lastSpeed,
                status: 'transferring',
              });
            }
            await xfer.end();
          }

          if (!this.isAborted) {
            const avgSpeed = formatZmodemSpeed(
              uint8.length,
              (Date.now() - this.transferStartTime) / 1000
            );
            await zsession.close();
            this.releaseRawMode();
            this.onTransferComplete?.({
              type: 'upload',
              fileName,
              fileSize: uint8.length,
            });
            this.onStateChange({
              type: 'upload',
              fileName,
              fileSize: uint8.length,
              transferredBytes: uint8.length,
              percentage: 100,
              speed: avgSpeed,
              status: 'completed',
            });
          }

          setTimeout(() => {
            this.activeZSession = null;
            this.onStateChange(null);
          }, 2000);
        } catch (uploadErr) {
          console.error('[ZMODEM] Upload error:', uploadErr);
          this.abort();
          this.onStateChange({
            type: 'upload',
            fileName: 'upload',
            fileSize: 0,
            transferredBytes: 0,
            percentage: 0,
            speed: '0 KB/s',
            status: 'error',
            error: String(uploadErr),
          });
          setTimeout(() => {
            this.activeZSession = null;
            this.onStateChange(null);
          }, 3000);
        }
      })();
    } else {
      // 2. Remote host ran `sz <file>` / `zc <file>`: Server is sending files to us (download)
      this.transferStartTime = Date.now();
      this.lastBytes = 0;
      this.lastTime = this.transferStartTime;
      this.lastSpeed = '0 KB/s';

      zsession.on('session_end', () => {
        this.releaseRawMode();
      });

      zsession.on('offer', async (xfer: ZmodemReceiveOffer) => {
        const details = xfer.get_details();
        const totalSize = details.size || 0;
        const fileName = details.name || 'downloaded_file';

        // Prompt user for save destination via native dialog
        let chosenFullPath: string | null = null;
        let customSaveDir: string | undefined = undefined;
        try {
          const chosenSavePath = await invoke<string | null>('pick_local_save_path', {
            defaultName: fileName,
            isDir: false,
          });
          if (chosenSavePath === null) {
            // User cancelled save dialog -> abort cleanly
            try {
              xfer.skip();
            } catch (nonFatalErr) { reportNonFatalError('zmodem', nonFatalErr); }
            this.abort();
            return;
          }
          if (chosenSavePath) {
            chosenFullPath = chosenSavePath;
            const sepIdx = Math.max(chosenSavePath.lastIndexOf('/'), chosenSavePath.lastIndexOf('\\'));
            if (sepIdx !== -1) {
              customSaveDir = chosenSavePath.substring(0, sepIdx);
            }
          }
        } catch (e) {
          console.warn('[ZMODEM] pick_local_save_path failed, using default directory:', e);
        }

        this.transferStartTime = Date.now();
        this.lastBytes = 0;
        this.lastTime = this.transferStartTime;
        this.lastSpeed = '0 KB/s';

        this.onStateChange({
          type: 'download',
          fileName,
          fileSize: totalSize,
          transferredBytes: 0,
          percentage: 0,
          speed: '0 KB/s',
          status: 'transferring',
        });

        const chunks: Uint8Array[] = [];

        xfer.on('input', (payload: number[]) => {
          chunks.push(new Uint8Array(payload));
          const transferred = xfer.get_offset();
          const pct = totalSize > 0 ? Math.min(100, Math.round((transferred / totalSize) * 100)) : 0;

          const now = Date.now();
          const elapsedSec = (now - this.lastTime) / 1000;
          if (elapsedSec >= 0.25) {
            const bytesDiff = transferred - this.lastBytes;
            this.lastSpeed = formatZmodemSpeed(bytesDiff, elapsedSec);
            this.lastBytes = transferred;
            this.lastTime = now;
          } else {
            const totalElapsed = (now - this.transferStartTime) / 1000;
            this.lastSpeed = formatZmodemSpeed(transferred, totalElapsed);
          }

          this.onStateChange({
            type: 'download',
            fileName,
            fileSize: totalSize,
            transferredBytes: transferred,
            percentage: pct,
            speed: this.lastSpeed,
            status: 'transferring',
          });
        });

        xfer.accept({ on_input: 'spool_array' }).then(async (spool: Uint8Array[]) => {
          const allChunks = spool || chunks;
          const totalLength = allChunks.reduce((acc, c) => acc + c.length, 0);
          const merged = new Uint8Array(totalLength);
          let offset = 0;
          for (const c of allChunks) {
            merged.set(c, offset);
            offset += c.length;
          }

          try {
            const savedPath = await invoke<string>('save_zmodem_file', {
              filename: fileName,
              data: Array.from(merged),
              targetDir: customSaveDir || null,
              fullPath: chosenFullPath,
            });
            const finalSize = totalSize || merged.length;
            const avgSpeed = formatZmodemSpeed(
              finalSize,
              (Date.now() - this.transferStartTime) / 1000
            );
            this.onTransferComplete?.({
              type: 'download',
              fileName,
              fileSize: finalSize,
              savedPath,
            });
            this.onStateChange({
              type: 'download',
              fileName,
              fileSize: finalSize,
              transferredBytes: finalSize,
              percentage: 100,
              speed: avgSpeed,
              status: 'completed',
              savedPath,
            });
          } catch (saveErr) {
            console.error('[ZMODEM] Failed to save downloaded file:', saveErr);
            this.onStateChange({
              type: 'download',
              fileName,
              fileSize: totalSize,
              transferredBytes: 0,
              percentage: 0,
              speed: '0 KB/s',
              status: 'error',
              error: String(saveErr),
            });
          }

          setTimeout(() => {
            this.activeZSession = null;
            this.releaseRawMode();
            this.onStateChange(null);
          }, 2500);
        });
      });

      zsession.start();
    }
  }
}
