/**
 * Telegram channel adapter: Bot API long-polling intake, message
 * normalization into `dsh-connect`'s `InboundMessage`, and replies via
 * sendMessage / editMessageText with HTML parse mode. Interactive choice
 * prompts render as inline-keyboard buttons handled through callback queries.
 *
 * @module dsh-connect/channels/telegram/adapter
 */
import { randomUUID } from "node:crypto";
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
import { TelegramClient, telegramFileMethod, type TelegramMessage, type TelegramUpdate } from "./client.js";
import { telegramStreamPages, TelegramPageDelivery } from "./streaming.js";
import { TelegramCursorStore } from "./cursor-store.js";
import { PromptCursor } from "./prompt-cursor.js";
import { callbackMatches, wireChoices } from "../../telegram-callbacks.js";
import { buildInlineKeyboard as buildWireInlineKeyboard } from "./inline-keyboard.js";
import type { ChoiceContext } from "../../types.js";
import { telegramMessages, type TelegramMessages } from "./i18n.js";
import { baseChatId } from "../../chat-key.js";
import { parseCommand } from "../../commands.js";

export interface TelegramConfig {
  botToken?: string;
  language?: Language;
  /** Group messages require the bot to be @-mentioned in the text (default true). */
  requireMention?: boolean;
  /** Polling timeout (seconds). */
  pollingTimeoutSeconds?: number;
  /** Retry delay for failed getUpdates calls; caller configuration also controls tests. */
  pollingRetryDelayMs?: number;
  /** HTTP base URL override (local Bot API server). */
  baseUrl?: string;
  isAllowed?: (channel: string, chatKey: string, senderKey: string, text?: string) => boolean;
  onOffset?: (offset: number) => void;
  stateDir?: string;
  cursorStore?: TelegramCursorStore;
}

/** Pending choice buttons live on a message's inline keyboard. */
type RegisterChoiceInput = {
  target: OutboundTarget; prompt: ChoicePrompt; signal?: AbortSignal; context?: ChoiceContext;
  chatId: string; messageId: number; ref: string; publishingKey?: string; buttons: ReturnType<typeof wireChoices>;
  generation: number; onPresented?: (messageId: string) => void;
  /** Logical conversation (per-user group members share one physical chatId). */
  scopeKey: string;
  /** Cursor identity; never used as a transport chat id. */
  cursorKey: string;
};
interface PendingChoice {
  chatId: string;
  scopeKey: string;
  cursorKey: string;
  senderId: number;
  triggerMessageId: number;
  active?: boolean;
  options: ReadonlyMap<string, string>;
  context?: ChoiceContext;
  /** All (chat+option) keys this prompt registered — removed together on settle. */
  keys: string[];
  generation: number;
  resolve: (choice: string | undefined) => void;
  untilSettled(): Promise<ChoiceResult>;
  replacement?: NodeJS.Timeout | undefined;
  timer?: NodeJS.Timeout | undefined;
}

const CHOICE_TIMEOUT_MS = 60_000;

/** Key a pending choice by chat + option so concurrent menus never collide. */
function choiceKey(chatId: string, optionId: string): string {
  return `${chatId}\u0000${optionId}`;
}

/** Encode chatId + messageId into the opaque message id the core passes around. */
export function encodeMessageRef(chatId: string, messageId: number): string {
  return `${chatId}:${messageId}`;
}

/** Split an opaque message ref back into chatId + messageId. */
export function decodeMessageRef(ref: string): { chatId: string; messageId: number } {
  const idx = ref.lastIndexOf(":");
  const chatId = idx >= 0 ? ref.slice(0, idx) : ref;
  const messageId = idx >= 0 ? Number(ref.slice(idx + 1)) : Number(ref);
  return { chatId, messageId: Number.isFinite(messageId) ? messageId : NaN };
}

/** Escape text for Telegram HTML parse mode (only `& < >` need escaping). */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Convert plain markdown (bold/italic/inline code/code blocks/headings/links) to Telegram HTML. */
export function markdownToTelegramHtml(markdown: string): string {
  // Token-based conversion: plain text is escaped as-is (Telegram HTML mode
  // rejects unescaped `& < >` anywhere), then markdown spans are converted and
  // their inner content escaped too. Everything the LLM writes — "R&D",
  // "x < y", fenced ```code``` blocks — survives without breaking parse mode.
  let html = "";
  let i = 0;
  const n = markdown.length;
  const MARKERS = ["*", "`", "[", "#"] as const;
  while (i < n) {
    // Skip ahead to the next potential marker, escaping plain text in bulk.
    let next = n;
    for (const m of MARKERS) {
      const idx = markdown.indexOf(m, i);
      if (idx !== -1 && idx < next) next = idx;
    }
    if (next > i) {
      html += escapeHtml(markdown.slice(i, next));
      i = next;
    }
    if (i >= n) break;
    const rest = markdown.slice(i);
    // Fenced code block (```lang\n...\n```) — inner text fully escaped.
    const fence = rest.match(/^```[^\n]*\n([\s\S]*?)(?:```|$)/);
    if (fence !== null) {
      html += `<pre>${escapeHtml(fence[1])}</pre>`;
      i += fence[0].length;
      continue;
    }
    // Inline code.
    const inline = rest.match(/^`([^`\n]+)`/);
    if (inline !== null) {
      html += `<code>${escapeHtml(inline[1])}</code>`;
      i += inline[0].length;
      continue;
    }
    // Bold.
    const bold = rest.match(/^\*\*([^*\n]+)\*\*/);
    if (bold !== null) {
      html += `<b>${escapeHtml(bold[1])}</b>`;
      i += bold[0].length;
      continue;
    }
    // Italic (single asterisk, not part of a bold pair).
    const italic = rest.match(/^\*([^*\n]+)\*/);
    if (italic !== null) {
      html += `<i>${escapeHtml(italic[1])}</i>`;
      i += italic[0].length;
      continue;
    }
    // Link [label](url) — the href is escaped to survive HTML attribute parsing.
    const link = rest.match(/^\[([^\]]+)\]\(([^)\s]+)\)/);
    if (link !== null) {
      html += `<a href="${escapeHtml(link[2])}">${escapeHtml(link[1])}</a>`;
      i += link[0].length;
      continue;
    }
    // Heading — only at the start of a line.
    const atLineStart = i === 0 || markdown[i - 1] === "\n";
    const heading = rest.match(/^#{1,6}\s+([^\n]+)/);
    if (atLineStart && heading !== null) {
      html += `<b>${escapeHtml(heading[1])}</b>`;
      i += heading[0].length;
      continue;
    }
    // Not a real marker after all — emit the character escaped.
    html += escapeHtml(markdown[i]);
    i += 1;
  }
  return html;
}

/** Render @-mentions into HTML (tg://user?id= links). */
function mentionHtml(users: readonly string[]): string {
  return users
    .map((id) => `<a href="tg://user?id=${id}">@</a>`)
    .join(" ");
}

/** Build the inline-keyboard reply_markup for a choice prompt. */
export function buildInlineKeyboard(options: readonly ChoiceOption[], columnsPerRow: number): unknown {
  // Keep this helper safe when callers use short opaque option IDs in tests.
  return buildWireInlineKeyboard(options, columnsPerRow);
}

/** Pick a callback data prefix that won't collide with menu ids. */
const CHOICE_PREFIX = "choice:";

export class TelegramAdapter implements ChannelAdapter {
  readonly id = "telegram";
  private readonly client: TelegramClient;
  private readonly t: TelegramMessages;
  private readonly requireMention: boolean;
  private readonly isAllowed?: (channel: string, chatKey: string, senderKey: string, text?: string) => boolean;
  private readonly isAuthorized = (chatKey: string, senderId: unknown, text?: string): boolean =>
    this.isAllowed === undefined || (typeof senderId === "number" && this.isAllowed("telegram", chatKey, String(senderId), text));
  private readonly onOffset?: (offset: number) => void;
  private pollAbort?: AbortController;
  private choiceAbort = new AbortController();
  private pollEpoch = 0;
  private readonly stateDir?: string;
  readonly cursorStore?: TelegramCursorStore;
  private readonly pendingChoices = new Map<string, PendingChoice>();
  /** A presentation still awaiting Telegram's acknowledgement, keyed by card ref. */
  private readonly presentingChoices = new Map<string, { retired: boolean; retire: () => void }>();
  private readonly promptCursors = new PromptCursor();
  private handler?: (msg: InboundMessage) => void | Promise<void>;
  private pollPromise?: Promise<void>;
  private stopped = false;
  /** The bot's own user id (from getMe) — used for precise mention/reply checks. */
  private botId?: number;
  /** The bot's username (from getMe) — used to verify @-mentions. */
  private botUsername?: string;

  constructor(
    config: TelegramConfig,
    private readonly logger?: { warn?: (...args: unknown[]) => void },
  ) {
    const botToken = config.botToken ?? process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      throw new Error(telegramMessages(config.language ?? "zh").tokenMissing);
    }
    this.t = telegramMessages(config.language ?? "zh");
    this.requireMention = config.requireMention ?? true;
    this.isAllowed = config.isAllowed;
    this.onOffset = config.onOffset;
    this.stateDir = config.stateDir;
    // The state-dir cursor provides the durable watermark even when the host
    // does not construct a store. A supplied bad store must remain blocked.
    const startupBotId = Number(botToken.split(":")[0]);
    this.cursorStore = config.cursorStore ?? (Number.isSafeInteger(startupBotId) && startupBotId > 0 ? new TelegramCursorStore(startupBotId, config.stateDir) : undefined);
    this.client = new TelegramClient({
      botToken,
      ...(config.pollingTimeoutSeconds === undefined ? {} : { pollingTimeoutSeconds: config.pollingTimeoutSeconds }),
      ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }),
      ...(config.pollingRetryDelayMs === undefined ? {} : { retryDelayMs: config.pollingRetryDelayMs }),
    });
  }

  onInbound(handler: (msg: InboundMessage) => void | Promise<void>): void {
    this.handler = handler;
  }

  async start(): Promise<void> {
    const epoch = ++this.pollEpoch;
    const abort = new AbortController();
    this.pollAbort = abort;
    // Resolve the bot's own identity for precise mention/reply checks. On
    // failure, fall back to a permissive heuristic (logged so it's observable).
    if (this.cursorStore !== undefined && !this.cursorStore.writable) {
      this.logger?.warn?.("connect-telegram: durable cursor store is not writable; polling is blocked until repaired");
      return;
    }
    try {
      const me = await this.client.getMe();
      if (this.stopped || epoch !== this.pollEpoch) return;
      this.botId = me.id;
      this.botUsername = me.username;
    } catch (error) {
      this.logger?.warn?.(`connect-telegram: getMe failed: ${String(error)} — mention checks use a permissive fallback`);
    }
    // Skip the backlog: don't replay old messages on (re)connect. A failure
    // here leaves offset=0 and would replay history — log it instead of hiding.
    const resumed = (this.cursorStore?.get() ?? 0) > 0;
    if (this.cursorStore !== undefined) this.client.resumeOffset(this.cursorStore.get());
    try {
      if (!resumed) await this.client.resetOffset();
      if (this.stopped || epoch !== this.pollEpoch) return;
    } catch (error) {
      this.logger?.warn?.(`connect-telegram: resetOffset failed (old messages may be replayed): ${String(error)}`);
    }
    if (this.stopped || epoch !== this.pollEpoch) return;
    const loop = async (): Promise<void> => {
      while (!this.stopped && !abort.signal.aborted && epoch === this.pollEpoch) {
        try {
          const updates = (await this.client.pollUpdates(abort.signal)) ?? [];
          if (this.stopped || abort.signal.aborted || epoch !== this.pollEpoch) return;
          // Finish this batch in order before polling again; do not launch the
          // next update concurrently behind an unfinished handler.
          for (const update of updates) {
            if (this.stopped || abort.signal.aborted || epoch !== this.pollEpoch) return;
            // Confirm the offset per update AFTER it is handled, so a failure
            // mid-batch never drops the remaining updates.
            try {
              await this.handleUpdate(update);
            } catch (error) {
              this.logger?.warn?.(`connect-telegram: update ${update.update_id} failed: ${error instanceof Error ? error.message : String(error)}`);
            }
            if (this.stopped || abort.signal.aborted || epoch !== this.pollEpoch) return;
            const next = update.update_id + 1;
            const saved = this.cursorStore === undefined || this.cursorStore.advance(next);
            if (saved) { this.client.confirmOffset(update.update_id); }
            if (!saved) {
              // Never acknowledge a new update in memory while disk recovery
              // is blocked: an unpersisted offset could skip replays forever.
              this.logger?.warn?.("connect-telegram: cursor persist blocked; stopping polling until repaired");
              this.pollAbort?.abort();
              return;
            }
          }
        } catch (error) {
          if (this.stopped || abort.signal.aborted || epoch !== this.pollEpoch) return;
          this.logger?.warn?.(this.t.pollFailed(error instanceof Error ? error.message : String(error)));
          // A failed long-poll can wait longer than the adapter's short stop
          // grace; abort the backoff as well as the fetch request.
          await new Promise<void>(resolve => {
            if (abort.signal.aborted) { resolve(); return; }
            const done = (): void => { clearTimeout(timer); abort.signal.removeEventListener("abort", done); resolve(); };
            const timer = setTimeout(done, this.client.config.retryDelayMs ?? 3_000);
            abort.signal.addEventListener("abort", done, { once: true });
          });
        }
      }
    };
    this.pollPromise = loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.pollEpoch++;
    this.pollAbort?.abort();
    this.pollAbort = undefined;
    this.choiceAbort.abort();
    const choices = new Set<{ cancel: () => void }>();
    for (const entry of new Set(this.pendingChoices.values())) {
      // The timer can also be a pending edit/send retry. Stop cancels that
      // command immediately without waiting for an expiry grace period.
      if (entry.replacement !== undefined) clearTimeout(entry.replacement);
      choices.add({ cancel: () => entry.resolve(undefined) });
    }
    // Retire pending reservations first. Settlement of an older choice can
    // invoke an onResolved callback that starts a new prompt; that prompt
    // belongs to a stopped adapter and must not linger or steal shutdown.
    const presentations = [...this.presentingChoices.values()];
    this.presentingChoices.clear();
    for (const entry of presentations) entry.retire();
    const failures: unknown[] = [];
    for (const entry of choices) {
      try { entry.cancel(); } catch (error) { failures.push(error); }
    }
    // The in-flight getUpdates will settle (server closes or times out); wait briefly.
    const p = this.pollPromise;
    if (p !== undefined) await Promise.race([p, sleep(1000)]).catch(() => undefined);
    if (failures.length > 0) throw failures.length === 1 ? failures[0] : new AggregateError(failures, "Telegram choice cancellation failed");
  }

  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (this.stopped) return;
    if (update.callback_query !== undefined) {
      await this.handleCallbackQuery(update.callback_query);
      return;
    }
    // Only fresh messages are processed. `edited_message` (including the bot's
    // own streamed edits) is ignored — otherwise every in-place stream edit
    // would re-trigger an agent turn.
    const message = update.message;
    if (message === undefined) return;
    const normalized = await this.normalizeMessage(message);
    if (!this.stopped && normalized !== undefined) await this.handler?.(normalized);
  }

  private async handleCallbackQuery(query: TelegramCallbackLike): Promise<void> {
    const data = query.data ?? "";
    if (!data.startsWith(CHOICE_PREFIX)) {
      await this.client.answerCallbackQuery(query.id).catch(() => undefined);
      return;
    }
    const rawId = data.slice(CHOICE_PREFIX.length);
    const queryChatId = query.message?.chat !== undefined ? String(query.message.chat.id) : undefined;
    const messageId = query.message?.message_id;
    // Telegram normally supplies from; a malformed/legacy callback without it
    // must be refused as unauthorized rather than turning into a rejection.
    const incomingSender = query.from == null ? undefined : Reflect.get(query.from, "id");
    // A p2p keyboard can omit target.senderKey. A valid Telegram user who can
    // reach the bot is still its authorized owner; a plaintext "test-only,
    // isAllowed:()=>true" case has no numeric user to bind and is refused.
    const permitted = queryChatId !== undefined && this.isAuthorized(queryChatId, incomingSender);
    // Telegram private-chat callback events normally omit a full message. If
    // a live private keyboard is uniquely identified by its token, use that
    // card's own owner rather than trusting a missing sender as authorization.
    const lookup = permitted ? [...new Set(this.pendingChoices.values())].find(entry => entry.chatId === queryChatId && entry.options.has(rawId)) : undefined;
    const cardId = messageId ?? (query.message?.chat?.type === "private" ? lookup?.triggerMessageId : undefined) ?? NaN;
    // One live entry owns the whole physical keyboard. Look up by its card
    // generation first (not merely one friendly option id), so a menu with
    // several generations cannot accept an earlier generation's other button.
    const pending = permitted && Number.isFinite(cardId) ? [...new Set(this.pendingChoices.values())].find(entry =>
      entry.chatId === queryChatId && entry.triggerMessageId === cardId
      && (entry.senderId === incomingSender || (query.message?.chat?.type === "private" && Number.isNaN(entry.senderId) && permitted))
      && entry.options.has(rawId) && (entry.context === undefined
        || this.promptCursors.accepts(entry.cursorKey, entry.generation))) : undefined;
    if (pending !== undefined && pending.active) {
      // Older explicit confirmation callbacks use their logical IDs. Other
      // bodies map through the live keyboard's bounded wire token.
      const selected = pending.options.get(rawId);
      if (selected !== undefined) {
        // Accept the owner's answer before waiting on a best-effort acknowledgement
        // so stop can cancel the remaining prompt without changing this result.
        pending.resolve(selected);
        void this.client.answerCallbackQuery(query.id, this.t.choiceDone).catch(() => undefined);
        return;
      }
    }
    if (pending !== undefined) this.logger?.warn?.("connect-telegram: callback rejected: sender, card or prompt does not match");
    await this.client.answerCallbackQuery(query.id, this.t.choiceExpired).catch(() => undefined);
  }
  /** Normalize a Telegram message into dsh-connect's InboundMessage; returns undefined when ignored. */
  private async normalizeMessage(message: TelegramMessage): Promise<InboundMessage | undefined> {
    // Never echo-loop: Telegram delivers the bot's own messages back through
    // getUpdates, and treating them as inbound would re-trigger the agent on
    // every ack / reply / summary card.
    if (message.from?.is_bot === true) return undefined;

    const chat = message.chat;
    const chatId = String(chat.id);
    const chatType: "p2p" | "group" = chat.type === "private" ? "p2p" : "group";
    const senderKey = message.from === undefined ? chatId : String(message.from.id);
    const rawText = message.text ?? message.caption ?? "";
    // In groups the bot must be mentioned. Telegram clients send that as a
    // leading `@bot` or as `/command@bot`; without normalizing it, every group
    // slash command (including /join and /invite) would fall through to the
    // agent as ordinary text. Non-command text is deliberately left untouched.
    const text = normalizeTelegramCommandText(rawText);
    // The adapter's allowlist is checked before any download/temp write. The
    // text is included so a one-time `/join CODE` may reach the core from a
    // sender who is not a member yet. The core re-checks before routing.
    if (!this.isAuthorized(chatId, message.from?.id, text)) return undefined;

    // Group mention policy: require an @-mention of this bot (or a reply to it).
    if (chatType === "group" && this.requireMention && !isBotMentioned(message, rawText, this.botUsername, this.botId)) {
      return undefined;
    }

    // Download attached images / files / audio / video.
    const images: string[] = [];
    const files: string[] = [];
    let imageError: string | undefined;
    let fileError: string | undefined;

    // Slash commands act on text only. This is security-relevant for the sole
    // pre-membership team command `/join CODE`: its sender gate must not turn
    // an unauthorized attachment into a network download and temp-file write.
    const commandOnly = parseCommand(text).kind !== "message";
    if (!commandOnly && message.photo !== undefined && message.photo.length > 0) {
      const largest = message.photo[message.photo.length - 1];
      const res = await this.client.downloadFileToTemp(largest.file_id, `photo_${largest.file_unique_id}.jpg`);
      if (res.error !== undefined) imageError = res.error;
      else if (res.path !== "") images.push(res.path);
    }
    const media = message.document ?? message.voice ?? message.video ?? message.audio;
    if (!commandOnly && media !== undefined) {
      const name = message.document?.file_name ?? `${media.file_id}.${media === message.voice ? "ogg" : media === message.video ? "mp4" : "mp3"}`;
      const res = await this.client.downloadFileToTemp(media.file_id, name);
      if (res.error !== undefined) fileError = res.error;
      else if (res.path !== "") files.push(res.path);
    }

    // A message with no text and no media has nothing for the agent — ignore
    // (e.g. stickers, service messages) instead of running an empty turn.
    if (text.trim() === "" && images.length === 0 && files.length === 0) return undefined;

    return {
      channel: "telegram",
      chatKey: chatId,
      chatType,
      senderKey,
      text,
      // `replyRef` identifies THIS message — the core dedups inbound events on
      // it (a re-delivered update must not queue twice) and the outbound path
      // echoes it back as `reply_to_message_id` so the bot answers the message
      // that triggered it. Reporting `reply_to_message.message_id` instead made
      // every ordinary message id-less for dedup, and made two different
      // replies to the same bot message collapse into one key.
      replyRef: String(message.message_id),
      ...(images.length > 0 ? { images } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(imageError === undefined ? {} : { imageError }),
      ...(fileError === undefined ? {} : { fileError }),
    };
  }

  async sendText(target: OutboundTarget, text: string): Promise<void> {
    const html = markdownToTelegramHtml(text);
    await this.client.sendMessage(baseChatId(target.chatKey), html, {
      parse_mode: "HTML",
      ...(target.replyRef === undefined ? {} : { reply_to_message_id: Number(target.replyRef) }),
      disable_web_page_preview: true,
    });
  }

  async sendCard(target: OutboundTarget, card: SummaryCard): Promise<void> {
    const html = markdownToTelegramHtml(card.markdown);
    const atPrefix = target.atUsers !== undefined && target.atUsers.length > 0 ? `${mentionHtml(target.atUsers)}\n` : "";
    await this.client.sendMessage(baseChatId(target.chatKey), `${atPrefix}${html}`, {
      parse_mode: "HTML",
      ...(target.replyRef === undefined ? {} : { reply_to_message_id: Number(target.replyRef) }),
      disable_web_page_preview: true,
    });
  }

  async sendFile(target: OutboundTarget, bytes: Buffer, options?: { filename?: string }): Promise<void> {
    if (!Buffer.isBuffer(bytes)) throw new TypeError("Telegram sendFile requires file bytes");
    const filename = options?.filename ?? "file";
    const replyTo = target.replyRef === undefined ? undefined : Number(target.replyRef);
    const data = Buffer.from(bytes);
    if (telegramFileMethod(filename) === "sendPhoto") {
      await this.client.sendPhoto(baseChatId(target.chatKey), data, filename, { reply_to_message_id: replyTo });
    } else {
      await this.client.sendDocument(baseChatId(target.chatKey), data, filename, { reply_to_message_id: replyTo });
    }
  }

  async streamText(target: OutboundTarget, chunks: AsyncIterable<string>): Promise<void> {
    const chatId = baseChatId(target.chatKey);
    let fullText = "";
    let lastFlushAt = 0;

    const sendOpts = {
      parse_mode: "HTML" as const,
      ...(target.replyRef === undefined ? {} : { reply_to_message_id: Number(target.replyRef) }),
      disable_web_page_preview: true,
    };

    const delivery = new TelegramPageDelivery(
      () => telegramStreamPages(fullText,markdownToTelegramHtml),
      async html => (await this.client.sendMessage(chatId,html,sendOpts)).message_id,
      async (messageId,html) => { await this.client.editMessageText(Number(chatId),messageId,html,{parse_mode:"HTML"}); },
      error => this.logger?.warn?.(`connect-telegram: stream flush failed: ${error instanceof Error ? error.message : String(error)}`),
    );
    const flush = async (): Promise<void> => {
      if (fullText === "") return;
      await delivery.flush();
      lastFlushAt=Date.now();
    };

    for await (const chunk of chunks) {
      fullText += chunk;
      const now = Date.now();
      // Throttle: flush at most every ~700ms, but force a flush past 4KB.
      if (fullText.length >= 4096) {
        await flush();
      } else if (fullText.length >= 200 && now - lastFlushAt >= 700) {
        await flush();
      }
    }
    await flush();
  }

  async promptChoice(
    target: OutboundTarget,
    prompt: ChoicePrompt,
    updateMessageId?: string,
    _signal?: AbortSignal,
    onPresented?: (messageId: string) => void,
    context?: ChoiceContext,
  ): Promise<ChoiceResult> {
    if (this.stopped || _signal?.aborted) return { choice: undefined, messageId: updateMessageId ?? "" };
    // Each send has its own nonce even before Telegram assigns a numeric id.
    // The viewport is the authoritative identity persisted in the option map.
    const chatId = baseChatId(target.chatKey);
    // Keep generation/ledger identity scoped to the logical conversation while
    // using baseChatId only as the Bot API transport id. Otherwise a second
    // member's prompt in a per-user group rotates the first member's cursor.
    const scopeKey = target.chatKey;
    const draftRef = encodeMessageRef(scopeKey, 0);
    const nonce = randomUUID();
    // Editing a message rotates its one cursor to the new generation. The
    // generation used in the keyboard must be that exact value, or the first
    // button on the freshly edited card will itself be rejected as stale.
    // A second edit rotates again and invalidates the older in-flight result.
    // Unpublished sends use their own pre-publication slot.
    const generation = updateMessageId !== undefined
      ? this.promptCursors.rotate(encodeMessageRef(scopeKey, decodeMessageRef(updateMessageId).messageId))
      : this.promptCursors.rotate(draftRef);
    // The keyed pending entry owns the full option map (including long logical
    // IDs); its wire tokens remain bounded and generation/card-scoped.
    const generated = wireChoices(prompt, { id: nonce, generation });
    const keyboard = buildInlineKeyboard(generated, prompt.columnsPerRow ?? 2) as { inline_keyboard: { text: string; callback_data: string }[][] };
    const title = `<b>${escapeHtml(prompt.title)}</b>`;
    const desc = prompt.description === undefined ? "" : `\n${escapeHtml(prompt.description)}`;
    // The footer is separate from the description so a multi-line hint keeps its own lines.
    // Telegram HTML honours "\n", so the only thing that could collapse the hint was an
    // adapter dropping it — the card told the user to reply with text, and the channel that
    // offered no buttons at all said nothing.
    const footer = prompt.footer === undefined || prompt.footer.trim() === ""
      ? ""
      : `\n<i>${escapeHtml(prompt.footer)}</i>`;
    const text = `${title}${desc}${footer}`;
    const editing = updateMessageId !== undefined;
    const targetMessageId = editing ? decodeMessageRef(updateMessageId).messageId : Number.NaN;
    const ref = encodeMessageRef(chatId, targetMessageId);
    if (editing) {
      // Replacing a card disarms the old keyboard immediately, even when the
      // new edit is delayed or its transport result is lost. No late result
      // from an older button may then retire the new card's pending choice.
      for (const old of new Set(this.pendingChoices.values())) if (old.chatId === chatId && old.triggerMessageId === targetMessageId) old.resolve(undefined);
    }
    const editingCursor = editing ? encodeMessageRef(scopeKey, targetMessageId) : undefined;
    return await this.publishChoice(ref, _signal, editing ? ref : undefined, text, keyboard, { target, prompt, signal: _signal, context, chatId, scopeKey, cursorKey: editingCursor ?? draftRef, messageId: targetMessageId, buttons: generated, generation, onPresented });
  }

  private async publishChoice(ref: string, signal: AbortSignal | undefined, editingRef: string | undefined, text: string, keyboard: { inline_keyboard: { text: string; callback_data: string }[][] }, input: Omit<RegisterChoiceInput, "ref" | "publishingKey">): Promise<ChoiceResult> {
    const chatId = input.chatId;
    const generation = input.generation;
    let pending: PendingChoice | undefined;
    let stopped = false;
    let settled = false;
    let retrying = 0;
    let retries = 0;
    let backoff: NodeJS.Timeout | undefined;
    let resolve!: (result: ChoiceResult) => void;
    const result = new Promise<ChoiceResult>(resolveResult => { resolve = resolveResult; });
    const cut = (choice: string | undefined, id = editingRef ?? ""): void => {
      if (settled) return;
      settled = true;
      resolve({ choice, messageId: id });
    };
    const cancel = (): void => {
      if (stopped) return;
      stopped = true;
      retrying++;
      if (backoff !== undefined) clearTimeout(backoff);
      const active = pending;
      if (active !== undefined) {
        // Match the returned message ref, not the lookup key, and terminate
        // only the generation currently published on screen.
        pending = undefined;
        void active.untilSettled().then(result => cut(result.choice, result.messageId));
        active.resolve(undefined);
      } else cut(undefined, editingRef ?? "");
    };
    signal?.addEventListener("abort", cancel, { once: true });
    const api = editingRef === undefined
      ? () => this.client.sendMessage(chatId, text, { parse_mode: "HTML", reply_markup: keyboard }, this.choiceAbort.signal)
      : () => this.client.editMessageText(chatId, input.messageId, text, { parse_mode: "HTML", reply_markup: keyboard }, this.choiceAbort.signal);
    const send = async (): Promise<void> => {
      const attempt = ++retrying;
      try {
        const sent = await api();
        if (stopped || signal?.aborted || this.stopped) { cut(undefined, editingRef ?? ref); return; }
        const messageId = editingRef === undefined ? Number((sent as { message_id?: number }).message_id) : input.messageId;
        if (!Number.isFinite(messageId)) throw Error("Telegram card did not return a message ID");
        const publishedRef = encodeMessageRef(chatId, messageId);
        const publishedCursor = encodeMessageRef(input.scopeKey, messageId);
        if (editingRef === undefined
          ? !this.promptCursors.publish(publishedCursor, generation)
          : !this.promptCursors.accepts(input.cursorKey, generation)) {
          // An older edit acknowledgement may arrive after a newer edit has
          // already landed. It must neither install buttons nor retire them.
          cut(undefined, publishedRef);
          return;
        }
        // Older prompts from a separate send must not be armable once a new
        // card has actually landed. In-flight API sends are independent
        // until acknowledged, rather than a shared-generation race.
        // Retire only older prompts in this logical conversation. Other members'
        // per-user group prompts share chatId physically but are independent.
        if (editingRef === undefined) for (const old of new Set(this.pendingChoices.values())) if (old.scopeKey === input.scopeKey) old.resolve(undefined);
        // Retire only older generations whose keyboard was actually displayed.
        // A concurrent send that is still awaiting Telegram keeps its own prompt.
        for (const old of new Set(this.pendingChoices.values())) if (old.scopeKey === input.scopeKey && old.triggerMessageId !== messageId) old.resolve(undefined);
        const next = this.registerChoice({ ...input, messageId, ref: publishedRef, cursorKey: publishedCursor });
        // A single registration can detach an older prompt synchronously;
        // attach to the new entry only. Its completion owns this publication.
        pending = next;
        const terminal = next.untilSettled();
        if (!next.active) { cut(undefined, publishedRef); return; }
        void terminal.then(resolved => cut(resolved.choice, resolved.messageId));
        const current = next;
        const deadline = setTimeout(() => {
          if (this.pendingChoices.get(current.keys[0] ?? "") !== current) return;
          void this.promptCursors.rotate(current.cursorKey);
          current.resolve(undefined);
          void this.client.editMessageText(chatId, messageId, `<i>${escapeHtml(this.t.menuExpired)}</i>`, { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } }).catch(() => undefined);
        }, CHOICE_TIMEOUT_MS);
        deadline.unref?.();
        this.exitTimers.set(deadline, () => cut(undefined, encodeMessageRef(chatId, messageId)));
        current.timer = { get: () => this.exitTimers.has(deadline) ? deadline : current.replacement, set: (next: NodeJS.Timeout | undefined) => { current.replacement = next; } } as unknown as NodeJS.Timeout;
        input.onPresented?.(publishedRef); input.context?.onPresented?.(publishedRef);
      } catch (error) {
        if (stopped || signal?.aborted || this.stopped || this.choiceAbort.signal.aborted || attempt !== retrying) return;
        if (retries >= 2) { cancel(); return; }
        const delay = Math.min(15_000, (this.client.config.retryDelayMs ?? 3_000) * 2 ** retries++);
        // An edit's failure is communicated to outbound retry, not as a
        // user answer. Closing the prompt releases its caller and all callbacks.
        if (editingRef !== undefined) { cancel(); const key = input.messageId.toString(); throw error; }
        backoff = setTimeout(() => { backoff = undefined; void send(); }, delay);
        backoff.unref?.();
        if (pending !== undefined) pending.timer = backoff;
      }
    };
    void send().catch(() => undefined);
    return await result;
  }

  private readonly exitTimers = new Map<NodeJS.Timeout, () => void>();
  private exitTimer(timer: NodeJS.Timeout): void {
    clearTimeout(timer);
    const finish = this.exitTimers.get(timer);
    this.exitTimers.delete(timer);
    finish?.();
  }
  private registerChoice(input: RegisterChoiceInput): PendingChoice {
    const { target, context, chatId, scopeKey, cursorKey, messageId, ref, buttons, generation } = input;
    const ledger = this.pendingChoices;
    const registered: string[] = [];
    const settleState: { active: boolean; fired: boolean; timer?: NodeJS.Timeout } = { active: true, fired: false };
    const entry: PendingChoice = { chatId, scopeKey, cursorKey, senderId: target.senderKey === undefined ? NaN : Number(target.senderKey), triggerMessageId: messageId, options: new Map(buttons.flatMap(o => [[o.id, o.choice] as const, ...(o.versioned === undefined ? [] : [[o.versioned, o.choice] as const])])), context, keys: registered, generation, resolve: () => undefined, untilSettled: () => new Promise(() => undefined) };
    Object.defineProperties(entry, {
      active: { get: () => settleState.active, enumerable: true },
      timer: { get: () => settleState.timer, set: value => { settleState.timer = value; if (value !== undefined) entry.replacement = undefined; }, enumerable: true },
    });
    const promptResult = (choice: string | undefined): ChoiceResult => ({ choice, messageId: ref });
    let completeResult!: (choice: ChoiceResult) => void;
    Object.defineProperty(entry, "untilSettled", { value: () => new Promise<ChoiceResult>(resolve => { completeResult = resolve; }) });
    const settle = (choice: string | undefined): void => {
      if (!settleState.active) return;
      settleState.active = false;
      const result = promptResult(choice);
      if (settleState.timer !== undefined) this.exitTimer(settleState.timer);
      for (const key of registered) if (ledger.get(key) === entry) ledger.delete(key);
      try { context?.onResolved?.(choice); }
      finally { completeResult(result); }
    };
    entry.resolve = settle;
    const keys = buttons.map(o => choiceKey(chatId, o.versioned ?? o.id));
    for (const key of keys) {
      const previous = ledger.get(key);
      if (previous !== undefined && previous !== entry) previous.resolve(undefined);
    }
    if (keys.some(key => ledger.has(key))) { settle(undefined); return entry; }
    for (const key of keys) { ledger.set(key, entry); registered.push(key); }
    return entry;
    // Timer and abort lifecycle are owned by publishChoice. Keeping them in
    // one place prevents a retry from expiring while the previous send is still
    // in flight, or replacing the timer of a newer prompt on the same card.
    return entry;
  }

  async closeMenu(messageId: string, summary: string): Promise<void> {
    if (this.stopped) return;
    const ref = decodeMessageRef(messageId);
    if (Number.isNaN(ref.messageId)) return;
    for (const pending of new Set(this.pendingChoices.values())) {
      if (pending.chatId === ref.chatId && pending.triggerMessageId === ref.messageId) {
        const cursorKey = pending.cursorKey;
        pending.resolve(undefined);
        this.promptCursors.rotate(cursorKey);
      }
    }
    try {
      await this.client.editMessageText(ref.chatId, ref.messageId, escapeHtml(summary), { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } });
    } catch {
      // Best-effort: the menu may already be gone.
    }
  }
}

/**
 * Normalize a Telegram command that carries the bot mention the group policy
 * required: leading `@bot /cmd args` or the Bot-API-standard `/cmd@bot args`.
 * Only command-shaped text is changed; ordinary chat text keeps its mention.
 */
export function normalizeTelegramCommandText(text: string): string {
  let out = text.trim();
  out = out.replace(/^(?:@[A-Za-z0-9_]+\s+)+/, "");
  if (!out.startsWith("/")) return text;
  const head = /^(\/[^\s@]+)@[A-Za-z0-9_]+/.exec(out);
  if (head !== null) out = head[1] + out.slice(head[0].length);
  return out;
}

/** True when the message mentions this bot: a reply to it, or an @-mention of its username. */
export function isBotMentioned(message: TelegramMessage, text: string, botUsername?: string, botId?: number): boolean {
  // An explicit `/command@otherbot` is addressed to that bot even when the
  // message also replies to ours. Check this before the reply fallback so a
  // reply cannot turn another bot's command into ours.
  const commandMention = /^\/([^\s@]+)@([A-Za-z0-9_]+)(?=\s|$)/.exec(text.trim());
  if (commandMention !== null) {
    if (botUsername === undefined) return false; // cannot prove this command is for us
    return commandMention[2].toLowerCase() === botUsername.toLowerCase();
  }
  // A reply counts as a mention only when it targets this bot — replying to an
  // arbitrary user in a group must not trigger the agent.
  if (message.reply_to_message !== undefined) {
    const replied = message.reply_to_message.from;
    if (botId !== undefined) return replied?.id === botId;
    // No identity: don't infer ownership from a generic bot account.
    return false;
  }
  // @-mention entities: match against the bot's username when known; otherwise
  // accept any mention entity (permissive fallback).
  const entities = message.entities ?? [];
  for (const e of entities) {
    if (e.type !== "mention") continue;
    const mention = text.slice(e.offset, e.offset + e.length);
    if (botUsername === undefined) return false;
    if (mention.toLowerCase() === `@${botUsername.toLowerCase()}`) return true;
  }
  // Clients without entities (rare): a leading @-mention that names the bot.
  if (/^\s*@/.test(text)) {
    if (botUsername === undefined) return false;
    const m = text.match(/^\s*@([A-Za-z0-9_]+)/);
    return m !== null && m[1].toLowerCase() === botUsername.toLowerCase();
  }
  return false;
}

interface TelegramCallbackLike {
  id: string;
  from: { id: number };
  data?: string;
  message?: { chat: { id: number; type?: string }; message_id?: number };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
