import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { Duplex } from "node:stream";

/** Count/replay the bytes before the vendor SDK sees them. Its handler expects
 * a standard request event interface; repeatedly transcoding the body must
 * leave header fields and authentication material intact. */
export function createWebhookServer(handler: (req: any, res: ServerResponse) => unknown, maxBytes: number): Server {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('invalid webhook size limit');
  return createServer((req, res) => {
    new Capture(req, res, handler, maxBytes).start();
  });
}
class Capture {
  private chunks: Buffer[] = [];
  private bytes = 0;
  private finished = false;
  private reader?: Readable;
  private readonly onData = (data: Buffer | string): void => {
    if (this.finished) return;
    const buf = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data);
    this.bytes += buf.length;
    if (this.bytes > this.maxBytes) this.refuse(); else this.chunks.push(buf);
  };
  private readonly onEnd = (): void => {
    if (this.finished) return; this.finished = true; this.detach();
    const buf = Buffer.concat(this.chunks, this.bytes); this.chunks = [];
    let sent = false;
    this.reader = new Readable({ read() { if (!sent) { sent = true; this.push(buf); } else this.push(null); }, destroy(_, done) { done(null); } });
    const proxy: any = Object.create(this.req);
    Object.assign(proxy, { complete: false, url: this.req.url, method: this.req.method, headers: this.req.headers, rawHeaders: this.req.rawHeaders, socket: this.req.socket });
    for (const key of ['read', 'pipe', 'on', 'once', 'off', 'pause', 'resume', 'setEncoding', 'removeListener', 'destroy'] as const) {
      Object.defineProperty(proxy, key, { value: this.reader[key].bind(this.reader), configurable: true });
    }
    proxy.forEach = (callback: (...args: unknown[]) => void): void => {
      this.reader!.forEach(callback);
    };
    // Node's IncomingMessage async iterator is not delegated by binding only
    // .on etc. It otherwise reads the original, already-consumed request.
    Object.defineProperty(proxy, Symbol.asyncIterator, { value: () => this.reader![Symbol.asyncIterator](), configurable: true });
    Promise.resolve().then(() => this.handler(proxy, this.res)).catch(() => {
      if (!this.res.headersSent) this.res.statusCode = 500;
      if (!this.res.writableEnded) this.res.end('internal error');
    });
    this.res.once('close', () => this.reader?.destroy());
  };
  private readonly onAbort = (): void => {
    if (this.finished) return; this.finished = true; this.detach(); this.reader?.destroy();
    if (!this.res.headersSent) this.res.statusCode = 400;
    if (!this.res.writableEnded) this.res.end('incomplete body');
  };
  constructor(private readonly req: IncomingMessage, private readonly res: ServerResponse, private readonly handler: (req: any, res: ServerResponse) => unknown, private readonly maxBytes: number) {}
  start(): void {
    if (this.req.method !== 'POST') { this.refuse(405, 'method not allowed'); return; }
    const length = this.req.headers['content-length'], transfer = this.req.headers['transfer-encoding'];
    if (length !== undefined && length !== '0' && transfer !== undefined) { this.refuse(400, 'ambiguous body length'); return; }
    if (length !== undefined && (!/^(?:0|[1-9]\d*)$/.test(length) || !Number.isSafeInteger(Number(length)) || Number(length) > this.maxBytes)) { this.refuse(413); return; }
    this.req.on('data', this.onData); this.req.once('end', this.onEnd); this.req.once('aborted', this.onAbort); this.req.once('error', this.onAbort);
  }
  private detach(): void { this.req.off('data', this.onData); this.req.off('end', this.onEnd); this.req.off('aborted', this.onAbort); this.req.off('error', this.onAbort); }
  private refuse(code = 413, message = 'payload too large'): void {
    if (this.finished) return; this.finished = true; this.chunks = []; this.detach(); this.req.pause();
    if (!(this.res as any).headersSent) { this.res.statusCode = code; this.res.setHeader('Connection', 'close'); }
    if (!this.res.writableEnded) this.res.end(message);
    // Drain the unread body before closing the socket, bounded in time by the
    // server's request timeout. Response is already ended so no dispatch waits.
    this.req.resume();
    const socket = this.req.socket as Duplex & { readableLength?: number };
    void (async () => {
      const until = Date.now() + 500;
      while (this.req.readableLength > 0 && Date.now() < until) await delay(1);
      if (socket.readableLength && socket.readableLength > 0) socket.destroy();
    })();
  }
}
