/**
 * DingTalk stream-mode channel adapter: bidirectional bot over the stream
 * gateway. Inbound messages arrive via STOMP push, replies are SENT back to
 * the triggering message's msgId.
 *
 * Capability notes (honest scope):
 * - Group replies require an @-mention (requireMention, default true) — the
 *   gateway pushes every group message, so the adapter gates on isInAtList.
 * - Interactive menus render as a numbered text list: the user answers with a
 *   number and the adapter resolves the choice. Real action-card buttons are
 *   out of scope for this release.
 * - `streamText` accumulates the full reply and sends it once (the stream
 *   gateway has no progressive card editing).
 * - Proactive pushes (reminders / broadcasts) still use the webhook service;
 *   the stream adapter can only reply to inbound messages.
 * @module dsh-connect/channels/dingtalk/adapter
 */
import type {
  ChannelAdapter,
  ChoiceContext,
  ChoicePrompt,
  ChoiceResult,
  InboundMessage,
  OutboundTarget,
  SummaryCard,
} from "../../types.js";
import type { Language } from "../../i18n.js";
import { DingtalkStreamClient } from "./stream.js";
import { DingtalkChoices, type PendingMenu } from "./choice.js";
import { SenderContext } from "./sender.js";
import {
  buildMarkdownReplyBody,
  buildTextReplyBody,
  isAtMentioned,
  normalizeBotMessage,
  normalizeDingtalkCommandText,
  type DingtalkBotMessage,
} from "./message.js";
import { dingtalkMessages, type DingtalkMessages } from "./i18n.js";
import { baseChatId } from "../../chat-key.js";

export interface DingtalkStreamAdapterConfig {
  clientId: string;
  clientSecret: string;
  /** Gateway URL override (default wss://api.dingtalk.com/connect). */
  url?: string;
  /** Group messages must @-mention the bot (default true). */
  requireMention?: boolean;
  language?: Language;
  isChatAllowed?: (channel: string, chatKey: string, senderKey: string, text?: string) => boolean;
}

const CHOICE_TIMEOUT_MS = 60_000;

/**
 * Bidirectional DingTalk adapter (stream mode). Deliberately text-forward:
 * no card editing, no button callbacks — just normalized text both ways.
 */
export class DingtalkStreamAdapter implements ChannelAdapter {
  readonly id = "dingtalk";
  private readonly client: DingtalkStreamClient;
  private readonly t: DingtalkMessages;
  private readonly requireMention: boolean;
  private readonly isChatAllowed?: (channel: string, chatKey: string, senderKey: string, text?: string) => boolean;
  private handler?: (msg: InboundMessage) => void | Promise<void>;
  private readonly senders: SenderContext;
  private readonly menus: DingtalkChoices;
  private get pendingMenus(): ReadonlyMap<string, unknown> { return this.menus.pending; }

  constructor(config: DingtalkStreamAdapterConfig, logger?: { warn?: (...args: unknown[]) => void }) {
    this.requireMention = config.requireMention ?? true;
    this.isChatAllowed = config.isChatAllowed;
    this.t = dingtalkMessages(config.language ?? "zh");
    this.senders = new SenderContext();
    this.menus = new DingtalkChoices(CHOICE_TIMEOUT_MS);
    this.client = new DingtalkStreamClient({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      url: config.url,
      logger,
    });
  }

  async start(): Promise<void> {
    this.client.onInbound((raw) => {
      void this.dispatch(raw).catch(() => undefined);
    });
    await this.client.connect();
  }

  async stop(): Promise<void> {
    this.menus.close();
    this.client.close();
  }

  onInbound(handler: (msg: InboundMessage) => void | Promise<void>): void {
    this.handler = handler;
  }

  /** Gate + normalize + menu-answer routing, then hand to the core. */
  private async dispatch(raw: DingtalkBotMessage): Promise<void> {
    if (this.requireMention && raw.conversationType === "2" && !isAtMentioned(raw)) return;
    const msg = normalizeBotMessage(raw);
    if (msg === undefined) return;
    const commandText = normalizeDingtalkCommandText(msg.text);
    const inbound = commandText === msg.text ? msg : { ...msg, text: commandText };
    if (this.isChatAllowed !== undefined && !this.isChatAllowed("dingtalk", inbound.chatKey, inbound.senderKey, inbound.text)) return;
    if (this.menus.resolve(msg.chatKey, msg.senderKey, inbound.text)) return;
    await this.senders.run(msg.senderKey, async () => { await this.handler?.(inbound); });
  }

  async sendText(target: OutboundTarget, text: string): Promise<void> {
    if (target.replyRef === undefined) return; // proactive push → webhook service
    await this.client.sendReply(target.replyRef, buildTextReplyBody(target.replyRef, text));
  }

  async sendCard(target: OutboundTarget, card: SummaryCard): Promise<void> {
    if (target.replyRef === undefined) return;
    await this.client.sendReply(target.replyRef, buildMarkdownReplyBody(target.replyRef, this.t.cardTitle, card.markdown));
  }

  async streamText(target: OutboundTarget, chunks: AsyncIterable<string>): Promise<void> {
    let full = "";
    for await (const chunk of chunks) full += chunk;
    if (full.trim() === "" || target.replyRef === undefined) return;
    await this.client.sendReply(target.replyRef, buildTextReplyBody(target.replyRef, full));
  }

  async promptChoice(
    target: OutboundTarget,
    prompt: ChoicePrompt,
    _updateMessageId?: string,
    signal?: AbortSignal,
    onPresented?: (messageId: string) => void,
    context?: ChoiceContext,
  ): Promise<ChoiceResult> {
    // Never use whatever message happens to be last on the shared adapter: a
    // queued turn or detached action-card prompt runs under an unrelated ALS
    // context. The prompt/context captured when it was created is authoritative.
    const owner = prompt.ownerKey ?? context?.senderKey ?? target.senderKey ?? this.senders.current();
    if (signal?.aborted) return { choice: undefined, messageId: "" };
    const lines = [prompt.title];
    if (prompt.description !== undefined && prompt.description.trim() !== "") lines.push("", prompt.description);
    lines.push("");
    prompt.options.forEach((option, i) => lines.push(`${i + 1}. ${option.label}`));
    if (prompt.footer !== undefined) lines.push("", prompt.footer);
    const text = lines.join("\n");
    return this.menus.prompt(owner, baseChatId(target.chatKey), prompt.options, signal !== undefined ? signal : undefined, async () => {
      if (target.replyRef !== undefined) await this.client.sendReply(target.replyRef, buildTextReplyBody(target.replyRef, text));
    }, onPresented, this.isChatAllowed, target.chatKey);
  }

  async closeMenu(_messageId: string, _summary: string): Promise<void> {
    // Text menus have no card to replace; a completion notice is unnecessary
    // because the menu prompt is just a numbered list in the thread.
  }
}
