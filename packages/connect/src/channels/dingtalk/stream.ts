/**
 * DingTalk stream-mode gateway client: STOMP over WebSocket, zero third-party
 * dependencies (Node ≥ 22 global `WebSocket`; older Node needs a polyfill —
 * the constructor is looked up lazily on `globalThis` so the module loads
 * fine on Node 20, it only fails at connect time).
 *
 * This file is the live network boundary: it is intentionally thin and every
 * protocol detail it depends on lives in the pure modules (stomp.ts,
 * message.ts) that carry the unit tests. Actual connectivity requires real
 * app credentials and an outbound connection to the DingTalk gateway, so it
 * cannot be exercised in CI here.
 * @module dsh-connect/channels/dingtalk/stream
 */
import { decodeFrames, encodeFrame, type StompFrame } from "./stomp.js";
import { SocketAttempt } from "./lifecycle.js";
import {
  buildConnectBody,
  INBOUND_DESTINATION,
  INBOUND_SUBSCRIPTION,
  REPLY_DESTINATION,
  type DingtalkBotMessage,
} from "./message.js";

/** Minimal structural subset of the WHATWG WebSocket we rely on. */
interface WebSocketLike {
  readyState: number;
  send(data: string | ArrayBufferLike): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export interface DingtalkStreamOptions {
  clientId: string;
  clientSecret: string;
  /** Gateway URL (default wss://api.dingtalk.com/connect). */
  url?: string;
  logger?: {
    info?: (...args: unknown[]) => void;
    warn?: (...args: unknown[]) => void;
    error?: (...args: unknown[]) => void;
  };
}

export const DEFAULT_STREAM_URL = "wss://api.dingtalk.com/connect";
/** STOMP heartbeat interval (client → gateway), ms. */
const HEARTBEAT_MS = 10_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

function lazyWebSocketCtor(): (new (url: string) => WebSocketLike) | undefined {
  return (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
}

/**
 * STOMP-over-WebSocket gateway client. Usage:
 * ```ts
 * const client = new DingtalkStreamClient({ clientId, clientSecret });
 * client.onInbound((raw) => console.log(raw.conversationId, raw.text?.content));
 * await client.connect();
 * await client.sendReply(msgId, buildTextReplyBody(msgId, "hi"));
 * ```
 */
export class DingtalkStreamClient {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly url: string;
  private readonly logger?: DingtalkStreamOptions["logger"];
  private ws?: WebSocketLike;
  private attempt?: SocketAttempt;
  private session: object = {};
  private rest = "";
  private heartbeat?: NodeJS.Timeout;
  private readonly reconnectTimer: { current?: NodeJS.Timeout; clear(): void } = { clear: () => { if (this.reconnectTimer.current !== undefined) { clearTimeout(this.reconnectTimer.current); this.reconnectTimer.current = undefined; } } };
  private backoffMs = RECONNECT_BASE_MS;
  private closedByUs = false;
  private messageHandler?: (raw: DingtalkBotMessage) => void | Promise<void>;

  constructor(options: DingtalkStreamOptions) {
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.url = options.url ?? DEFAULT_STREAM_URL;
    this.logger = options.logger;
  }

  /** Register the inbound-message handler (called for every gateway push). */
  onInbound(handler: (raw: DingtalkBotMessage) => void | Promise<void>): void {
    this.messageHandler = handler;
  }

  /** Open the socket, perform the STOMP handshake and subscribe. Reconnect-safe. */
  async connect(): Promise<void> {
    if (this.closedByUs) return;
    const Ctor = lazyWebSocketCtor();
    if (Ctor === undefined) {
      throw new Error("connect-dingtalk: WebSocket is not available on this runtime (Node ≥ 22 or a polyfill required)");
    }
    if (this.closedByUs) return;

    if (this.attempt === undefined) this.attempt = this.createAttempt(Ctor);
    if (this.closedByUs) return;
    const previous = this.ws;
    this.logger?.info?.(`connect-dingtalk: connecting to ${this.url}`);
    if (previous === undefined && this.attempt.isOpen) return;
    if (previous !== undefined) {
      this.stopHeartbeat(); this.ws = undefined; this.rest = ''; this.session = {};
      this.attempt.close(); // clear old handlers before opening its one replacement
      this.attempt = undefined;
      previous.close(1000, 'replace'); if (this.closedByUs) return;
      this.attempt = this.createAttempt(Ctor);
    }
    const pending = this.attempt;
    this.session = pending;
    try {
      await pending.open(socket => {
        if (this.closedByUs) throw new Error("connect-dingtalk: client closed");
        if (this.ws !== undefined && this.ws !== socket) throw new Error('connect-dingtalk: another socket opened during replacement');
        const ws = socket as WebSocketLike;
        this.session = ws; this.ws = ws; this.rest = '';
        this.onSocketOpen();
      });
    } catch (error) {
      if (this.session === pending) this.session = {};
      if (!this.closedByUs) {
        const failed = error instanceof Error ? error : new Error(String(error));
        this.logger?.warn?.(`connect-dingtalk: connection attempt failed: ${failed.message}`);
        this.scheduleReconnect();
      }
      throw error;
    }
  }

  private createAttempt(Ctor: new (url: string) => WebSocketLike): SocketAttempt {
    return new SocketAttempt(() => new Ctor(this.url), {
      data: (socket, data) => {
        const ws = socket as WebSocketLike;
        if (this.session !== ws || this.closedByUs || ws.readyState !== 1) return;
        try {
          const { frames, rest } = decodeFrames(this.rest + data);
          this.rest = rest;
          for (const frame of frames) {
            if (this.closedByUs || this.ws !== ws || ws.readyState !== 1) return;
            if (frame.command === 'CONNECTED') {
              // The transport acknowledgement defines readiness, not just the
              // TCP/WebSocket open callback when STOMP CONNECT may have failed.
              this.backoffMs = RECONNECT_BASE_MS;
            }
            this.handleFrame(frame);
          }
        } catch (error) {
          const reason = new Error('DingTalk transport read failed', { cause: error });
          this.onSocketFailure(ws, reason); throw reason;
        }
      },
      open: () => { /* readiness is established by the CONNECTED frame. */ },
      lost: (socket, error, wasOpen) => this.onSocketFailure(socket as WebSocketLike, error, wasOpen),
    });
  }

  /** Send a reply to an inbound message (SEND frame to the reply topic). */
  async sendReply(msgId: string, body: string): Promise<void> {
    const ws = this.ws;
    if (ws === undefined || ws.readyState !== 1 /* OPEN */) {
      throw new Error("connect-dingtalk: stream not connected");
    }
    ws.send(encodeFrame("SEND", { destination: REPLY_DESTINATION }, body));
  }

  /** Stop the client and cancel any scheduled reconnect. */
  close(): void {
    this.closedByUs = true;
    this.attempt?.close();
    this.session = {};
    this.reconnectTimer.clear();
    this.stopHeartbeat();
    this.ws?.close(1000, "bye");
    this.ws = undefined;
  }

  private onSocketOpen(): void {
    this.logger?.info?.("connect-dingtalk: socket open, sending CONNECT");
    this.sendFrame("CONNECT", {
      "accept-version": "1.2",
      host: "api.dingtalk.com",
      "heart-beat": `${HEARTBEAT_MS},${HEARTBEAT_MS}`,
    }, buildConnectBody(this.clientId, this.clientSecret));
  }

  private onSocketFailure(socket: WebSocketLike, error?: unknown, wasOpen = true): void {
    if (this.ws !== socket || this.closedByUs) return;
    this.stopHeartbeat();
    this.ws = undefined;
    this.session = {};
    this.rest = '';
    this.logger?.warn?.(`connect-dingtalk: socket transport failed: ${error instanceof Error ? error.message : String(error ?? 'closed')}`);
    if (wasOpen) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closedByUs || this.reconnectTimer.current !== undefined) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, RECONNECT_MAX_MS);
    const timer = setTimeout(() => {
      if (this.reconnectTimer.current !== timer) return;
      this.reconnectTimer.current = undefined;
      if (this.closedByUs) return;
      void this.connect().catch((error) => {
        // connect() owns failed-attempt retry. Do not arm a second timer here.
        this.logger?.error?.(`connect-dingtalk: reconnect attempt failed: ${String(error)}`);
      });
    }, delay);
    timer.unref?.();
    this.reconnectTimer.current = timer;
  }

  private handleFrame(frame: StompFrame): void {
    switch (frame.command) {
      case "CONNECTED": {
        this.logger?.info?.("connect-dingtalk: CONNECTED, subscribing");
        this.sendFrame("SUBSCRIBE", { id: INBOUND_SUBSCRIPTION, destination: INBOUND_DESTINATION });
        this.startHeartbeat();
        break;
      }
      case "MESSAGE": {
        if (this.messageHandler === undefined) break;
        try {
          const raw = JSON.parse(frame.body) as DingtalkBotMessage;
          void Promise.resolve(this.messageHandler(raw)).catch((error) => {
            this.logger?.warn?.(`connect-dingtalk: inbound handler failed: ${String(error)}`);
          });
        } catch (error) {
          this.logger?.warn?.(`connect-dingtalk: malformed gateway payload: ${String(error)}`);
        }
        break;
      }
      case "ERROR": {
        this.logger?.error?.(`connect-dingtalk: gateway ERROR: ${frame.body || frame.headers.message || "no detail"}`);
        break;
      }
      case "RECEIPT": {
        this.logger?.info?.("connect-dingtalk: gateway receipt received");
        break;
      }
      default:
        this.logger?.warn?.(`connect-dingtalk: unhandled STOMP frame ${frame.command}`);
    }
  }

  private sendFrame(command: string, headers: Record<string, string>, body = ""): void {
    const ws = this.ws;
    if (ws === undefined || ws.readyState !== 1) return;
    ws.send(encodeFrame(command, headers, body));
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      const ws = this.ws;
      if (ws !== undefined && ws.readyState === 1) ws.send("\n");
    }, HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== undefined) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
  }
}
