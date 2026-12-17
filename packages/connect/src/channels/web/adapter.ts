/**
 * Web channel adapter for dsh-connect: mirrors Feishu conversations to DSH Web GUI.
 * This adapter monitors BindingStore for webMirrorSessionId changes and exposes
 * those sessions to the Web GUI through the standard ChannelAdapter interface.
 * @module dsh-connect/channels/web/adapter
 */
import type {
  ChannelAdapter,
  ChoicePrompt,
  ChoiceResult,
  InboundMessage,
  OutboundTarget,
  SummaryCard,
} from "../../types.js";
import type { BindingStore, ChatBinding } from "../../binding.js";

/**
 * WebAdapter provides a bridge between dsh-connect's mirror sessions and the
 * DSH Web GUI. It monitors the BindingStore for chats that have been mirrored
 * (have webMirrorSessionId set) so the GUI can open the shared session.
 *
 * Honest limitations (documented in README):
 * - The Web GUI reads mirrored sessions directly from DSH's session store; it
 *   never sends inbound messages through this adapter. The mirror "lock"
 *   (lockOwner) is therefore enforced only on the Feishu side — the Web side
 *   is write-always and cannot be fixed from this repository.
 * - Outbound methods (sendText / sendCard / streamText / promptChoice /
 *   closeMenu) are no-ops by design: the agent writes events into the shared
 *   session store, and the GUI renders them. They exist only to satisfy the
 *   ChannelAdapter contract.
 */
export class WebAdapter implements ChannelAdapter {
  readonly id = "web";
  /** No inbound face of its own: a prompt here could never be answered. */
  readonly supportsChoices = false;

  private handler?: (msg: InboundMessage) => void | Promise<void>;
  private readonly bindings: BindingStore;
  private readonly pollIntervalMs: number;
  private pollTimer?: NodeJS.Timeout;
  private unsubscribe?: () => void;
  private readonly knownMirrors = new Map<string, string>(); // sessionId -> source
  private readonly mirrorsBySource = new Map<string, string>(); // source -> sessionId

  /**
   * Create a WebAdapter instance.
   * @param bindings - The BindingStore to monitor for mirror sessions
   * @param options - Optional configuration
   */
  constructor(
    bindings: BindingStore,
    options: { pollIntervalMs?: number } = {},
    private readonly logger?: { warn?: (...args: unknown[]) => void },
  ) {
    this.bindings = bindings;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000; // Default 1 second polling
  }

  onInbound(handler: (msg: InboundMessage) => void | Promise<void>): void {
    this.handler = handler;
  }

  /**
   * Start monitoring for mirror sessions.
   * Uses event-driven detection with fallback polling.
   */
  async start(): Promise<void> {
    // Subscribe to binding changes for real-time detection
    this.unsubscribe = this.bindings.onChange((binding, changeType) => {
      const source = `${binding.channel}:${binding.chatKey}`;
      this.recordMirror(binding, changeType);
    });

    // Initial scan for existing mirrors
    this.scanForMirrors();

    // Fallback polling in case events are missed
    this.pollTimer = setInterval(() => {
      this.scanForMirrors();
    }, this.pollIntervalMs);
  }

  /**
   * Stop monitoring and clean up resources.
   */
  async stop(): Promise<void> {
    if (this.unsubscribe !== undefined) {
      this.unsubscribe();
      this.unsubscribe = undefined;
    }
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private removeMirrorsFor(source: string, keep?: string): void {
    const previous = this.mirrorsBySource.get(source);
    if (previous === undefined) return;
    if (previous !== keep && this.knownMirrors.get(previous) === source) this.knownMirrors.delete(previous);
    if (keep === undefined || keep === "") this.mirrorsBySource.delete(source);
    else if (previous !== keep) this.mirrorsBySource.set(source, keep);
  }

  /**
   * Mirror tracking is purely bookkeeping: the mirror is visible in DSH Web
   * through the session store itself. Never synthesize a "mirror created"
   * inbound message here (that would burn a spurious agent turn).
   */
  private recordMirror(binding: ChatBinding, changeType?: "add" | "update" | "delete"): void {
    const sessionId = binding.webMirrorSessionId;
    const source = `${binding.channel}:${binding.chatKey}`;
    if (changeType === "delete" || sessionId === undefined || sessionId === "") {
      this.removeMirrorsFor(source);
      return;
    }
    const current = this.bindings.get !== undefined ? this.bindings.get(binding.channel, binding.chatKey) : binding;
    if (current === undefined || current.webMirrorSessionId !== sessionId) {
      this.removeMirrorsFor(source);
      return;
    }
    const previous = this.mirrorsBySource.get(source);
    if (previous !== undefined && previous !== sessionId && this.knownMirrors.get(previous) === source) {
      this.knownMirrors.delete(previous);
    }
    this.knownMirrors.set(sessionId, source);
    this.mirrorsBySource.set(source, sessionId);
  }

  /**
   * Scan BindingStore for chats with webMirrorSessionId set and record any
   * new mirrors.
   */
  private scanForMirrors(): void {
    try {
      if (this.bindings.list === undefined) return;
      const observed = new Map<string, string>(), bySource = new Map<string, string>();
      for (const binding of this.bindings.list()) {
        if (binding.webMirrorSessionId !== undefined && binding.webMirrorSessionId !== "") {
          const source = `${binding.channel}:${binding.chatKey}`;
          observed.set(binding.webMirrorSessionId, source);
          bySource.set(source, binding.webMirrorSessionId);
        }
      }
      this.knownMirrors.clear(); this.mirrorsBySource.clear();
      for (const [sessionId, source] of observed) this.knownMirrors.set(sessionId, source);
      for (const [source, sessionId] of bySource) this.mirrorsBySource.set(source, sessionId);
    } catch {
      // BindingStore may not have list() in older versions — rely on events.
    }
  }

  /**
   * Check if a session is mirrored and available for Web access.
   * @param sessionId - The session ID to check
   */
  isSessionMirrored(sessionId: string): boolean {
    return this.knownMirrors.has(sessionId);
  }

  /**
   * Get the source chat key for a mirrored session.
   * @param sessionId - The session ID
   * @returns The original channel:chatKey or undefined if not mirrored
   */
  getMirrorSource(sessionId: string): string | undefined {
    return this.knownMirrors.get(sessionId);
  }

  /**
   * Send text message to Web GUI.
   * No-op: the Web GUI pulls content from DSH session events, not from adapter
   * calls. Kept only to satisfy the ChannelAdapter contract.
   */
  async sendText(_target: OutboundTarget, _text: string): Promise<void> {
    // The agent writes session events; the GUI renders them.
  }

  /**
   * Send summary card to Web GUI. No-op — see {@link sendText}.
   */
  async sendCard(_target: OutboundTarget, _card: SummaryCard): Promise<void> {
    // No-op by design.
  }

  /**
   * Stream text chunks to Web GUI.
   * The agent already writes chunks into the session; consume the iterable so
   * the producer never stalls on backpressure.
   */
  async streamText(_target: OutboundTarget, chunks: AsyncIterable<string>): Promise<void> {
    for await (const _chunk of chunks) {
      // Already delivered via session events.
    }
  }

  /**
   * Present interactive choice prompt.
   * No-op: the Web GUI renders choices through its own interaction system.
   */
  async promptChoice(
    _target: OutboundTarget,
    _prompt: ChoicePrompt,
    updateMessageId?: string,
    _signal?: AbortSignal,
  ): Promise<ChoiceResult> {
    return {
      choice: undefined,
      messageId: updateMessageId ?? `web-${Date.now()}`,
    };
  }

  /**
   * Close a menu/card in Web GUI. No-op — see {@link sendText}.
   */
  async closeMenu(_messageId: string, _summary: string): Promise<void> {
    // No-op by design.
  }
}
