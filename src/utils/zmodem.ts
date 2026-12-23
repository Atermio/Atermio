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
  error?: string;
}

export class ZmodemHandler {
  private ptyId: string;
  private sentry: ZmodemSentryInstance | null = null;
  private activeZSession: ZmodemSession | null = null;
  private onTerminalData: (data: Uint8Array) => void;
  private onStateChange: (state: ZmodemTransferState | null) => void;
  private isAborted = false;
  private lastBytes = 0;
  private lastTime = 0;

  constructor(
    ptyId: string,
    onTerminalData: (data: Uint8Array) => void,
    onStateChange: (state: ZmodemTransferState | null) => void
  ) {
    this.ptyId = ptyId;
    this.onTerminalData = onTerminalData;
    this.onStateChange = onStateChange;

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
          this.onStateChange(null);
        },
      });
    } catch (err) {
      console.error('[ZMODEM] Failed to instantiate Zmodem.Sentry:', err);
    }
  }

  public consume(data: string | Uint8Array) {
    if (!this.sentry) return;
    try {
      if (typeof data === 'string') {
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

          this.lastBytes = 0;
          this.lastTime = Date.now();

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
              let speed = '0 KB/s';
              if (elapsedSec >= 0.5) {
                const bytesDiff = offset - this.lastBytes;
                const kbps = (bytesDiff / elapsedSec / 1024).toFixed(1);
                speed = `${kbps} KB/s`;
                this.lastBytes = offset;
                this.lastTime = now;
              }

              const pct = uint8.length > 0 ? Math.min(100, Math.round((offset / uint8.length) * 100)) : 100;
              this.onStateChange({
                type: 'upload',
                fileName,
                fileSize: uint8.length,
                transferredBytes: offset,
                percentage: pct,
                speed,
                status: 'transferring',
              });
            }
            await xfer.end();
          }

          if (!this.isAborted) {
            this.onStateChange({
              type: 'upload',
              fileName,
              fileSize: uint8.length,
              transferredBytes: uint8.length,
              percentage: 100,
              speed: '0 KB/s',
              status: 'completed',
            });
            await zsession.close();
          }

          setTimeout(() => {
            this.activeZSession = null;
            this.onStateChange(null);
          }, 1500);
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
      this.lastBytes = 0;
      this.lastTime = Date.now();

      zsession.on('offer', async (xfer: ZmodemReceiveOffer) => {
        const details = xfer.get_details();
        const totalSize = details.size || 0;
        const fileName = details.name || 'downloaded_file';

        // Prompt user for save destination via native dialog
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
            const sepIdx = Math.max(chosenSavePath.lastIndexOf('/'), chosenSavePath.lastIndexOf('\\'));
            if (sepIdx !== -1) {
              customSaveDir = chosenSavePath.substring(0, sepIdx);
            }
          }
        } catch (e) {
          console.warn('[ZMODEM] pick_local_save_path failed, using default directory:', e);
        }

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
          let speed = '0 KB/s';
          if (elapsedSec >= 0.5) {
            const bytesDiff = transferred - this.lastBytes;
            const kbps = (bytesDiff / elapsedSec / 1024).toFixed(1);
            speed = `${kbps} KB/s`;
            this.lastBytes = transferred;
            this.lastTime = now;
          }

          this.onStateChange({
            type: 'download',
            fileName,
            fileSize: totalSize,
            transferredBytes: transferred,
            percentage: pct,
            speed,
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
            });
            console.log('[ZMODEM] File saved to:', savedPath);
            this.onStateChange({
              type: 'download',
              fileName,
              fileSize: totalSize,
              transferredBytes: totalSize,
              percentage: 100,
              speed: '0 KB/s',
              status: 'completed',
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
            this.onStateChange(null);
          }, 2500);
        });
      });

      zsession.start();
    }
  }
}
