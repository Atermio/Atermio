declare module 'zmodem.js' {
  export interface ZmodemOfferDetails {
    name?: string;
    size?: number;
    mtime?: Date;
    files_remaining?: number;
    bytes_remaining?: number;
  }

  export interface ZmodemSendOffer {
    send(chunk: Uint8Array): Promise<void>;
    end(): Promise<void>;
  }

  export interface ZmodemReceiveOffer {
    get_details(): ZmodemOfferDetails;
    get_offset(): number;
    skip(): void;
    accept(opts?: Record<string, unknown>): Promise<Uint8Array[]>;
    on(event: 'input', handler: (payload: number[]) => void): void;
  }

  export interface ZmodemSession {
    type: 'send' | 'receive';
    abort(): void;
    close(): Promise<void>;
    start(): void;
    send_offer(details: ZmodemOfferDetails): Promise<ZmodemSendOffer | null>;
    on(event: 'offer', handler: (xfer: ZmodemReceiveOffer) => void | Promise<void>): void;
    on(event: 'session_end', handler: () => void): void;
  }

  export interface ZmodemDetection {
    confirm(): ZmodemSession;
    deny(): void;
  }

  export interface ZmodemSentryOptions {
    to_terminal: (octets: number[]) => void;
    sender: (octets: number[]) => void;
    on_detect: (detection: ZmodemDetection) => void;
    on_retract: () => void;
  }

  export interface ZmodemSentryInstance {
    consume(octets: number[]): void;
  }

  export interface ZmodemSentryConstructor {
    new (options: ZmodemSentryOptions): ZmodemSentryInstance;
  }

  export interface ZmodemModuleShape {
    Sentry: ZmodemSentryConstructor;
    Session?: unknown;
    Browser?: unknown;
    ZMLIB?: unknown;
  }

  const content: ZmodemModuleShape;
  export default content;
  export const Sentry: ZmodemSentryConstructor;
  export const Session: unknown;
  export const Browser: unknown;
  export const ZMLIB: unknown;
}

declare module 'zmodem.js/dist/zmodem.js' {
  import type { ZmodemModuleShape } from 'zmodem.js';
  const content: ZmodemModuleShape;
  export default content;
}
