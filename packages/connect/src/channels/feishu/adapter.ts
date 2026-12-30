/**
 * Feishu transport over the official SDK's `createLarkChannel`. The SDK handles
 * WebSocket handshake, auto-reconnect, message normalization, @-mention policy,
 * streaming typewriter cards, and media — the adapter only maps DSH shapes.
 * @module dsh-connect/channels/feishu/adapter
 */
import { createLarkChannel, EventDispatcher, LoggerLevel, type CardActionEvent } from "@larksuiteoapi/node-sdk";
import { randomUUID } from "node:crypto";
import { type Server } from "node:http";
import { PassThrough } from "node:stream";
import { readdir, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { createWebhookServer } from "../../webhook-body.js";
import { verifyWebhookSignature } from "./webhook-auth.js";
import type {
  ChannelAdapter,
  ChoiceOption,
  ChoicePrompt,
  ChoiceResult,
  InboundMessage,
  OutboundTarget,
  SummaryCard,
} from "../../types.js";
import type { Language } from "../../i18n.js";
import { baseChatId, encodeChatKey } from "../../chat-key.js";
import { parseCommand } from "../../commands.js";
import {
  isChannelConnectionState,
  type ChannelConnectionStatus,
} from "../../settings/channel-status.js";
import { feishuMessages, type FeishuMessages } from "./i18n.js";

/** Zero-width / variation-selector chars that render at width 0. */
const ZERO_WIDTH = new Set([0x200b, 0x200c, 0x200d, 0xfe0e, 0xfe0f]);

/** Approximate rendered width: full-width (CJK/emoji) chars count 2, others 1. */
function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (ZERO_WIDTH.has(cp)) continue;
    w += cp > 0xff ? 2 : 1;
  }
  return w;
}

/** Pad every label with trailing spaces up to the same display width. */
export function padLabels(options: readonly ChoiceOption[]): ChoiceOption[] {
  const widths = options.map((o) => displayWidth(o.label));
  const max = Math.max(0, ...widths);
  // Cap the padding target so very long labels don't force wrapping everywhere.
  const target = Math.min(20, max);
  return options.map((o) => {
    const pad = Math.max(0, target - displayWidth(o.label));
    if (pad === 0) return o;
    // Full-width spaces (U+3000, 2 units) resist collapsing; a trailing
    // half-width space covers an odd leftover unit.
    const full = Math.floor(pad / 2);
    const half = pad % 2;
    return { ...o, label: o.label + "　".repeat(full) + (half ? " " : "") };
  });
}

/**
 * Render options as an equal-width button grid: 2 buttons per row via
 * `column_set` (two weighted columns), padding the last row with empty
 * columns so every row is a uniform 2-cell layout. Labels are padded to the
 * same display width so the buttons themselves render uniformly. Destructive
 * actions (labels starting with ❌) render as red danger buttons.
 */
export function buildButtonGrid(options: readonly ChoiceOption[], columnsPerRow: number = 2): unknown[] {
  // Narrowed per set, not per row: see `columnsForLabels`.
  const perRow = columnsForLabels(options, columnsPerRow);
  const padded = padLabels(options);
  const rows: unknown[] = [];
  for (let i = 0; i < padded.length; i += perRow) {
    const group = padded.slice(i, i + perRow);
    const columns = group.map((opt) => ({
      tag: "column",
      width: "weighted",
      weight: 1,
      vertical_align: "center",
      elements: [
        {
          tag: "button",
          text: { tag: "plain_text", content: opt.label },
          type: opt.label.startsWith("❌") ? "danger" : "default",
          value: { choice: opt.id },
        },
      ],
    }));
    while (columns.length < perRow) {
      columns.push({ tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [] });
    }
    rows.push({
      tag: "column_set",
      horizontal_spacing: "small",
      flex_mode: "none",
      columns,
    });
  }
  return rows;
}

/**
 * Render options as a single-select dropdown (`select_static`) inside an
 * `action` container. Selecting an entry fires the card action with
 * `action.tag === "select_static"` and the picked option id in `action.option`.
 */
export function buildSelectMenu(options: readonly ChoiceOption[], placeholder = "请选择", initial?: string): unknown[] {
  return [
    {
      tag: "action",
      actions: [
        {
          tag: "select_static",
          placeholder: { tag: "plain_text", content: placeholder },
          ...(initial === undefined ? {} : { initial_option: initial }),
          options: options.map((o) => ({ text: { tag: "plain_text", content: o.label }, value: o.id })),
        },
      ],
    },
  ];
}

/** Largest option count that still renders as a button grid in auto mode. */
const AUTO_DROPDOWN_THRESHOLD = 6;

/**
 * Extract the chosen option id from a card action. Buttons carry the id in
 * `action.value.choice`; a `select_static` dropdown delivers the picked
 * option's id in `action.option` (a string).
 */
function choiceIdOf(evt: CardActionEvent): string | undefined {
  if (evt.action.tag === "select_static" || evt.action.tag === "select_person") {
    return evt.action.option;
  }
  const value = evt.action.value as { choice?: string; revive?: string } | undefined;
  // The expired card's "tap to continue" button: not an answer, a request to show the
  // question again. It is decoded here so the tap travels the same path as a real choice and
  // the bridge can recognise it (see REVIVE_CHOICE).
  if (value?.revive !== undefined) return "revive";
  return value?.choice;
}

/**
 * Assemble the card elements for a choice prompt. When `sections` is given,
 * the options are split into titled groups — each with a bold section caption
 * and a divider before it — instead of one flat grid. Options not listed in
 * any section (typically the trailing exit/back buttons) are rendered after
 * the sections, separated by a divider.
 * 
 * @param prompt - The choice prompt to render
 * @param defaultColumns - Default number of columns per row (default: 2)
 */
export function buildChoiceElements(prompt: ChoicePrompt, defaultColumns: number = 2): unknown[] {
  const { options, sections } = prompt;
  // Dropdown mode: an option-heavy set renders as a single select (Feishu
  // `select_static`) so the card stays compact. `auto` picks dropdown when the
  // flat list is large; explicit `buttons` always uses the grid. Sections do
  // not apply to a dropdown (it is one flat select), so a grouped prompt
  // stays on buttons unless explicitly forced to dropdown.
  const render = prompt.render ?? "buttons";
  const dropdown =
    render === "dropdown" ||
    (render === "auto" && (sections === undefined || sections.length === 0) && options.length > AUTO_DROPDOWN_THRESHOLD);
  if (dropdown) return buildSelectMenu(options, undefined, prompt.initialOption);
  if (sections === undefined || sections.length === 0) return buildButtonGrid(options, defaultColumns);
  const byId = new Map(options.map((o) => [o.id, o]));
  const listed = new Set(sections.flatMap((s) => s.ids));
  const elements: unknown[] = [];
  let firstSection = true;
  for (const section of sections) {
    const group = section.ids.map((id) => byId.get(id)).filter((o): o is ChoiceOption => o !== undefined);
    if (group.length === 0) continue;
    if (!firstSection) elements.push({ tag: "hr" });
    firstSection = false;
    if (section.title !== undefined) {
      elements.push({ tag: "div", text: { tag: "lark_md", content: `**${section.title}**` } });
    }
    // Use section-specific columns if defined, otherwise use prompt default
    const sectionColumns = section.columnsPerRow ?? defaultColumns;
    elements.push(...buildButtonGrid(group, sectionColumns));
  }
  const rest = options.filter((o) => !listed.has(o.id));
  if (rest.length > 0) {
    elements.push({ tag: "hr" });
    elements.push(...buildButtonGrid(rest, defaultColumns));
  }
  return elements;
}

/**
 * Render a choice prompt as a Feishu interactive card.
 *
 * One element per FOOTER LINE, deliberately: a Feishu `note`/`plain_text` element renders
 * its content as a single run of text and does not honour newlines, so a multi-line footer
 * (`「点击按钮回答，或直接回复文字…」` + 「（可多选：…）」) collapsed onto one unreadable line.
 * Splitting is a rendering concern, so it lives here rather than in the bridge, which only
 * knows what the message should SAY. Blank trailing lines are dropped; a blank line in the
 * middle is kept as its own empty note so intentional spacing survives.
 */
export function buildChoiceCard(prompt: ChoicePrompt, columnsPerRow: number = 2): { header: unknown; elements: unknown[] } {
  const footerLines = prompt.footer === undefined
    ? []
    : prompt.footer.split(/\r?\n/).filter((line, index, all) => line.trim() !== "" || index < all.length - 1);
  return {
    header: { title: { tag: "plain_text", content: prompt.title }, template: "indigo" },
    elements: [
      ...(prompt.description === undefined
        ? []
        : [{ tag: "div", text: { tag: "plain_text", content: prompt.description } }]),
      ...buildChoiceElements(prompt, columnsPerRow),
      ...footerLines.map((line) => ({ tag: "note", elements: [{ tag: "plain_text", content: line }] })),
    ],
  };
}

/**
 * How many buttons fit on one row, given how wide their labels are.
 *
 * Every choice card used to be a fixed 2-column grid. That is right for short
 * labels (`/menu` items like 「状态」/「任务」) and wrong for a *question* whose
 * options are whole sentences — a 44-unit label in a half-width button does not
 * fit, and the renderer wraps and elides it, so the user is asked to choose
 * between options they cannot read. The measured failure was an option rendering
 * as its own truncated prefix, which reads as duplicated text rather than as one
 * label that was cut off.
 *
 * Full-width (one per row) whenever any label is too wide for a half-width
 * button, so a question with long options stays legible. Uniform across the set:
 * mixing row widths inside one card looks like a layout bug.
 */
const HALF_WIDTH_LABEL_BUDGET = 18;
function columnsForLabels(options: readonly ChoiceOption[], requested: number): number {
  if (requested <= 1) return 1;
  const widest = Math.max(0, ...options.map((o) => displayWidth(o.label)));
  return widest > HALF_WIDTH_LABEL_BUDGET ? 1 : requested;
}

/** Collect a Node.js readable stream into a single Buffer with a size cap and a hard timeout. */
function collectStream(stream: NodeJS.ReadableStream, maxBytes = 20 * 1024 * 1024, timeoutMs = 60_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    // Abort the stream on overflow/timeout. The SDK hands us a web
    // ReadableStream (no .destroy) — cancel it; Node streams also accept cancel
    // semantics via destroy.
    const abortStream = (): void => {
      const anyStream = stream as { destroy?: () => void; cancel?: () => Promise<unknown> };
      anyStream.destroy?.();
      const cancel = anyStream.cancel?.();
      if (cancel !== undefined) void cancel.catch(() => undefined);
    };
    const done = (value: Buffer): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const failed = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const timer = setTimeout(() => {
      abortStream();
      failed(new Error(`download timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    stream.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        abortStream();
        failed(new Error(`download exceeds the ${Math.round(maxBytes / 1024 / 1024)}MB limit`));
        return;
      }
      chunks.push(buf);
    });
    stream.on("end", () => done(Buffer.concat(chunks)));
    stream.on("error", (err: Error) => failed(err));
  });
}

/** Image extensions Feishu delivers as inline images; everything else is a file. */
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

/** Classify a local file name for the Feishu upload API (image vs stream file). */
export function classifyFeishuFile(filename: string): "image" | "file" {
  const ext = extname(filename).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext) ? "image" : "file";
}

/** Strip path separators / control chars from a downloaded file's name. */
export function sanitizeFileName(name: string): string {
  const clean = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .trim()
    .slice(0, 200);
  return clean === "" ? "file" : clean;
}

/**
 * Extract a human-readable error detail. Feishu business errors (missing
 * permission, invalid resource, …) arrive as HTTP 200/400 with the real
 * `{code, msg}` in the response body; prefer that over the axios fallback
 * message like "Request failed with status code 400" that hides the cause.
 */
export function extractErrorDetail(error: unknown): string {
  const raw = error as
    | { response?: { status?: number; data?: { code?: unknown; msg?: unknown; message?: unknown } } }
    | undefined;
  const body = raw?.response?.data;
  if (body !== undefined && (body.code !== undefined || body.msg !== undefined || body.message !== undefined)) {
    const status = raw?.response?.status;
    const detail = [body.code !== undefined ? `code=${String(body.code)}` : "", body.msg ?? body.message]
      .map((s) => String(s))
      .filter((s) => s !== "")
      .join(" ");
    return `HTTP ${status ?? "?"}${detail ? `（${detail}）` : ""}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export interface FeishuConfig {
  appId?: string;
  appSecret?: string;
  transport?: "websocket" | "webhook";
  verificationToken?: string;
  encryptKey?: string;
  /** HTTP port for `transport: "webhook"` (default 9000). */
  webhookPort?: number;
  /** HTTP path the Feishu event callback posts to (default "/"). */
  webhookPath?: string;
  /** Group messages must @-mention the bot (default true). */
  requireMention?: boolean;
  /** Single-chat policy (SDK values): open / allowlist / pair / disabled. */
  dmMode?: "open" | "allowlist" | "pair" | "disabled";
  /** Bind one DSH session per group thread instead of one per chat (default false). */
  threadIsolation?: boolean;
  /**
   * Allow the interactive one-click onboarding flow when no credentials are
   * configured (default true). Set `false` to never start it — the adapter then
   * just warns, which is what a supervisor-managed deployment wants.
   */
  onboarding?: boolean;
  /** User-facing message language: `zh` (default) or `en`. */
  language?: Language;
}

type LarkChannel = ReturnType<typeof createLarkChannel>;

interface NormalizedMsg {
  messageId: string;
  chatId: string;
  chatType: "p2p" | "group";
  senderId: string;
  content: string;
  resources?: { type: string; fileKey: string; fileName?: string }[];
}

interface PendingChoice {
  /** Operator and generation of a prompt for this card. */
  context?: { id?: string; senderKey?: string };
  resolve: (choice: string | undefined) => void;
  /**
   * The expiry timer, tagged onto the entry so a timer can prove it still
   * belongs to the live prompt before tearing the card down. Identity matters
   * because a card id is reused across every step of a menu: without the tag,
   * a retired step's timer would expire the step that replaced it.
   */
  timer: NodeJS.Timeout;
}

const CHOICE_TIMEOUT_MS = 60_000;

/**
 * How long a question card stays live before it collapses to the "tap to continue" notice.
 *
 * A module-level binding rather than a literal at the call site only so a test can shorten it:
 * the revive path is what stops a pending question becoming unreachable, and waiting a real
 * minute per assertion would make that path untestable.
 */
let choiceTimeoutMs = CHOICE_TIMEOUT_MS;

/** Test-only: shorten the choice expiry. Never called in production. */
export function setChoiceTimeoutForTests(ms: number): void {
  choiceTimeoutMs = ms;
}

/**
 * How long taps on a card stay swallowed after its prompt retired.
 *
 * Between an answer and the next render the card still shows buttons that are
 * no longer wired: `menu-controller` awaits the selection handler (which can
 * take a second — opening a panel, sending a message) before presenting the
 * next menu on the same card. A second tap in that window used to be reported
 * as "this action has expired", which is exactly wrong — the user was driving
 * a live menu. Absorbing it makes the redraw look like what it is.
 */
const CHOICE_ABSORB_MS = 5_000;

export class FeishuAdapter implements ChannelAdapter {
  readonly id = "feishu";
  private readonly channel: LarkChannel;
  private readonly pendingChoices = new Map<string, PendingChoice>();
  /** Chats in which this adapter owns or is presenting interactive cards. */
  private readonly cardChats = new Set<string>();
  private readonly choiceShutdowns = new Set<() => void>();
  /** Operator owner of a live prompt; follows the card as it is redrawn. */
  private readonly cardOwners = new Map<string, string>();
  private readonly pendingTimers = new Map<string, NodeJS.Timeout>();
  /** Keep a reviver's owner after its prompt retires until its expiry UI is
   * replaced, superseded or explicitly cleared. */
  private readonly reviveOwners = new Map<string, string>();
  /** Cards whose prompt just retired: their taps are mid-redraw noise, not staleness. */
  private readonly absorbingChoices = new Map<string, NodeJS.Timeout>();
  /**
   * Cards whose expired state showed a "tap to continue" button, keyed to the callback that
   * asks the bridge to present the question again.
   *
   * Expiry retires the prompt, so there is no `pendingChoices` entry to resolve when the user
   * taps — without this the tap would be reported as a stale action on a card that is
   * deliberately still offering a way back.
   */
  private readonly pendingRevives = new Map<string, () => void>();
  /**
   * Ask the bridge to show whatever question is live in a chat again.
   *
   * A card id is not a reliable handle: the prompt can be re-presented under another card, and
   * then a tap on the old card has no handler. The CHAT is reliable, so that is what this takes.
   * Returns false when nothing is waiting, which is the honest "this question is over".
   */
  representForChat?: (chatId: string, senderKey?: string) => boolean;
  /**
   * Read back one card the adapter sent: its header title and its option labels.
   *
   * Used to VERIFY an in-place update landed. A card id is only a handle — the message behind it
   * may have been replaced, recalled, or already rewritten as a summary, and Feishu may accept an
   * update on it anyway. This function does not throw: {@link updateInPlace} treats a rejection as
   * "cannot tell" and keeps the update, because re-sending on a failed read would post a second
   * card for a question the user already sees.
   *
   * Returns `undefined` when there is nothing to compare (no transport support here).
   */
  readCard?: (messageId: string) => Promise<{ title: string; labels: string[] } | undefined>;
  /** Cards whose stale-button tap was already noticed (dedupe, self-clearing). */
  private readonly staleNoticed = new Set<string>();
  private readonly staleTimers = new Set<NodeJS.Timeout>();
  private readonly t: FeishuMessages;
  private readonly transport: "websocket" | "webhook";
  private readonly webhookPort: number;
  private readonly webhookPath: string;
  private readonly verificationToken?: string;
  private readonly encryptKey?: string;
  private readonly threadIsolation: boolean;
  private server?: Server;
  private handler?: (msg: InboundMessage) => void | Promise<void>;

  constructor(
    config: FeishuConfig,
    private readonly logger?: { info?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void; error?: (...args: unknown[]) => void },
    private readonly isChatAllowed?: (channel: string, chatKey: string, senderKey: string, text?: string) => boolean,
  ) {
    const appId = config.appId ?? process.env.FEISHU_APP_ID;
    const appSecret = config.appSecret ?? process.env.FEISHU_APP_SECRET;
    if (!appId || !appSecret) {
      throw new Error("connect-feishu: appId and appSecret are required (config or FEISHU_APP_ID / FEISHU_APP_SECRET)");
    }
    this.t = feishuMessages(config.language ?? "zh");

    this.transport = config.transport ?? "websocket";
    this.webhookPort = config.webhookPort ?? 9000;
    this.webhookPath = config.webhookPath ?? "/";
    this.verificationToken = config.verificationToken ?? process.env.FEISHU_VERIFICATION_TOKEN;
    this.encryptKey = config.encryptKey ?? process.env.FEISHU_ENCRYPT_KEY;
    this.threadIsolation = config.threadIsolation ?? false;
    this.channel = createLarkChannel({
      appId,
      appSecret,
      transport: this.transport,
      ...(this.transport === "webhook"
        ? {
            webhook: {
              ...(config.verificationToken ? { verificationToken: config.verificationToken } : {}),
              ...(config.encryptKey ? { encryptKey: config.encryptKey } : {}),
            },
          }
        : {}),
      policy: {
        requireMention: config.requireMention ?? true,
        dmMode: config.dmMode ?? "open",
      },
      loggerLevel: LoggerLevel.info,
      // Card-button taps and messages arrive as DIFFERENT event types. The SDK
      // drops a card action it considers a duplicate (`seenCache`) or in-flight
      // (`lock`) in SILENCE, and a failure inside a card handler is swallowed
      // unless a logger is supplied. "Click does nothing at all" — no stale
      // notice, no acknowledgement — is exactly that silence, so give the SDK
      // our logger and turn on its debug lines: the next report then carries
      // `safety: drop duplicate action …` / `drop in-flight action …` instead of
      // nothing.
      logger: {
        trace: (...args: unknown[]) => logger?.info?.(`connect-feishu[sdk]: ${args.map(String).join(" ")}`),
        debug: (...args: unknown[]) => logger?.info?.(`connect-feishu[sdk]: ${args.map(String).join(" ")}`),
        info: (...args: unknown[]) => logger?.info?.(`connect-feishu[sdk]: ${args.map(String).join(" ")}`),
        warn: (...args: unknown[]) => logger?.warn?.(`connect-feishu[sdk]: ${args.map(String).join(" ")}`),
        error: (...args: unknown[]) => logger?.error?.(`connect-feishu[sdk]: ${args.map(String).join(" ")}`),
      },
    });
  }

  onInbound(handler: (msg: InboundMessage) => void | Promise<void>): void {
    this.handler = handler;
  }

  /**
   * The SDK's own view of the socket, which is the only honest source for
   * 「已连接」 — the runtime can say a channel started, not that it is up.
   *
   * `undefined` covers both "the transport holds no socket" (webhook mode) and
   * "the SDK has nothing to report yet"; the settings pane renders those as
   * `running`, i.e. what the runtime actually knows. A state the SDK adds later
   * is narrowed out rather than passed through, so an unrecognized string can
   * never reach the pane as an untranslated badge.
   */
  connectionStatus(): ChannelConnectionStatus | undefined {
    const status = this.channel.getConnectionStatus();
    if (status === undefined || !isChannelConnectionState(status.state)) return undefined;
    return { state: status.state, attempts: status.reconnectAttempts };
  }

  /** Resource types downloadable via `im.v1.messageResource.get`. Stickers are not supported by the Feishu API. */
  private static readonly DOWNLOADABLE_TYPES = new Set(["image", "file", "audio", "video"]);

  /** Download attached images / files into local temp dirs; return their paths (and any failures). */
  private async downloadResources(msg: NormalizedMsg): Promise<{
    images: string[];
    files: string[];
    imageError?: string;
    fileError?: string;
  }> {
    const resources = msg.resources?.filter((r) => FeishuAdapter.DOWNLOADABLE_TYPES.has(r.type)) ?? [];
    if (resources.length === 0) return { images: [], files: [] };
    const imagesDir = join(tmpdir(), "dsh-connect-images");
    const filesDir = join(tmpdir(), "dsh-connect-files");
    try {
      await mkdir(imagesDir, { recursive: true });
      await mkdir(filesDir, { recursive: true });
    } catch (error) {
      return { images: [], files: [], imageError: this.t.tempDirFailed(String(error)), fileError: this.t.tempDirFailed(String(error)) };
    }
    const images: string[] = [];
    const files: string[] = [];
    let imageFailed = 0;
    let fileFailed = 0;
    let firstImageError: string | undefined;
    let firstFileError: string | undefined;
    const localKey = `local-${randomUUID()}`;
    for (const r of resources) {
      const isImage = r.type === "image";
      const target = isImage ? images : files;
      try {
        const buf = await this.downloadMessageResource(msg.messageId, r.fileKey, r.type);
        const dir = isImage ? imagesDir : filesDir;
        const name = isImage
          ? `${localKey}-${r.fileKey.replace(/[^a-zA-Z0-9]/g, "_")}`
          : `${localKey}-${sanitizeFileName(r.fileName ?? `${r.type}-${r.fileKey}`)}`;
        const file = join(dir, name);
        await writeFile(file, buf);
        target.push(file);
      } catch (error) {
        const detail = extractErrorDetail(error);
        if (isImage) {
          imageFailed += 1;
          firstImageError ??= detail;
          this.logger?.warn?.(this.t.imageDownloadLog(r.fileKey, detail));
        } else {
          fileFailed += 1;
          firstFileError ??= detail;
          this.logger?.warn?.(this.t.fileDownloadLog(r.fileKey, detail));
        }
      }
    }
    const out: { images: string[]; files: string[]; imageError?: string; fileError?: string } = { images, files };
    if (images.length === 0 && imageFailed > 0) {
      // Keep the real Feishu error code/detail so the user can pinpoint the
      // actual missing permission instead of a generic hint.
      const detail = firstImageError === undefined ? "" : this.t.errorDetail(firstImageError.slice(0, 200));
      out.imageError = this.t.imageDownloadError(imageFailed, detail);
    }
    if (files.length === 0 && fileFailed > 0) {
      const detail = firstFileError === undefined ? "" : this.t.errorDetail(firstFileError.slice(0, 200));
      out.fileError = this.t.fileDownloadError(fileFailed, detail);
    }
    return out;
  }

  /**
   * Download a resource inside a user message.
   *
   * Note: do NOT use the SDK's `downloadResource(fileKey, type)` — it calls
   * `im.v1.image.get` / `im.v1.file.get` (download image / download file), and
   * per the Feishu docs those endpoints **can only download resources uploaded
   * by the bot itself**. Resources inside user-sent messages must be fetched
   * with "get resource file from message" `im.v1.messageResource.get` (with
   * message_id + type=image/file/audio/video), otherwise it returns HTTP 400.
   */
  private async downloadMessageResource(messageId: string, fileKey: string, type: string): Promise<Buffer> {
    const res = await this.channel.rawClient.im.v1.messageResource.get({
      path: { message_id: messageId, file_key: fileKey },
      params: { type },
    });
    return await collectStream(res.getReadableStream());
  }

  /**
   * Housekeeping for the per-channel temp dirs: remove downloads older than
   * 24h so a busy bot doesn't fill the OS temp partition. Best-effort — a
   * failure to clean is logged, never fatal.
   */
  private async cleanupTempDirs(): Promise<void> {
    const dirs = [join(tmpdir(), "dsh-connect-images"), join(tmpdir(), "dsh-connect-files")];
    const MAX_AGE_MS = 24 * 60 * 60 * 1000;
    const now = Date.now();
    for (const dir of dirs) {
      let entries: string[];
      try {
        entries = await readdir(dir);
      } catch {
        continue; // directory never created — nothing to clean
      }
      for (const entry of entries) {
        const p = join(dir, entry);
        try {
          const st = await stat(p);
          if (now - st.mtimeMs > MAX_AGE_MS) await rm(p, { force: true });
        } catch (error) {
          this.logger?.warn?.(`connect-feishu: temp cleanup failed for ${p}: ${String(error)}`);
        }
      }
    }
  }

  async start(): Promise<void> {
    // Sweep stale downloads once at startup (cheap, bounded by dir size).
    await this.cleanupTempDirs().catch(() => undefined);

    this.channel.on("message", async (msg: NormalizedMsg) => {
      // First-line diagnostic: if the Feishu app is subscribed to
      // im.message.receive_v1 this fires for every inbound message. Its absence
      // when the user sends a message means events aren't being delivered at all.
      this.logger?.info?.(`connect-feishu: received message chat=${msg.chatId} sender=${msg.senderId} type=${msg.chatType} len=${String(msg.content?.length ?? 0)}`);
      // Allowlist gate BEFORE downloading anything: rejected senders' files
      // never touch disk (the core re-checks later for the full policy).
      if (this.isChatAllowed !== undefined && !this.isChatAllowed("feishu", msg.chatId, msg.senderId, msg.content)) {
        this.logger?.warn?.(`connect-feishu: message from chat=${msg.chatId} sender=${msg.senderId} rejected by allowlist (skipped download)`);
        return;
      }
      // Guard the whole handling path: a throw here (download failure, adapter
      // error, or a throw from the core handler) must never become an unhandled
      // rejection — dsh web has no runtime fallback and the whole process would
      // exit mid-task.
      try {
      // Commands consume text only. In particular, team mode deliberately lets
      // an uninvited sender's `/join CODE` reach invite redemption — it must
      // not also cause that sender's attachments to be downloaded to disk.
      const dl = parseCommand(msg.content).kind === "message"
        ? await this.downloadResources(msg)
        : { images: [], files: [] } as { images: string[]; files: string[]; imageError?: string; fileError?: string };
      // With thread isolation, a message inside a group thread gets its own
      // chatKey (hence its own DSH session). The base chat id still drives the
      // allowlist gate above.
      const threadId = this.threadIsolation ? (msg as { root_id?: string }).root_id : undefined;
      // Keep the event identity stable across redelivery so the core's
      // duplicate guard can suppress a replayed message. Attachment files
      // already have a per-download unique temp name.
      // Events without native IDs must not get two identities: deliveryRef
      // routes the callback to the agent and msg.messageId is separately used
      // to download resources. Keep both stable per webhook event in the core.
      if (!msg.messageId) msg.messageId = `local-${randomUUID()}`;
      const deliveryRef = msg.messageId;
      await this.handler?.({
        channel: "feishu",
        chatKey: encodeChatKey(msg.chatId, threadId),
        chatType: msg.chatType,
        senderKey: msg.senderId,
        text: msg.content,
        replyRef: deliveryRef,
        ...(dl.images.length > 0 ? { images: dl.images } : {}),
        ...(dl.files.length > 0 ? { files: dl.files } : {}),
        ...(dl.imageError === undefined ? {} : { imageError: dl.imageError }),
        ...(dl.fileError === undefined ? {} : { fileError: dl.fileError }),
      });
      } catch (error) {
        this.logger?.error?.(`connect-feishu: message handling failed (chat=${msg.chatId} sender=${msg.senderId}): ${String(error)}`);
      }
    });

    this.channel.on("cardAction", (evt: CardActionEvent) => {
      // A callback's chat is part of the routing identity. Sender admission
      // alone must not let a valid user drive another chat's card or notices.
      if (!this.cardChats.has(evt.chatId)) return;
      // A live card does not make a removed member authorized. Re-check the
      // current channel policy on every tap, just as Telegram/DingTalk do;
      // ownership checks below still keep another valid member off this card.
      if (this.isChatAllowed !== undefined && !this.isChatAllowed("feishu", evt.chatId, evt.operator?.openId ?? "")) {
        this.logger?.warn?.(`connect-feishu: ignored card action from a sender no longer allowed (chat=${evt.chatId})`);
        return;
      }
      // A tap on the expired card's "tap to continue" button has no live prompt behind it:
      // expiry retired the listener on purpose, and the bridge is re-presenting on its own
      // schedule. Hand the revive straight to whoever is waiting on this card so the question
      // is drawn again immediately, instead of telling the user the action has expired.
      if (choiceIdOf(evt) === "revive") {
        const owner = this.pendingChoices.has(evt.messageId)
          ? this.cardOwners.get(evt.messageId) : this.reviveOwners.get(evt.messageId);
        if (owner !== undefined && evt.operator?.openId !== owner) {
          this.logger?.warn?.(`connect-feishu: ignored an owned card action from a non-owner (chat=${evt.chatId})`);
          return;
        }
        const revive = this.pendingRevives.get(evt.messageId);
        if (revive !== undefined) {
          revive();
          return;
        }
        // No handler for THIS card id — but the question may very well still be waiting under a
        // different card id. Reported live: tapping 「显示选项」 answered 「已经不在这里等待了」
        // while the desktop showed the agent waiting on that very question, and the task was
        // stuck for hours.
        //
        // So do not trust the id, trust the CHAT: ask the bridge to re-present whatever question
        // is live here. An expired card then costs nothing — the worst case is another redraw.
        if (this.representForChat?.(evt.chatId, evt.operator?.openId) === true) {
          return;
        }
        // Nothing is waiting in this chat, so the question really is over. Two causes for a card
        // still sitting there:
        //
        //   - the host restarted since the card was drawn, so the in-memory revive map is
        //     gone while the card in chat survives;
        //   - the question was already answered or cancelled, and the card is simply old.
        //
        // Saying nothing is the one response that leaves the user unable to tell which. So
        // answer, once per card: the tap was received, the question is no longer waiting here,
        // and what to send instead.
        if (!this.staleNoticed.has(evt.messageId)) {
          this.staleNoticed.add(evt.messageId);
          const timer = setTimeout(() => {
            this.staleNoticed.delete(evt.messageId);
            this.staleTimers.delete(timer);
          }, 30_000);
          this.staleTimers.add(timer);
          void this.sendText({ chatKey: evt.chatId, chatType: "p2p" }, this.t.reviveUnavailable).catch(() => undefined);
        }
        return;
      }
      const pending = this.pendingChoices.get(evt.messageId);
      if (pending === undefined) {
        // A tap landing while the card is mid-redraw (answered a moment ago, or
        // just expired) is noise, not staleness. Saying "this action has
        // expired" about a menu the user is actively driving is the worst of
        // the possible responses, so swallow it and let the redraw land.
        if (this.absorbingChoices.has(evt.messageId)) return;
        // Genuinely stale: the card's interaction is finished, cancelled, or
        // belongs to a card this adapter never issued. Tell the user rather
        // than silently ignoring the tap. Once per card, to avoid tap spam.
        const choice = choiceIdOf(evt);
        if (choice !== undefined && !this.staleNoticed.has(evt.messageId)) {
          this.staleNoticed.add(evt.messageId);
          const timer = setTimeout(() => {
            this.staleNoticed.delete(evt.messageId);
            this.staleTimers.delete(timer);
          }, 30_000);
          this.staleTimers.add(timer);
          void this.sendText({ chatKey: evt.chatId, chatType: "p2p" }, this.t.actionStale).catch(() => undefined);
        }
        // A tap whose button carries no `choice` value. Not ours to answer, but
        // silence here is indistinguishable from 「按钮点不动」 — the reported
        // symptom was exactly a card that accepted taps and did nothing. Leave a
        // trace that names the card and what the button actually sent, with the
        // value truncated (it is user-visible content, not a secret).
        const payload = JSON.stringify(evt.action?.value ?? evt.action ?? null);
        this.logger?.warn?.(
          `connect-feishu: ignored a button tap with no choice id on card ${evt.messageId} `
          + `(chat=${evt.chatId}); action=${payload.slice(0, 160)}`,
        );
        return;
      }
      const choice = choiceIdOf(evt);
      const pendingOwner = this.cardOwners.get(evt.messageId);
      if (pendingOwner !== undefined && evt.operator?.openId !== pendingOwner) {
        this.logger?.warn?.(`connect-feishu: ignored an owned card action from a non-owner (chat=${evt.chatId})`);
        return;
      }
      if (evt.operator?.openId === undefined && pendingOwner !== undefined) return;
      pending.resolve(choice);
    });

    this.channel.on("reject", (evt: unknown) => {
      // Log a compact reason — never the full event JSON (it carries message
      // content / sender PII).
      const e = evt as { reason?: unknown; code?: unknown; message?: unknown; msg?: { chatId?: string } } | undefined;
      const why = [e?.reason, e?.code, e?.message].map((v) => String(v)).filter((v) => v !== "" && v !== "undefined").join(" / ");
      const where = e?.msg?.chatId === undefined ? "" : ` chat=${e.msg.chatId}`;
      this.logger?.warn?.(`connect-feishu: inbound message rejected — ${why || "no detail"}${where}`);
    });

    this.channel.on("error", (err: unknown) => {
      this.logger?.error?.(`connect-feishu: inbound dispatcher error: ${String(err)}`);
    });

    await this.channel.connect();

    // Webhook transport: the SDK's doConnect only wires the dispatcher for WS;
    // for `transport: "webhook"` it expects the host to plug `channel.dispatcher`
    // into an HTTP handler. We host it here (URL verification is answered
    // automatically by the SDK's adaptDefault with autoChallenge).
    if (this.transport === "webhook") {
      // TS marks LarkChannel#dispatcher private even though it is public at
      // runtime; the SDK ships no exported type for it either.
      const dispatcher = (this.channel as unknown as { dispatcher: { decrypt?: (input: { encrypt: string }) => unknown; invoke: (data: Record<string, unknown>) => Promise<unknown> } }).dispatcher;
      this.server = createWebhookServer((req, res) => {
        // Authenticate the actual wire bytes before allowing any challenge or
        // dispatch to inspect the SDK-decoded envelope.
        void (async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          const raw = Buffer.concat(chunks);
          const path = new URL(req.url ?? "/", "http://localhost").pathname;
          if (path === this.webhookPath && !verifyWebhookSignature(req.headers, raw, this.verificationToken, this.encryptKey)) {
            res.statusCode = 401;
            res.setHeader("Connection", "close");
            res.end("invalid webhook signature");
            return;
          }
          // The adapter cap forwarded a live byte stream. Rebuild that stream
          // after authentication and hand the SDK the same one-pass interface.
          const stream = new PassThrough();
          const proxy: any = Object.create(req);
          Object.assign(proxy, {
            complete: false, url: req.url, method: req.method, headers: req.headers,
            rawHeaders: req.rawHeaders, socket: req.socket,
          });
          for (const key of ["read", "pipe", "on", "once", "pause", "resume", "setEncoding", "removeListener", "off", "destroy"] as const) {
            Object.defineProperty(proxy, key, { value: (stream as any)[key].bind(stream), configurable: true });
          }
          Object.defineProperty(proxy, Symbol.asyncIterator, { value: () => stream[Symbol.asyncIterator](), configurable: true });
          Object.defineProperty(proxy, "forEach", { value: (event: string, callback: (value?: unknown) => void): void => {
            if (!["data", "end", "error", "close"].includes(event)) return;
            stream.once(event, value => callback(value));
            if (event !== "error") stream.once("error", error => callback(error));
          }, configurable: true });
          res.once("close", () => stream.destroy());
          stream.end(raw);
          if (path !== this.webhookPath) {
            res.statusCode = 404;
            res.end();
            return;
          }
          let body: unknown;
          try { body = JSON.parse(raw.toString("utf8")); }
          catch { res.statusCode = 400; res.end("invalid JSON"); return; }
          if (typeof body !== "object" || body === null || Array.isArray(body)) {
            res.statusCode = 400; res.end("invalid event envelope"); return;
          }
          const envelope = body as { type?: unknown; challenge?: unknown; token?: unknown; encrypt?: unknown };
          const encrypt = typeof envelope.encrypt === "string" ? envelope.encrypt : undefined;
          const decrypt = (dispatcher as unknown as { requestHandle?: { aesCipher?: { decrypt?: (data: string) => string } } }).requestHandle?.aesCipher?.decrypt?.bind((dispatcher as unknown as { requestHandle: { aesCipher: unknown } }).requestHandle.aesCipher);
          if (Object.hasOwn(envelope, "encrypt") && (encrypt === undefined || !this.encryptKey || typeof decrypt !== "function")) {
            res.statusCode = 400; res.end("invalid encrypted event"); return;
          }
          let decoded: { type?: unknown; challenge?: unknown; token?: unknown };
          try {
            decoded = encrypt === undefined ? envelope : JSON.parse(decrypt!(encrypt)) as typeof decoded;
          } catch { res.statusCode = 400; res.end("invalid encrypted event"); return; }
          if (encrypt !== undefined && (typeof decoded !== "object" || decoded === null)) {
            res.statusCode = 400; res.end("invalid encrypted event"); return;
          }
          if (decoded.type === "url_verification") {
            if (typeof decoded.challenge !== "string") { res.statusCode = 400; res.end("invalid challenge"); return; }
            if (this.verificationToken !== undefined && decoded.token !== this.verificationToken) {
              res.statusCode = 401; res.end("invalid verification token"); return;
            }
            if (this.verificationToken === undefined && this.encryptKey === undefined) {
              res.statusCode = 401; res.end("missing webhook credentials"); return;
            }
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.end(JSON.stringify({ challenge: decoded.challenge })); return;
          }
          if (this.verificationToken !== undefined && decoded.token !== undefined && decoded.token !== this.verificationToken) {
            res.statusCode = 401; res.end("invalid verification token"); return;
          }
          // Dispatcher.invoke authenticates/decrypts the original signed event
          // again and handles acknowledgement, replay control and fan-out.
          // SDK authentication reads headers from the event object itself.
          // Pass verified wire fields, not the raw stream proxy; the SDK's own
          // verification still runs and dispatch acknowledges callbacks.
          const event = Object.assign(Object.create({ headers: req.headers }), body) as Record<string, unknown>;
          const response = await dispatcher.invoke(event);
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(JSON.stringify(response));
        })().catch((error: unknown) => {
          this.logger?.error?.(`connect-feishu: webhook dispatch failed: ${String(error)}`);
          if (!res.headersSent) {
            res.statusCode = 500;
            res.end("internal error");
          } else if (!res.writableEnded) res.end();
        });
      }, 2 * 1024 * 1024);
      await new Promise<void>((resolve, reject) => {
        this.server!.once("error", reject);
        this.server!.listen(this.webhookPort, () => {
          this.server!.removeListener("error", reject);
          resolve();
        });
      });
      this.logger?.warn?.(`connect-feishu: webhook transport listening on http://0.0.0.0:${this.webhookPort}${this.webhookPath === "/" ? "" : this.webhookPath}`);
    }
  }

  /**
   * Extra teardown owned by whoever constructed this adapter.
   *
   * The Feishu channel registers a process-level `unhandledRejection` net (see
   * `installProcessRejectionGuard`: the SDK's streaming-card throttle can reject
   * where no `try/catch` of ours can reach, and Node kills the host on those).
   * `stop()` is the moment that net must come off — a channel that was disabled
   * must not keep a listener on the host's process.
   */
  disposeExtra?: () => void;

  /** Shutdown retired the prompt; late sends may disarm their cards but cannot rebind callbacks. */
  private shuttingDown = false;
  private choiceAbort = new AbortController();

  async stop(): Promise<void> {
    // Take the process net down first: this adapter is going away, so its
    // transport failures must stop being absorbed.
    this.disposeExtra?.();
    this.disposeExtra = undefined;
    // Release the webhook listener first so no new callbacks arrive mid-teardown.
    const server = this.server;
    this.server = undefined;
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    // Retire choices before awaiting the transport; an in-flight first send
    // must also release its caller even if the SDK never settles disconnect.
    this.shuttingDown = true;
    this.choiceAbort.abort();
    for (const shutdown of this.choiceShutdowns) shutdown();
    this.choiceShutdowns.clear();
    // Cancel outstanding choice/stale timers so stop() doesn't leave handles
    // that fire after disconnect.
    for (const pending of this.pendingChoices.values()) {
      clearTimeout(pending.timer);
      // The callback has to deliver a messageId (from the bound-owner check),
      // not merely call the internal finish function. Otherwise the outer
      // Promise remains pending forever when shutdown retires a scoped card.
      pending.resolve(undefined);
    }
    this.pendingChoices.clear();
    this.cardOwners.clear();
    this.pendingTimers.clear();
    this.reviveOwners.clear();
    this.pendingRevives.clear();
    this.cardChats.clear();
    for (const timer of this.absorbingChoices.values()) clearTimeout(timer);
    this.absorbingChoices.clear();
    for (const timer of this.staleTimers) clearTimeout(timer);
    this.staleTimers.clear();
    this.staleNoticed.clear();
    await this.channel.disconnect();
  }

  /** Base chat id for outbound sends (strips any `:thread=` suffix). */
  private chatIdOf(chatKey: string): string {
    return baseChatId(chatKey);
  }

  async sendText(target: OutboundTarget, text: string): Promise<void> {
    await this.channel.send(
      this.chatIdOf(target.chatKey),
      { text },
      this.sendOpts(target),
    );
  }

  /** Post a text message and return its id, so a repeatable status line can be rewritten. */
  async sendTextWithId(target: OutboundTarget, text: string): Promise<{ messageId: string }> {
    const { messageId } = await this.channel.send(
      this.chatIdOf(target.chatKey),
      { text },
      this.sendOpts(target),
    );
    return { messageId };
  }

  /** Rewrite a text message this adapter posted. See {@link sendTextWithId}. */
  async updateText(messageId: string, text: string): Promise<void> {
    await this.channel.editMessage(messageId, text);
  }

  async sendCard(target: OutboundTarget, card: SummaryCard): Promise<void> {
    await this.channel.send(
      this.chatIdOf(target.chatKey),
      { markdown: card.markdown },
      this.sendOpts(target),
    );
  }

  /**
   * Post a card and return its id, so it can be rewritten in place later.
   *
   * Feishu can do this for any card it sent, which is what makes a live subtask list
   * possible: the plan is posted once and then edited as steps complete, instead of
   * the chat filling up with one bubble per update.
   */
  async sendCardWithId(target: OutboundTarget, card: SummaryCard): Promise<{ messageId: string }> {
    const { messageId } = await this.channel.send(
      this.chatIdOf(target.chatKey),
      { markdown: card.markdown },
      this.sendOpts(target),
    );
    return { messageId };
  }

  /** Rewrite a card this adapter posted. See {@link sendCardWithId}. */
  async updateCard(messageId: string, card: SummaryCard): Promise<void> {
    await this.channel.updateCard(messageId, { markdown: card.markdown });
  }

  async streamText(target: OutboundTarget, chunks: AsyncIterable<string>): Promise<void> {
    await this.channel.stream(
      this.chatIdOf(target.chatKey),
      {
        markdown: async (sink: { append(chunk: string): Promise<void> }) => {
          for await (const chunk of chunks) {
            await sink.append(chunk);
          }
        },
      },
      { ...(target.replyRef === undefined ? {} : { replyTo: target.replyRef }) },
    );
  }

  /**
   * Deliver file bytes to the chat. The SDK accepts Buffer sources directly:
   * fix the upload while reading into it once, instead of reopening by path.
   */
  async sendFile(target: OutboundTarget, data: Buffer, options?: { filename?: string }): Promise<void> {
    if (!Buffer.isBuffer(data)) throw new TypeError("Feishu sendFile requires file bytes");
    const filename = options?.filename ?? "file";
    const source = Buffer.from(data);
    if (classifyFeishuFile(filename) === "image") {
      await this.channel.send(this.chatIdOf(target.chatKey), { image: { source } }, this.sendOpts(target));
    } else {
      await this.channel.send(this.chatIdOf(target.chatKey), { file: { source, fileName: filename } }, this.sendOpts(target));
    }
  }

  /**
   * Build the send options shared by text/markdown deliveries: an optional
   * reply target and @-mentions (SDK renders `<at user_id=…>` prefixes for
   * both text and post messages, so group completion cards can nudge the
   * requester).
   */
  private sendOpts(target: OutboundTarget): { replyTo?: string; mentions?: { key: string; openId: string }[] } {
    return {
      ...(target.replyRef === undefined ? {} : { replyTo: target.replyRef }),
      ...(target.atUsers === undefined || target.atUsers.length === 0
        ? {}
        : { mentions: target.atUsers.map((id) => ({ key: id, openId: id })) }),
    };
  }

  /**
   * Swallow taps on `messageId` for a short grace window (self-clearing).
   * Called whenever a prompt retires while its card may still be on screen.
   */
  private absorbChoice(messageId: string): void {
    const prior = this.absorbingChoices.get(messageId);
    if (prior !== undefined) {
      clearTimeout(prior);
      this.staleTimers.delete(prior);
    }
    const timer = setTimeout(() => {
      this.absorbingChoices.delete(messageId);
      this.staleTimers.delete(timer);
    }, CHOICE_ABSORB_MS);
    this.absorbingChoices.set(messageId, timer);
    this.staleTimers.add(timer);
  }

  async promptChoice(
    target: OutboundTarget,
    prompt: ChoicePrompt,
    updateMessageId?: string,
    signal?: AbortSignal,
    onPresented?: (messageId: string) => void,
    context?: import("../../types.js").ChoiceContext,
  ): Promise<ChoiceResult> {
    // Register before the async send: a valid first tap may arrive while its
    // presentation response is still pending.
    this.cardChats.add(this.chatIdOf(target.chatKey));
    if (signal?.aborted === true || this.shuttingDown) {
      // Cancelled before anything went out: nothing to present, nothing to
      // await. The caller owns `updateMessageId` and will replace or close it.
      return { choice: undefined, messageId: updateMessageId ?? "" };
    }
    // The owner is the caller's prompt scope, never an arbitrary tap in a
    // shared chat. The legacy target fallback also covers callers with no scope.
    const ownerKey = context?.senderKey ?? prompt.ownerKey ?? (prompt.ownerScoped ? undefined : target.senderKey);
    const scopedPrompt = ownerKey === undefined ? prompt : { ...prompt, ownerKey };
    const promptContextId = context?.id;
    if (ownerKey !== undefined) this.cardChats.add(this.chatIdOf(target.chatKey));
    const columnsPerRow = scopedPrompt.columnsPerRow ?? 2;
    const card = buildChoiceCard(scopedPrompt, columnsPerRow);
    let boundId = updateMessageId ?? "";
    let resolvePending!: (r: ChoiceResult) => void;
    let pendingSettled = false;
    const pending = new Promise<ChoiceResult>((resolve) => {
      resolvePending = (result) => {
        if (pendingSettled) return;
        pendingSettled = true;
        resolve(result);
      };
    });

    if (updateMessageId === undefined) {
      // Settle on abort without waiting for the network. If the remote send
      // completes later, the card is still addressed to the caller (via
      // onPresented), but this cancelled prompt never registers as a listener.
      let settleDuringSend: (() => void) | undefined;
      const onSendAbort = (): void => settleDuringSend?.();
      signal?.addEventListener("abort", onSendAbort, { once: true });
      this.choiceAbort.signal.addEventListener("abort", onSendAbort, { once: true });
      try {
        const sending = this.channel.send(
          this.chatIdOf(target.chatKey),
          { card },
          { ...(target.replyRef === undefined ? {} : { replyTo: target.replyRef }) },
        );
        const abort = new Promise<void>((resolve) => { settleDuringSend = resolve; });
        let shutdown: () => void = () => undefined;
        const closed = new Promise<void>(resolve => { shutdown = () => resolve(); });
        this.choiceShutdowns.add(shutdown);
        const sent = await Promise.race([
          sending.then(result => ({ result })),
          abort.then(() => undefined),
          closed.then(() => undefined),
        ]).finally(() => { signal?.removeEventListener("abort", onSendAbort); this.choiceAbort.signal.removeEventListener("abort", onSendAbort); this.choiceShutdowns.delete(shutdown); });
        if (sent === undefined || (signal as AbortSignal | undefined)?.aborted === true) {
          void sending.then((result) => {
            if (result.messageId !== "") {
              onPresented?.(result.messageId);
              if (this.transport === "websocket") void this.channel.updateCard(result.messageId, {
                header: { title: { tag: "plain_text", content: this.t.menuExpired }, template: "grey" },
                elements: [{ tag: "div", text: { tag: "plain_text", content: this.t.menuExpiredHint } }],
              }).catch(() => undefined);
            }
          }, () => undefined);
          resolvePending({ choice: undefined, messageId: sent?.result.messageId ?? "" });
          return pending;
        }
        boundId = sent.result.messageId;
      } catch (error) {
        signal?.removeEventListener("abort", onSendAbort);
        throw error;
      }
    }
    if ((signal as AbortSignal | undefined)?.aborted === true) {
      if (boundId !== "") onPresented?.(boundId); // A reused card exists already, so the caller can close it.
      resolvePending({ choice: undefined, messageId: boundId });
      return pending;
    }

    // The card this prompt currently listens on. It moves if the in-place
    // update fails and the prompt has to be re-sent as a fresh card.

    /** Drop the live entry for `id` WITHOUT stopping the expiry timer. */
    const unbind = (id: string): void => {
      if (this.pendingChoices.delete(id)) this.absorbChoice(id);
    };

    /** Drop the live entry and stop its expiry — the prompt is over. */
    const retire = (id: string): void => {
      const live = this.pendingChoices.get(id);
      if (live === undefined) return;
      const owner = this.cardOwners.get(id);
      if (owner !== undefined) this.reviveOwners.set(id, owner);
      this.cardOwners.delete(id);
      if (this.pendingTimers.get(id) === live.timer) this.pendingTimers.delete(id);
      this.pendingChoices.delete(id);
      clearTimeout(live.timer);
      this.absorbChoice(id);
    };
    // Abandoning a delayed send must only remove a choice created by this
    // invocation. It must never clear the timer of an earlier prompt on the
    // same card (that timer would not have seen an update's replacement).
    const retireOwned = (id: string, ownTimer: NodeJS.Timeout): void => {
      const live = this.pendingChoices.get(id);
      if (live?.timer !== ownTimer) return;
      const owner = this.cardOwners.get(id);
      if (owner !== undefined) this.reviveOwners.set(id, owner);
      this.cardOwners.delete(id);
      if (this.pendingTimers.get(id) === ownTimer) this.pendingTimers.delete(id);
      this.pendingChoices.delete(id);
      clearTimeout(ownTimer);
      this.absorbChoice(id);
    };

    const finish = (choice: string | undefined, reportedId?: string): void => {
      const id = boundId;
      // A prior prompt's late tap, retry, abort or response is not allowed to
      // retire a newer prompt that has reused the same card id.
      const live = this.pendingChoices.get(id);
      if (live?.resolve !== finish) return;
      retire(id);
      // Answering or cancelling ends this prompt's scope once. The interaction
      // bridge uses this to retire a superseded card without affecting tabs.
      context?.onResolved?.(choice);
      if (reportedId !== undefined && reportedId !== id) onPresented?.(reportedId);
      resolvePending({ choice, messageId: reportedId ?? id });
    };

    let timedOut = false;
    let boundTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      // Only the prompt that is still live may expire the card. A menu reuses
      // its card id across steps, so without this check a retired step's timer
      // would tear down whichever prompt replaced it.
      if (this.pendingChoices.get(boundId)?.timer !== timer) return;
      const id = boundId;
      this.pendingRevives.delete(id);
      // The prompt is STILL WAITING, so the card must stay usable.
      //
      // The old expiry retired the listener and greyed the card out. On a real turn that left
      // the chat holding a dead card for five and a half hours while the agent waited on the
      // answer — the user was at the PC, watching 「思考中」, with no way to reply in chat and
      // nothing on screen saying why. The card was the only route to unblocking it.
      //
      // So the button becomes a revive: one tap re-arms the prompt. That satisfies the flood
      // complaint too — the card is not rewritten every minute; it becomes a single stable
      // "tap to continue" that costs nothing while nobody is there.
      const retiredOwner = this.reviveOwners.get(id) ?? this.cardOwners.get(id);
      retire(id);
      // Registered BEFORE the redraw, so the button works the moment it is visible.
      this.pendingRevives.set(id, () => {
        this.pendingRevives.delete(id);
        retire(id);
        // This promise has NOT been settled: expiry used to resolve it, which is why the old
        // revive silently did nothing — a promise resolves once, so the second call was a
        // no-op and the bridge never heard the tap. Expiry now leaves the promise pending and
        // only marks the card as sleeping, so this resolve is the first and only one.
        if (retiredOwner !== undefined) this.reviveOwners.set(id, retiredOwner);
        resolvePending({ choice: "revive", messageId: id });
      });
      void (async () => {
        await this.channel
          .updateCard(id, {
            header: { title: { tag: "plain_text", content: this.t.menuExpired }, template: "grey" },
            elements: [
              { tag: "note", elements: [{ tag: "plain_text", content: this.t.menuExpiredHint }] },
              {
                tag: "action",
                actions: [{
                  tag: "button",
                  text: { tag: "plain_text", content: this.t.menuReviveLabel },
                  type: "primary",
                  value: { revive: "1" },
                }],
              },
            ],
          })
          .catch(() => undefined);
        // Deliberately NOT resolved here.
        //
        // Resolving on expiry is what broke the revive button: the promise settled with
        // `undefined`, so the later resolve("revive") was a silent no-op — the exact
        // 「点击显示选项，没有任何反应」. Leaving it pending keeps the door open for the tap, and
        // the bridge already handles an unanswered question on its own schedule.
      })();
    }, choiceTimeoutMs);
    // Bind synchronously on the first usable card. A fresh send must not return
    // control to a reused card before installing its own listener. For updates,
    // the update call below moves the listener once its target has been chosen.

    /**
     * Install the tap listener on `id`. Registering BEFORE the async card
     * update is deliberate: rapid taps on the previous menu arrive while
     * updateCard is still in flight, and a tap with no live listener reads as
     * "this action has expired" — the menu appears to swallow it.
     */
    const bind = (id: string): PendingChoice => {
      boundId = id;
      if (this.shuttingDown) {
        // Do not leave stop() awaiting disconnect while this prompt's caller
        // is still waiting for an answer.
        resolvePending({ choice: undefined, messageId: id });
        // A late send cannot rearm a prompt after stop() has retired its map.
        this.cardOwners.delete(id);
        this.pendingTimers.delete(id);
        this.reviveOwners.delete(id);
        this.pendingRevives.delete(id);
        this.absorbChoice(id);
        void this.channel.updateCard(id, {
          header: { title: { tag: "plain_text", content: this.t.menuExpired }, template: "grey" },
          elements: [{ tag: "div", text: { tag: "plain_text", content: this.t.menuExpiredHint } }],
        }).catch(() => undefined);
        return { resolve: () => undefined, timer };
      }
      const previous = this.pendingChoices.get(id);
      // A quiet prompt keeps its old listener while an ordinary prompt may
      // reuse the same id after its update lands. Only the former inherits;
      // otherwise a new owner could inherit a previous participant's scope.
      const owner = scopedPrompt.ownerKey !== undefined
        ? String(scopedPrompt.ownerKey)
        : previous?.context?.id !== undefined ? previous.context.senderKey
          : previous === undefined && target.senderKey !== undefined ? String(target.senderKey) : undefined;
      if (previous === undefined || previous.timer !== timer) this.cardOwners.delete(id);
      if (owner !== undefined) {
        this.cardOwners.set(id, owner);
        this.reviveOwners.set(id, owner);
      } else {
        this.cardOwners.delete(id);
        this.reviveOwners.delete(id);
      }
      if (previous === undefined || previous.context?.id === undefined) this.pendingRevives.delete(id);
      if (previous === undefined || previous.timer !== timer) this.pendingTimers.set(id, timer);
      // Binding a fresh prompt must not cancel its TTL merely because the
      // adapter previously issued another card. Its own expiry releases the
      // card whose id it actually bound.
      boundTimer = timer;
      // This card is live again: cancel any absorber left over from the
      // previous step so the very next tap is taken, not swallowed.
      const absorbing = this.absorbingChoices.get(id);
      if (absorbing !== undefined) {
        clearTimeout(absorbing);
        this.absorbingChoices.delete(id);
        this.staleTimers.delete(absorbing);
      }
      let completed = false;
      const entry: PendingChoice = { resolve: () => undefined, timer, ...(owner === undefined ? {} : { context: { id: `${id}:${timer[Symbol.toPrimitive]()}`, senderKey: owner, ...(context?.onResolved === undefined ? {} : { onResolved: context.onResolved }) } }) };
      this.pendingTimers.set(id, timer);
      void pending.then(() => {
        if (completed) return;
        completed = true;
        if (this.pendingTimers.get(id) === timer) {
          this.pendingTimers.delete(id);
          this.cardOwners.delete(id);
        }
        if (this.reviveOwners.get(id) === owner) this.reviveOwners.delete(id);
      });
      // finish() is the single owner of settlement for taps, cancellation and
      // timers. A separate closure here made the outer abort path reject its
      // own live entry when a listener-side callback was used.
      entry.resolve = finish;
      // Each listener owns its own entry. Binding a later prompt to the same card
      // replaces the slot but does not cancel the previous entry's timer.
      this.pendingChoices.set(id, entry);
      return entry;
    };
    let bindingEntry: PendingChoice | undefined;
    const originalOwner = this.cardOwners.get(boundId);
    if (updateMessageId !== undefined && originalOwner !== undefined && scopedPrompt.ownerKey !== undefined && scopedPrompt.ownerKey !== originalOwner) {
      // A card being edited still belongs to its current presenter. Reject this
      // scope change before touching its listeners, without retiring the owner.
      const deferred = setTimeout(() => resolvePending({ choice: undefined, messageId: boundId }), 0);
      deferred.unref?.();
      return pending;
    }
    if (updateMessageId === undefined || prompt.quiet === true) bindingEntry = bind(boundId);
    // Report the id now, while the card is on screen and the choice is still pending.
    // The caller needs it to close the card after a *typed* answer, which settles the
    // question without this promise ever resolving.
    onPresented?.(boundId);
    // A caller that already gave up must not leave a listener behind: without this the
    // prompt stays registered forever when the bridge settled the question (a typed answer,
    // a cancellation) between the `signal.aborted` check at the top and this binding.
    // Re-read through a local so the narrowing done by the early return above does not apply.
    const cancelledEarly = (signal as AbortSignal | undefined)?.aborted === true;
    if (cancelledEarly) {
      finish(undefined);
      return pending;
    }

    if (signal !== undefined) {
      // The caller cancelled the question (the agent moved on): retire the
      // prompt, leave the card for the caller to replace or close.
      const onAbort = (): void => finish(undefined);
      signal.addEventListener("abort", onAbort, { once: true });
      void pending.then(() => signal.removeEventListener("abort", onAbort));
    }

    if (updateMessageId !== undefined && prompt.quiet === true) {
      // Quiet round: the listener is already bound above (line ~888), which is the part that
      // matters — a returning user's tap must be heard. Only the repaint is skipped, so a
      // question nobody is answering stops rewriting its card every minute without becoming
      // untouchable. This is the whole point of the split: "do not redraw" and "do not
      // listen" are different, and conflating them left the card dead on return.
      return pending;
    }
    if (updateMessageId !== undefined) {
      const beforeUpdate = bindingEntry;
      const updateTimer = timer;
      // Reuse the existing card when possible so a menu chain stays on one card.
      //
      // Never trust the id we were HANDED: a close retried by the outbound-retry wrapper, a card
      // redrawn from a replayed tap, or a quiet round whose card was replaced can all hand this
      // a stale id, and `updateCard` on a card that no longer exists fails — which drops through
      // to the "send a fresh card" path and posts a SECOND question card. That is the visible
      // failure users report as 「最后又出来一个问题卡」. So the in-place update is attempted
      // while verifying it landed: the card is read back and must show THIS prompt's title and
      // options. Anything else — a failed update, a replaced card, a card that now shows a
      // different question — falls back to re-sending, which is the only path that is honest.
      const targetId = bindingEntry !== undefined ? boundId : updateMessageId;
      const landed = await this.updateInPlace(targetId, card, scopedPrompt).catch((error: unknown) => {
        this.logger?.warn?.(`connect-feishu: menu card update failed (${String(error)}); sending a fresh card`);
        return false;
      });
      // The card was rewritten in place: the tap listener bound above already covers it, so
      // nothing else to do. Unbinding here would disarm the card the user is looking at.
      if (landed) {
        if (beforeUpdate !== undefined && beforeUpdate.timer !== updateTimer) {
          // A quiet replacement may have been presented while the update
          // was in flight. Do not overwrite it with the request we started
          // from. If it belongs to another owner, admit no tap here.
          if (beforeUpdate.context?.senderKey !== undefined && prompt.ownerKey !== beforeUpdate.context.senderKey) {
            unbind(targetId);
            const buffered = setTimeout(() => resolvePending({ choice: undefined, messageId: targetId }), 0);
            buffered.unref?.();
          }
          return pending;
        }
        void this.channel.updateCard(targetId, {
          header: { title: { tag: "plain_text", content: this.t.menuExpired }, template: "grey" },
          elements: [{ tag: "div", text: { tag: "plain_text", content: this.t.menuExpired } }],
        }).catch(() => undefined);
        bindingEntry = bind(targetId);
        return pending;
      }
      // The previous card could not be rewritten. It can no longer be the target of anything —
      // `onPresented` moves the caller to the fresh card — which makes leaving it live a trap
      // rather than a harmless leftover. So the abandoned card is disarmed explicitly.
      // Best-effort: the fresh card is the one that matters and must not be blocked by this.
      void this.channel
        .updateCard(targetId, {
          header: { title: { tag: "plain_text", content: this.t.menuExpired }, template: "grey" },
          elements: [{ tag: "div", text: { tag: "plain_text", content: this.t.menuExpiredHint } }],
        })
        .catch(() => undefined);
      // The expiry timer must survive, since the fresh card inherits it.
      const previousBinding = bindingEntry !== undefined ? targetId : undefined;
      let sendMayBeAbandoned = false;
      try {
        if (previousBinding !== undefined) {
          // A cleared retry may still run on the same physical card. Disarm
          // the previous prompt locally, but do not cancel its timer here.
          unbind(previousBinding);
          // Record that this invocation can be timed out while its send is
          // in flight. If it is replayed it must not bind another listener.
          bindingEntry = undefined;
          sendMayBeAbandoned = true;
        }
        else {
          void this.channel
            .updateCard(updateMessageId, {
              header: { title: { tag: "plain_text", content: this.t.menuExpired }, template: "grey" },
              elements: [{ tag: "div", text: { tag: "plain_text", content: this.t.menuExpiredHint } }],
            })
            .catch(() => undefined);
        }
        const sent = await this.channel.send(this.chatIdOf(target.chatKey), { card }, { ...(target.replyRef === undefined ? {} : { replyTo: target.replyRef }) });
        if ((signal as AbortSignal | undefined)?.aborted === true || timedOut || (sendMayBeAbandoned && boundTimer !== timer)) {
          if (sent.messageId !== "") onPresented?.(sent.messageId);
          // Cancel only a discarded fresh send's own listener and timer. An
          // older entry on this card belongs to a different sending attempt.
          if (bindingEntry === undefined && this.pendingChoices.get(boundId)?.timer === timer) {
            retireOwned(boundId, timer);
          }
          finish(undefined, sent.messageId);
          return pending;
        }
        bindingEntry = bind(sent.messageId);
        // The card moved, so the id the caller holds is now stale — report the one
        // that is actually on screen, or a later close would target the dead card.
        onPresented?.(sent.messageId);
      } catch (sendError) {
        this.logger?.warn?.(`connect-feishu: fresh menu card send failed (${String(sendError)})`);
        // Nothing rendered: keep listening on the original card.
        bindingEntry = bind(targetId);
      }
    }
    return pending;
  }

  /**
   * Rewrite an existing card in place, and VERIFY that it now shows `prompt`.
   *
   * A card id is only a handle, not a promise: the card behind it may have been replaced (a
   * previous fallback sent a fresh one), already rewritten as a summary, or recalled. Feishu
   * accepts `updateCard` on some of those without erroring, so a successful call proves nothing
   * about what the user is looking at. Reading the card back and comparing its title and option
   * labels is the only evidence that the in-place path actually landed.
   *
   * @returns true when the card now shows this prompt; false when the caller must re-send.
   * @throws when the update itself is refused (a missing or recalled card).
   */
  private async updateInPlace(
    messageId: string,
    card: { header: unknown; elements: unknown[] },
    prompt: ChoicePrompt,
  ): Promise<boolean> {
    await this.channel.updateCard(messageId, card);
    const read = this.readCard;
    if (read === undefined) return true;
    let shown: { title: string; labels: string[] } | undefined;
    try {
      shown = await read(messageId);
    } catch (error: unknown) {
      this.logger?.warn?.(`connect-feishu: could not read card ${messageId} back (${String(error)}); keeping the update`);
      return true;
    }
    if (shown === undefined) return true;
    // Compare the entire displayed choice row. The raw read-back may contain the
    // unpadded option names, while a button grid layout pads its captions.
    const labels = Array.isArray(shown.labels) && shown.labels.every(label => typeof label === "string")
      ? shown.labels.map(label => label.trim())
      : undefined;
    // Compare the actual requested captions (trimmed), not padded/truncated
    // visual button text: read-back exposes title + every full option label.
    const expected = prompt.options.map(option => option.label.trim());
    const matches = shown.title === prompt.title
      && labels !== undefined
      && labels.length === expected.length
      && labels.every((label, index) => label === expected[index]);
    if (!matches) {
      this.logger?.warn?.(
        `connect-feishu: card ${messageId} still shows ${JSON.stringify(shown)} after the update; re-sending ${JSON.stringify(prompt.title)}`,
      );
    }
    return matches;
  }

  async closeMenu(messageId: string, summary: string): Promise<void> {    // Retire and absorb BEFORE the redraw, for the same reason `promptChoice` binds
    // its listener before updating: a tap that lands while `updateCard` is still in
    // flight would otherwise find no pending choice and no absorber, fall through to
    // the "genuinely stale" branch, and post 「此操作已失效」 about a card the user
    // had just answered correctly. That is what produced the stale notice arriving
    // *after* 「已收到你的回答」.
    const live = this.pendingChoices.get(messageId);
    if (live !== undefined) {
      this.pendingChoices.delete(messageId);
      clearTimeout(live.timer);
    }
    this.absorbChoice(messageId);
    // Reported live: the card kept its buttons after the answer, so the user was left
    // looking at a control that had already been used. The redraw is what removes them,
    // and it was failing silently — `await` inside a `.catch(() => undefined)` means the
    // one symptom the user sees and the one line that would explain it were never
    // connected. A close that cannot redraw now says so in the log.
    // The failure must PROPAGATE. This call used to end in `.catch(() => undefined)`,
    // which looked defensive and was in fact the defect: it made `closeMenu` unable to
    // fail, and the service wraps this very method in `retry()` — so a transient redraw
    // failure was swallowed on the first attempt and never retried, leaving the buttons on
    // screen with nothing in the log. Throwing here is what re-arms that retry.
    try {
      await this.channel.updateCard(messageId, {
        header: { title: { tag: "plain_text", content: this.t.doneHeader }, template: "green" },
        elements: [{ tag: "div", text: { tag: "plain_text", content: summary } }],
      });
    } catch (error) {
      // The redraw failed. Two things have to happen at once, and they are not in conflict:
      //
      //  - the card is removed, because leaving it alone leaves live buttons on a settled
      //    question — the user taps one, nothing happens, and it reads as the bot ignoring
      //    them. This is the guarantee, and it does not depend on why the redraw failed;
      //
      //  - the failure still propagates, so the service-layer retry gets its chance and a
      //    transient refusal does not cost the user the summary.
      //
      // Reported repeatedly as 「已经提示收到回答的，能不能主动关闭按钮的菜单选项」 across several
      // fixes that each closed one path.
      await this.recallCard(messageId);
      throw error;
    }
  }

  /**
   * Remove a card outright, as the last resort when it cannot be rewritten.
   *
   * The buttons are the problem, not the text: a settled card whose options are still live
   * absorbs every tap silently. If the redraw fails there is no way to keep the card *and*
   * disarm it, so it goes.
   */
  private async recallCard(messageId: string): Promise<void> {
    try {
      await this.channel.recallMessage(messageId);
    } catch (error) {
      // Out of our hands now (already recalled, or the app lacks the permission) — but it
      // must not be silent, or the next report has nothing to go on.
      this.logger?.warn?.(
        `connect-feishu: neither redrawing nor recalling card ${messageId} worked; its buttons may still be live: ${String(error)}`,
      );
    }
  }
}
