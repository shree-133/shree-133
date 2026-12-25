// WebSocket client for the live analysis server, with reconnect.

export type WsHandler = (msg: any) => void;

export interface WsClientOptions {
  url: string;
  onMessage: WsHandler;
  onOpen?: () => void;
  onClose?: (ev: CloseEvent) => void;
  onError?: (message: string) => void;
}

export class WsClient {
  private ws: WebSocket | null = null;
  private opts: WsClientOptions;
  private closedByUser = false;
  private retryTimer: number | null = null;
  private retryCount = 0;
  connected = false;

  constructor(opts: WsClientOptions) {
    this.opts = opts;
  }

  connect(): void {
    this.closedByUser = false;
    this.open();
  }

  private open(): void {
    try {
      this.ws = new WebSocket(this.opts.url);
    } catch (err) {
      this.opts.onError?.(`Could not open WebSocket: ${String(err)}`);
      this.scheduleRetry();
      return;
    }
    this.ws.binaryType = 'arraybuffer';
    this.ws.onopen = () => {
      this.connected = true;
      this.retryCount = 0;
      this.opts.onOpen?.();
    };
    this.ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      try {
        this.opts.onMessage(JSON.parse(ev.data));
      } catch {
        /* ignore malformed frames */
      }
    };
    this.ws.onerror = () => {
      this.opts.onError?.('Analysis server connection error');
    };
    this.ws.onclose = (ev) => {
      this.connected = false;
      if (this.closedByUser) return;
      this.opts.onClose?.(ev);
      this.scheduleRetry();
    };
  }

  private scheduleRetry(): void {
    if (this.closedByUser || this.retryTimer !== null) return;
    this.retryCount++;
    const delay = Math.min(4000, 800 * this.retryCount);
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      if (!this.closedByUser) this.open();
    }, delay);
  }

  sendJson(obj: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }

  sendBinary(buf: ArrayBuffer): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(buf);
      return true;
    }
    return false;
  }

  close(): void {
    this.closedByUser = true;
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* already closed */
      }
      this.ws = null;
    }
    this.connected = false;
  }
}

export function wsUrl(path: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${window.location.host}${path}`;
}
