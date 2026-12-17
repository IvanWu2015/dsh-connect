/**
 * Bounded outbound retry for channel deliveries.
 *
 * The core wraps every registered adapter's delivery methods (sendText /
 * sendCard / promptChoice / closeMenu) so a transient channel failure —
 * network blip, 429, 5xx — retries a few times with jittered exponential
 * backoff instead of silently dropping a user-visible message. streamText is
 * deliberately NOT retried: a partially-streamed reply cannot be resumed, and
 * restarting it would duplicate the streaming card.
 * @module dsh-connect/retry
 */
import type { ChannelAdapter, OutboundTarget, SummaryCard } from "./types.js";

export interface RetryOptions {
  /** Total attempts including the first call (default 3). */
  attempts?: number;
  /** Base delay between attempts in ms (default 250). */
  baseDelayMs?: number;
  /** Cap for a single delay in ms (default 2000). */
  maxDelayMs?: number;
  /**
   * Decide whether an error is worth retrying. Defaults to retrying every
   * error — bounded attempts keep permanent failures cheap (a few extra
   * channel calls), while transient ones actually recover.
   */
  isTransient?: (error: unknown) => boolean;
}

/** Run `fn` with bounded, jittered exponential backoff on failure. */
export async function retry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 3);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 250);
  const maxDelayMs = Math.max(1, options.maxDelayMs ?? 2000);
  const isTransient = options.isTransient ?? (() => true);
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt >= attempts || !isTransient(error)) throw error;
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitter = backoff * 0.25 * Math.random();
      await new Promise((resolve) => setTimeout(resolve, Math.round(backoff + jitter)));
    }
  }
  throw lastError;
}

/**
 * Wrap an adapter so its delivery methods retry transient failures.
 * Non-delivery faces (start/stop/onInbound) and streamText pass through
 * untouched.
 *
 * Every *optional* member of `ChannelAdapter` must be forwarded here by hand —
 * this builds a fresh object, so anything not named below is dropped from the
 * adapter the service actually holds. That is not hypothetical: `sendFile` was
 * silently lost this way, which made `runner.ts`'s `this.adapter.sendFile ===
 * undefined` check always true and degraded `/send <path>` to sending the path
 * as text on every channel. There is a test for the passthrough list; extend it
 * rather than adding a member to `ChannelAdapter` alone.
 */
export function withOutboundRetry(adapter: ChannelAdapter, options: RetryOptions = {}): ChannelAdapter {
  return {
    id: adapter.id,
    ...(adapter.supportsChoices === undefined ? {} : { supportsChoices: adapter.supportsChoices }),
    start: () => adapter.start(),
    stop: () => adapter.stop(),
    onInbound: (handler) => adapter.onInbound(handler),
    sendText: (target, text) => retry(() => adapter.sendText(target, text), options),
    sendCard: (target, card) => retry(() => adapter.sendCard(target, card), options),
    promptChoice: (target, prompt, updateMessageId, signal, onPresented, context) =>
      retry(() => adapter.promptChoice(target, prompt, updateMessageId, signal, onPresented, context), {
        ...options,
        // A cancelled prompt is a decision, not a failure: retrying it would
        // re-present a card the caller is actively retiring.
        isTransient: (error) => signal?.aborted !== true && (options.isTransient?.(error) ?? true),
      }),
    closeMenu: (messageId, summary) => retry(() => adapter.closeMenu(messageId, summary), options),
    streamText: (target, chunks) => adapter.streamText(target, chunks),
    // Optional members, forwarded conditionally so an adapter that omits one
    // still omits it after wrapping (the presence of `sendFile` is itself the
    // feature test in `runner.ts`).
    ...(adapter.sendFile === undefined
      ? {}
      : { sendFile: (target: OutboundTarget, bytes: Buffer, opts?: { filename?: string }) => adapter.sendFile!(target, bytes, opts) }),
    ...(adapter.connectionStatus === undefined
      ? {}
      : { connectionStatus: () => adapter.connectionStatus!() }),
    ...(adapter.sendCardWithId === undefined
      ? {}
      : {
          sendCardWithId: (target: OutboundTarget, card: SummaryCard) =>
            retry(() => adapter.sendCardWithId!(target, card), options),
        }),
    ...(adapter.updateCard === undefined
      ? {}
      : {
          updateCard: (messageId: string, card: SummaryCard) =>
            retry(() => adapter.updateCard!(messageId, card), options),
        }),
    // Same trap as the card pair above, and the same reason to name them here: an optional
    // member this wrapper does not forward is silently absent from the adapter the runner
    // holds, so the caller sees "unsupported" and quietly posts a new message every time
    // instead of rewriting one.
    // These four use `adapter.method!(...)` — a plain method call on the captured object, so
    // `this` inside the adapter method is the adapter. An earlier version of the card pair
    // read the method into a variable and called it bare, which stripped `this`; every
    // adapter method here touches `this.channel`, so it would have thrown on first use.
    ...(adapter.sendTextWithId === undefined
      ? {}
      : {
          sendTextWithId: (target: OutboundTarget, text: string) =>
            retry(() => adapter.sendTextWithId!(target, text), options),
        }),
    ...(adapter.updateText === undefined
      ? {}
      : {
          updateText: (messageId: string, text: string) =>
            retry(() => adapter.updateText!(messageId, text), options),
        }),
  };
}
