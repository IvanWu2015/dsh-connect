/**
 * Minimal Telegram Bot API client built on the global `fetch` — long-polling
 * update intake, message send / edit / photo, file download, and inline
 * keyboards. Zero third-party HTTP dependency (Node ≥ 18 / ≥ 20).
 *
 * @module dsh-connect/channels/telegram/client
 */
import { constants as fsConstants, createWriteStream, mkdirSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";

const API_BASE = "https://api.telegram.org";
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

/** Raw Telegram update (subset of the full schema we use). */
export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramMessage {
  message_id: number;
  chat: { id: number; type: string; title?: string };
  from?: { id: number; is_bot?: boolean; first_name?: string; username?: string };
  text?: string;
  caption?: string;
  reply_to_message?: TelegramMessage;
  entities?: { type: string; offset: number; length: number }[];
  photo?: { file_id: string; file_unique_id: string; width: number; height: number }[];
  document?: { file_id: string; file_name?: string };
  voice?: { file_id: string };
  video?: { file_id: string };
  audio?: { file_id: string };
  sticker?: { file_id: string };
}

export interface TelegramCallbackQuery {
  id: string;
  from: { id: number; username?: string };
  message?: TelegramMessage;
  data?: string;
}

/** Options accepted by `sendMessage` (parse_mode, reply_markup, …). */
export interface SendMessageOptions {
  parse_mode?: "HTML" | "MarkdownV2";
  reply_to_message_id?: number;
  reply_markup?: unknown;
  disable_web_page_preview?: boolean;
}

export interface TelegramClientConfig {
  botToken: string;
  /** getUpdates polling timeout (seconds). Default 50. */
  pollingTimeoutSeconds?: number;
  /** getUpdates long-poll gap after an error. Default 3s. */
  retryDelayMs?: number;
  /** HTTP timeout for each API call (ms). Default 15s. */
  timeoutMs?: number;
  /** Optional base URL override (e.g. for a local Bot API server). */
  baseUrl?: string;
}

/** Normalized photo/file location after download. */
export interface DownloadedResource {
  path: string;
  kind: "image" | "file";
  error?: string;
}

export class TelegramClient {
  readonly config: TelegramClientConfig;
  private offset = 0;
  private readonly received = new Set<number>();

  constructor(config: TelegramClientConfig) {
    if (!config.botToken) throw new Error("connect-telegram: botToken is required");
    this.config = config;
  }

  private base(): string {
    return this.config.baseUrl ?? API_BASE;
  }

  private async call<T>(method: string, body?: Record<string, unknown>, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T> {
    const url = `${this.base()}/bot${this.config.botToken}/${method}`;
    const controller = new AbortController();
    const timeoutMs = opts?.timeoutMs ?? this.config.timeoutMs ?? 15_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let expired = (_error: Error): void => undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      expired = (error) => reject(error);
    });
    const timeout = setTimeout(() => {
      expired(new Error(`Telegram API ${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const forward = () => controller.abort(opts?.signal?.reason);
    const external = opts?.signal;
    const onExternalAbort = () => {
      clearTimeout(timer);
      clearTimeout(timeout);
      expired(new Error(`Telegram API ${method} cancelled: ${String(opts?.signal?.reason)}`));
    };
    if (external?.aborted) {
      clearTimeout(timeout);
      throw new Error(`Telegram API ${method} cancelled before the request`);
    }
    external?.addEventListener("abort", forward, { once: true });
    external?.addEventListener("abort", onExternalAbort, { once: true });
    try {
      const request = (async () => {
        const response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: body === undefined ? "{}" : JSON.stringify(body),
          signal: controller.signal,
        });
        const parsed = (await response.json()) as { ok: boolean; result?: T; description?: string; error_code?: number };
        if (!parsed.ok || parsed.result === undefined) {
          throw new Error(`Telegram API ${method}: ${parsed.description ?? `error ${parsed.error_code ?? "?"}`}`);
        }
        return parsed.result;
      })();
      request.catch(() => undefined);
      return await Promise.race([request, deadline]);
    } finally {
      clearTimeout(timer);
      clearTimeout(timeout);
      external?.removeEventListener("abort", forward);
      external?.removeEventListener("abort", onExternalAbort);
    }
  }

  /** Long-poll for new updates. Does NOT advance the offset — the caller confirms each update via {@link confirmOffset} after processing it, so a failure mid-batch never loses the remaining updates. */
  async pollUpdates(signal?: AbortSignal): Promise<TelegramUpdate[]> {
    // The generic per-call HTTP timeout (15s) must not kill a long poll:
    // give getUpdates a client-side timeout comfortably above the server-side
    // long-poll window (otherwise every idle poll is aborted at 15s and the
    // "50s long poll" degrades into short polling + sleep churn).
    const longPollMs = ((this.config.pollingTimeoutSeconds ?? 50) + 10) * 1000;
    return this.call<TelegramUpdate[]>(
      "getUpdates",
      {
        offset: this.getOffset(),
        timeout: this.config.pollingTimeoutSeconds ?? 50,
        allowed_updates: ["message", "callback_query"],
      },
      { timeoutMs: longPollMs, ...(signal === undefined ? {} : { signal }) },
    );
  }

  /** Advance the polling offset past `updateId` — call only after the update was fully handled. */
  confirmOffset(updateId: number): void {
    if (!Number.isSafeInteger(updateId) || updateId < 0) return;
    const current = this.getOffset();
    // A delayed acknowledgement for an already handled id must NOT consume the
    // next, still queued id. Only the endpoint of this poll can advance past
    // it (e.g. 10 acknowledged then 11, never 10→12 when 11 is queued).
    if (updateId < current) return;
    const next = updateId + 1;
    this.resumeOffset(next);
  }

  /** Restore an acknowledged cursor from the host's durable state. */
  resumeOffset(offset: number): void {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("invalid Telegram offset");
    this.confirmedOffset = offset;
    this.received.clear();
    this.syncOffsetMirror();
  }

  /** Only for operators explicitly choosing to discard pending history. */
  async resetOffset(): Promise<void> {
    if (this.confirmedOffset > 0) return;
    const result = await this.call<TelegramUpdate[]>("getUpdates", { offset: -1, timeout: 0 });
    if (result.length > 0) this.resumeOffset(result[result.length - 1].update_id + 1);
  }

  private confirmedOffset = 0;
  getOffset(): number { return this.confirmedOffset; }
  syncOffsetMirror(): number {
    const value = this.getOffset();
    Reflect.set(this, "offset", value);
    return value;
  }

  /** Fetch the bot's own identity (id + username) — used for @-mention / reply-to checks. */
  async getMe(): Promise<{ id: number; username?: string }> {
    return this.call<{ id: number; username?: string }>("getMe", {});
  }

  async sendMessage(chatId: number | string, text: string, opts: SendMessageOptions = {}, signal?: AbortSignal): Promise<TelegramMessage> {
    return this.call<TelegramMessage>("sendMessage", {
      chat_id: chatId,
      text,
      ...(opts.parse_mode === undefined ? {} : { parse_mode: opts.parse_mode }),
      ...(opts.reply_to_message_id === undefined ? {} : { reply_to_message_id: opts.reply_to_message_id }),
      ...(opts.reply_markup === undefined ? {} : { reply_markup: opts.reply_markup }),
      ...(opts.disable_web_page_preview === undefined ? {} : { disable_web_page_preview: opts.disable_web_page_preview }),
    }, signal === undefined ? undefined : { signal });
  }

  async editMessageText(chatId: number | string, messageId: number, text: string, opts: SendMessageOptions = {}, signal?: AbortSignal): Promise<unknown> {
    return this.call("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      ...(opts.parse_mode === undefined ? {} : { parse_mode: opts.parse_mode }),
      ...(opts.reply_markup === undefined ? {} : { reply_markup: opts.reply_markup }),
    }, signal === undefined ? undefined : { signal });
  }

  async sendPhoto(chatId: number | string, bytes: Buffer, filename = "photo", opts: SendMessageOptions = {}): Promise<TelegramMessage> {
    if (!Buffer.isBuffer(bytes)) throw new TypeError("Telegram sendPhoto requires file bytes");
    const blob = new Blob([new Uint8Array(bytes)]);
    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("photo", blob, sanitizeFileName(filename));
    if (opts.parse_mode !== undefined) form.append("parse_mode", opts.parse_mode);
    if (opts.reply_to_message_id !== undefined) form.append("reply_to_message_id", String(opts.reply_to_message_id));

    const url = `${this.base()}/bot${this.config.botToken}/sendPhoto`;
    const controller = new AbortController();
    const timeoutMs = this.config.timeoutMs ?? 15_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let deadlineTimer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      deadlineTimer = setTimeout(() => reject(new Error(`Telegram API sendPhoto timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    deadline.catch(() => undefined);
    try {
      const upload = (async () => {
        const response = await fetch(url, { method: "POST", body: form, signal: controller.signal });
        const parsed = (await response.json()) as { ok: boolean; result?: TelegramMessage; description?: string };
        if (!parsed.ok || parsed.result === undefined) {
          throw new Error(`Telegram API sendPhoto: ${parsed.description ?? "unknown error"}`);
        }
        return parsed.result;
      })();
      // A stalled fetch implementation may not settle on an upload abort.
      // Treat elapsed time as failure and keep a late rejection observed.
      upload.catch(() => undefined);
      return await Promise.race([upload, deadline]);
    } finally {
      clearTimeout(timer);
      clearTimeout(deadlineTimer);
    }
  }

  async sendDocument(chatId: number | string, bytes: Buffer, filename = "document", opts: SendMessageOptions = {}): Promise<TelegramMessage> {
    if (!Buffer.isBuffer(bytes)) throw new TypeError("Telegram sendDocument requires file bytes");
    const blob = new Blob([new Uint8Array(bytes)]);
    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("document", blob, sanitizeFileName(filename));
    if (opts.reply_to_message_id !== undefined) form.append("reply_to_message_id", String(opts.reply_to_message_id));

    const url = `${this.base()}/bot${this.config.botToken}/sendDocument`;
    const controller = new AbortController();
    const timeoutMs = this.config.timeoutMs ?? 15_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let deadlineTimer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      deadlineTimer = setTimeout(() => reject(new Error(`Telegram API sendDocument timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    deadline.catch(() => undefined);
    try {
      const upload = (async () => {
        const response = await fetch(url, { method: "POST", body: form, signal: controller.signal });
        const parsed = (await response.json()) as { ok: boolean; result?: TelegramMessage; description?: string };
        if (!parsed.ok || parsed.result === undefined) {
          throw new Error(`Telegram API sendDocument: ${parsed.description ?? "unknown error"}`);
        }
        return parsed.result;
      })();
      // A stalled fetch implementation may not settle on an upload abort.
      // Treat elapsed time as failure and keep a late rejection observed.
      upload.catch(() => undefined);
      return await Promise.race([upload, deadline]);
    } finally {
      clearTimeout(timer);
      clearTimeout(deadlineTimer);
    }
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<boolean> {
    return this.call<boolean>("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text === undefined ? {} : { text }),
    });
  }

  /** Download a file (photo / document / …) by file_id into a temp dir; returns the local path. */
  async deleteMessage(chatId: number | string, messageId: number): Promise<boolean> {
    return this.call<boolean>("deleteMessage", { chat_id: chatId, message_id: messageId });
  }

  async downloadFile(fileId: string, dir: string, fileName?: string): Promise<DownloadedResource> {
    const controller = new AbortController();
    const timeoutMs = this.config.timeoutMs ?? 30_000;
    const timeout = Symbol("download timeout");
    let timer: NodeJS.Timeout | undefined;
    let timeoutReached = false;
    let pendingBody: ReadableStream<Uint8Array> | null | undefined;
    const cancelBody = () => {
      const body = pendingBody;
      pendingBody = undefined;
      if (body != null) void body.cancel().catch(() => undefined);
    };
    controller.signal.addEventListener("abort", cancelBody, { once: true });
    const deadline = new Promise<typeof timeout>((resolve) => {
      timer = setTimeout(() => {
        timeoutReached = true;
        controller.abort(timeout);
        resolve(timeout);
      }, timeoutMs);
    });
    try {
      const file = await this.call<{ file_path?: string }>("getFile", { file_id: fileId });
      if (file.file_path === undefined) throw new Error("getFile returned no file_path");
      const url = `${this.base()}/file/bot${this.config.botToken}/${file.file_path}`;
      if (timeoutReached) throw new Error(`download timed out after ${timeoutMs}ms`);
      const response = await fetch(url, { signal: controller.signal });
      if (timeoutReached) { void response.body?.cancel().catch(() => undefined); throw new Error(`download timed out after ${timeoutMs}ms`); }
      const body = response.body;
      pendingBody = body;
      if (!response.ok) { cancelBody(); throw new Error(`download HTTP ${response.status}`); }
      const length = response.headers.get("content-length");
      if (length !== null && Number(length) > MAX_DOWNLOAD_BYTES) { cancelBody(); throw new Error(`download exceeds the ${MAX_DOWNLOAD_BYTES} bytes limit`); }
      if (body === null) throw new Error("download has no body");
      const source = body;
      // A native fetch abort signal doesn't necessarily cancel a body which
      // has already been delivered by fetch(). Bind cancellation explicitly.
      mkdirSync(dir, { recursive: true });
      const safeName = sanitizeFileName(fileName ?? "file");
      const dest = join(dir, `${randomUUID().slice(0, 8)}-${safeName}`);
      // Use the Node FileHandle as the stream's own handle on every supported
      // Node version. Passing its numeric fd with autoClose duplicates the
      // ownership and may close that fd before FileHandle.close on Windows.
      const output = await open(dest, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
      const writable = createWriteStream(dest, { fd: output, autoClose: true });
      let size = 0;
      async function* bounded() {
        for await (const chunk of source) {
          size += chunk.byteLength;
          if (size > MAX_DOWNLOAD_BYTES) throw new Error(`download exceeds the ${MAX_DOWNLOAD_BYTES} bytes limit`);
          yield chunk;
        }
      }
      try {
        const writing = pipeline(bounded, writable);
        // A fetch signal does not guarantee that a body already yielded by
        // fetch() will settle when a test stream or remote proxy stalls.
        // Time out the pipeline itself as well as the fetch request.
        const outcome = await Promise.race([
          writing.then(() => "complete", () => "failed"),
          deadline,
        ]);
        if (outcome === timeout) {
          // A proxy or test body can ignore the iterator's cancellation. Do
          // not make this timeout depend on the stalled writer settling.
          cancelBody();
          writable.destroy();
          await new Promise(resolve => setImmediate(resolve));
          await unlink(dest).catch(() => undefined);
          throw new Error(`download timed out after ${timeoutMs}ms`);
        }
        if (outcome === "failed") await writing;
      } catch (error) { await unlink(dest).catch(() => undefined); throw error; }
      return { path: dest, kind: "file" };
    } catch (error) {
      if (controller.signal.aborted) return { path: "", kind: "file", error: timeoutReached || controller.signal.reason === timeout ? `download timed out after ${timeoutMs}ms` : (error instanceof Error ? error.message : String(error)) };
      return { path: "", kind: "file", error: error instanceof Error ? error.message : String(error) };
    } finally {
      clearTimeout(timer);
      // An aborted transport may still resolve with response headers. Do not
      // let that late value continue into opening a file after the deadline.
      controller.signal.removeEventListener("abort", cancelBody);
    }
  }

  /** Convenience: download to the OS temp dir. */
  async downloadFileToTemp(fileId: string, fileName?: string): Promise<DownloadedResource> {
    const dir = join(tmpdir(), "dsh-connect-telegram");
    return this.downloadFile(fileId, dir, fileName);
  }
}

/** Image extensions Telegram renders inline via sendPhoto. */
const PHOTO_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

/** Pick the Bot API method for a local file (sendPhoto vs sendDocument). */
export function telegramFileMethod(filename: string): "sendPhoto" | "sendDocument" {
  const ext = extname(filename).toLowerCase();
  return PHOTO_EXTENSIONS.has(ext) ? "sendPhoto" : "sendDocument";
}

/** Strip path separators / control chars from a downloaded file's name. */
export function sanitizeFileName(name: string): string {
  const clean = name
    .split(/[\\/]/).at(-1)!
    .replace(/[:*?"<>|\u0000-\u001f]/g, "_")
    .trim()
    .slice(0, 200);
  return clean === "" ? "file" : clean;
}
