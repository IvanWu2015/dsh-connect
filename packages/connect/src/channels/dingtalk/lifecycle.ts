/** One socket owner for transport lifecycle. Initial connection failure rejects
 * its promise and schedules one reconnect. Errors after ready or during the
 * transport handshake are reported by the connector, which owns reconnect
 * policy, so the socket and policy never schedule competing retries. */
export interface Socket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
}
export interface SocketCallbacks {
  /** Called once the transport has opened and accepted its wire handshake. */
  open(socket: Socket): void;
  data(socket: Socket, data: string): void;
  /** Called once for a socket that is no longer usable. */
  lost(socket: Socket, error?: unknown, wasOpen?: boolean): void;
}
export class SocketAttempt {
  private socket?: Socket;
  private connecting?: Promise<void>;
  private disposed = false;
  private timer?: NodeJS.Timeout;
  private connectCallback?: (socket: Socket) => void;
  constructor(private readonly socketFactory: () => Socket, private readonly callbacks: SocketCallbacks, private readonly handshakeMs = 15_000) {}
  close(): void {
    this.disposed = true;
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
    const sock = this.socket; this.socket = undefined;
    if (sock !== undefined) { clearSocketHandlers(sock); try { sock.close(1000, 'bye'); } catch { /* already closed */ } }
  }
  get isOpen(): boolean { return !this.disposed && this.socket?.readyState === 1; }
  /** Try to connect; on failure the caller decides and schedules the next try. */
  open(onOpen: (socket: Socket) => void): Promise<void> {
    this.connectCallback = onOpen;
    if (this.disposed) return Promise.resolve();
    if (this.connecting !== undefined) return this.connecting;
    const opened = this.connect(onOpen);
    this.connecting = opened;
    void opened.finally(() => { if (this.connecting === opened) this.connecting = undefined; }).catch(() => {});
    return opened;
  }
  private connect(onOpen: (socket: Socket) => void): Promise<void> {
    const sock = (() => { try { return this.socketFactory(); } catch (error) { return Promise.reject(error); } })();
    if (sock instanceof Promise) return sock;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      this.socket = sock;
      const abandon = (error?: unknown, notifyPolicy = false): void => {
        if (this.socket !== sock) return;
        if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
        clearSocketHandlers(sock); this.socket = undefined;
        const prepare = this.connectCallback;
        if (notifyPolicy && prepare) {
          try { if (!this.disposed) this.callbacks.lost(sock, error, false); } catch { /* policy must still receive the close */ }
        }
        if (!settled) { settled = true; reject(error ?? new Error('connect-dingtalk: connection ended before ready')); }
        try { sock.close(); } catch { /* already closed */ }
      };
      // Native WebSocket timers are unreferenced so close can end a CLI process.
      this.timer = setTimeout(() => abandon(new Error('connect-dingtalk: WebSocket handshake timed out'), true), this.handshakeMs);
      this.timer.unref?.();
      sock.onopen = () => {
        if (this.socket !== sock || this.disposed) return;
        if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
        try {
          onOpen(sock); // May throw if STOMP CONNECT cannot be sent.
          if (this.socket !== sock || this.disposed) {
            if (!settled) { settled = true; reject(new Error('connect-dingtalk: connection ended while opening')); }
            return;
          }
          this.callbacks.open(sock);
          if (this.socket !== sock || this.disposed) {
            if (!settled) { settled = true; reject(new Error('connect-dingtalk: connection ended while opening')); }
            return;
          }
          settled = true; resolve();
        } catch (error) { if (this.socket === sock) abandon(error, true); else if (!settled) { settled = true; reject(error); } }
      };
      sock.onerror = event => abandon(event ?? new Error('connect-dingtalk: WebSocket error'), true);
      sock.onclose = event => {
        if (this.socket !== sock || this.disposed) return;
        const wasReady = settled && this.socket === sock;
        // On close after ready the socket is already gone; do not 'close' it again.
        if (wasReady) {
          this.timer = undefined; clearSocketHandlers(sock); this.socket = undefined;
          try { this.connectCallback?.(sock); } catch { /* lost() owns observation */ }
          try { this.callbacks.lost(sock, new Error('connect-dingtalk: closed the ready socket'), true); } catch { /* already detached */ }
          if (this.socket === sock && this.disposed) this.socket = undefined;
        }
        // The socket was opened and accepted before this close arrived.
        else abandon(new Error(`connect-dingtalk: closed before ready (${event?.code ?? 'unknown'})`));
      };
      sock.onmessage = event => {
        if (this.socket !== sock || this.disposed) return;
        try { this.callbacks.data(sock, Buffer.isBuffer(event?.data) ? event.data.toString('utf8') : String(event?.data ?? '')); }
        catch (error) { abandon(error, true); }
      };
    });
  }
}
function clearSocketHandlers(sock: Socket): void { sock.onopen = null; sock.onmessage = null; sock.onclose = null; sock.onerror = null; }
