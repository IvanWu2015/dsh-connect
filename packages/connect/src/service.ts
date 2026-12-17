/**
 * The `connect` service (`ctx.connect`): adapter registry, inbound routing,
 * authorization, and the proactive `notify` entry point for work arrangement.
 * @module dsh-connect/service
 */
import { Service, type Context } from "@deepseek-ai/cordis";
import { baseChatId } from "./chat-key.js";
import { readFileSync, existsSync } from "node:fs";
import { basename, join, dirname } from "node:path";
import type { ChannelAdapter, InboundMessage } from "./types.js";
import { AgentRunner, resolveConnectConfig, type ConnectConfig, type ResolvedConnectConfig } from "./runner.js";
import { BindingStore } from "./binding.js";
import { InteractionBridge } from "./interaction.js";
import { InboundDedup } from "./dedup.js";
import { withOutboundRetry, type RetryOptions } from "./retry.js";
import { ReminderStore, type ScheduledReminder } from "./scheduler.js";
import { ReminderLedger } from "./reminder-ledger.js";
import { messages } from "./i18n.js";

/** Minimal workspace registry face used by the connect service (typed loosely to avoid a hard dependency). */
interface WorkspaceRegistryLike {
  create?(path: string, title?: string): Promise<unknown>;
  resolveByPath?(path: string): Promise<{ attachSession?(sessionId: string): Promise<void> } | undefined>;
}

/** Shared configuration loaded from dsh.shared.config.json */
interface SharedConfig {
  workspace?: {
    defaultWorkDir?: string;
    additionalWorkspaces?: string[];
  };
  state?: {
    stateDir?: string;
  };
  mirror?: {
    autoCreate?: boolean;
  };
  language?: "zh" | "en";
}

/**
 * Load shared configuration from project root or current directory.
 *
 * Exported for the settings pane's provenance note: it needs to say *which*
 * keys a shared config is overriding, and answering that from a second copy of
 * this lookup would drift from the merge below the moment either changed.
 */
export function loadSharedConfig(): SharedConfig {
  const candidates = [
    join(process.cwd(), "dsh.shared.config.json"),
    join(dirname(process.cwd()), "dsh.shared.config.json"),
  ];
  
  for (const path of candidates) {
    if (existsSync(path)) {
      try {
        const raw = readFileSync(path, "utf8");
        return JSON.parse(raw);
      } catch {
        // Ignore parse errors, fall back to defaults
      }
    }
  }
  
  return {};
}

function runnerKey(channel: string, chatKey: string): string {
  return `${channel}\u0000${chatKey}`;
}

/**
 * Bounded retry for outbound delivery. Attempts are cheap; a few extra calls
 * on a permanent failure are preferable to silently dropping a message on a
 * transient one. streamText is deliberately excluded (see withOutboundRetry).
 */
const OUTBOUND_RETRY: RetryOptions = { attempts: 3, baseDelayMs: 250, maxDelayMs: 2000 };

export class ConnectService extends Service {
  readonly config: ResolvedConnectConfig;
  /**
   * General-settings keys a `dsh.shared.config.json` on this machine actually
   * sets, and which therefore win over whatever the profile says. Computed once
   * beside the merge so the two cannot disagree.
   */
  private readonly overriddenKeys: readonly string[];
  private readonly adapters = new Map<string, ChannelAdapter>();
  private readonly runners = new Map<string, AgentRunner>();
  private readonly bindings: BindingStore;
  private readonly interaction: InteractionBridge;
  /** Sliding-window duplicate guard for re-delivered inbound events. */
  private readonly dedup = new InboundDedup();
  /** Persistent chat-level reminders (`/remind`) + the delivery loop. */
  readonly reminders: ReminderStore;
  private reminderTimer?: NodeJS.Timeout;
  private reminderTick?: Promise<void>;
  private readonly reminderReceipts: ReminderLedger;
  private workspacesRegistered = false;

  constructor(ctx: Context, config: ConnectConfig | null = {}) {
    super(ctx, "connect");

    // The DSH loader constructs this class directly and passes `null` when the
    // plugin has no explicit config (no schema coercion on this path).
    config = config ?? {};

    // Load shared configuration and merge with provided config
    const sharedConfig = loadSharedConfig();
    const mergedConfig: ConnectConfig = {
      ...config,
      // Shared config takes precedence for workspace and state settings
      workDir: sharedConfig.workspace?.defaultWorkDir ?? config.workDir,
      workspaces: [
        ...(sharedConfig.workspace?.additionalWorkspaces ?? []),
        ...(config.workspaces ?? []),
      ],
      stateDir: sharedConfig.state?.stateDir ?? config.stateDir,
      language: sharedConfig.language ?? config.language,
      autoMirror: sharedConfig.mirror?.autoCreate ?? config.autoMirror,
    };
    
    // Only the general keys the *pane* shows — `stateDir` is overridden the
    // same way but is not a pane field, and reporting it would put a provenance
    // note on a row that does not exist.
    const overridden: string[] = [];
    if (sharedConfig.workspace?.defaultWorkDir !== undefined) overridden.push("workDir");
    if (sharedConfig.language !== undefined) overridden.push("language");
    if (sharedConfig.mirror?.autoCreate !== undefined) overridden.push("autoMirror");
    this.overriddenKeys = overridden;

    this.config = resolveConnectConfig(mergedConfig);
    this.bindings = new BindingStore(this.config.stateDir, this.ctx.logger);
    this.interaction = new InteractionBridge(
      ctx,
      this.adapters,
      this.bindings,
      this.config,
      // Which surface is mid-turn right now — see InteractionBridge's `isDriving`.
      (channel, chatKey) => this.runners.get(runnerKey(channel, chatKey))?.isDrivingTurn === true,
      // ...and WHICH session that turn belongs to — see `claimTarget` and `answerText`.
      (channel, chatKey) => this.runners.get(runnerKey(channel, chatKey))?.drivingSessionId,
    );
    this.reminders = new ReminderStore(this.config.stateDir);
    this.reminderReceipts = new ReminderLedger(this.config.stateDir);
    this.startReminderLoop();
  }

  /**
   * General-settings keys a shared config overrides on this machine. The pane
   * shows these rows as editable still, but annotates them, because a save that
   * appears to do nothing and explains nothing is the one outcome to avoid.
   */
  sharedOverrideKeys(): string[] {
    return [...this.overriddenKeys];
  }

  /** Poll the reminder store and deliver anything that has come due. */
  private startReminderLoop(): void {
    const CHECK_MS = 15_000;
    const timer = setInterval(() => {
      if (this.reminderTick !== undefined) return;
      const tick = Promise.resolve().then(() => this.fireDueReminders()).catch((error) => {
        this.ctx.logger?.error?.(`connect: reminder tick failed: ${String(error)}`);
      }).finally(() => {
        if (this.reminderTick === tick) this.reminderTick = undefined;
      });
      this.reminderTick = tick;
    }, CHECK_MS);
    timer.unref?.();
    this.reminderTimer = timer;
    try {
      // Cast: cordis Context.on is typed to a fixed event map; "dispose" is the
      // generic lifecycle event the host emits on teardown.
      (this.ctx as { on?: (event: string, cb: () => void) => void }).on?.("dispose", () => clearInterval(timer));
    } catch {
      // Host without the lifecycle event: the unref'd timer dies with the process.
    }
  }

  /** Reserve, deliver, then commit the fired marker. A persistent reservation
   * prevents an uncommitted message from being sent again after retry/restart. */
  private async fireDueReminders(): Promise<void> {
    const t = messages(this.config.language);
    for (const reminder of await this.reminders.due()) {
      const adapter = this.adapters.get(reminder.channel);
      if (adapter === undefined) continue;
      if (!this.reminderReceipts.claim(reminder)) {
        if (!this.reminderReceipts.releaseRemoved(reminder)) {
          this.ctx.logger?.warn?.(`connect: reminder delivery needs confirmation before retrying (${reminder.channel}/${reminder.chatKey})`);
          continue;
        }
        // Returning true for an already absent ledger means no transport is
        // authorized; a failed claim on an empty or blocked ledger must not send.
        continue;
      }
      try {
        await adapter.sendText(
          {
            chatKey: reminder.chatKey,
            chatType: reminder.chatType,
            ...(reminder.chatType === "group" && reminder.channel !== "web" && reminder.ownerKey !== ""
              ? { atUsers: [reminder.ownerKey] }
              : {}),
          },
          t.reminderFired(reminder.text),
        );
        if (!this.reminders.markFired(reminder.id)) {
          this.ctx.logger?.warn?.(`connect: reminder delivery not persisted (${reminder.channel}/${reminder.chatKey}); waiting for confirmation`);
        } else if (!this.reminderReceipts.complete(reminder)) {
          this.ctx.logger?.warn?.(`connect: reminder delivery ledger needs confirmation (${reminder.channel}/${reminder.chatKey})`);
        }
      } catch (error) {
        this.ctx.logger?.warn?.(`connect: reminder delivery failed (${reminder.channel}/${reminder.chatKey}): ${String(error)}`);
      }
    }
  }

  /** Expose the binding store so adapters (e.g. the web channel) can monitor mirror sessions. */
  get bindingStore(): BindingStore {
    return this.bindings;
  }

  /**
   * Register every connect work directory as a DSH workspace (idempotent).
   *
   * DSH's Web GUI groups sessions by workspace: a session is only visible
   * under a workspace when its header `cwd` matches the workspace path AND it
   * is present in the workspace's session account. Without this step the
   * Feishu-created `connect-*` sessions never appear in the Web GUI's
   * workspace browser, even though they live in the shared session store.
   *
   * This method also back-fills the workspace session account with every
   * session the bindings file already knows about, so history created before
   * this feature shows up too.
   */
  async ensureWorkspacesRegistered(): Promise<void> {
    if (this.workspacesRegistered) return;
    this.workspacesRegistered = true;
    const registry = this.ctx.get("workspaceRegistry") as WorkspaceRegistryLike | undefined;
    if (registry?.create === undefined || registry.resolveByPath === undefined) {
      // No workspace service in this DSH process — Web GUI grouping is unavailable.
      return;
    }

    // Deduplicate work dirs (case-insensitive on Windows).
    const seen = new Set<string>();
    const paths: string[] = [];
    for (const p of [this.config.workDir, ...this.config.workspaces]) {
      if (p === undefined || p === "") continue;
      const key = p.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      paths.push(p);
    }

    // 1) Make sure each work dir is a registered workspace.
    const workDirToWorkspace = new Map<string, { attachSession?(sessionId: string): Promise<void> }>();
    for (const p of paths) {
      try {
        await registry.create(p, basename(p));
      } catch {
        // Directory may not exist yet; resolveByPath below will just miss it.
      }
    }

    // 2) Attach every known session to the workspace matching its recorded workDir.
    for (const binding of this.bindings.list()) {
      const candidates = new Map<string, string>();
      if (binding.sessionId !== "") candidates.set(binding.sessionId, binding.sessionId);
      for (const s of binding.sessions ?? []) candidates.set(s.sessionId, s.workDir);
      for (const [sessionId, workDir] of candidates) {
        if (workDir === "") continue;
        try {
          const ws = await registry.resolveByPath(workDir);
          if (ws?.attachSession !== undefined) {
            const prior = workDirToWorkspace.get(workDir.toLowerCase());
            if (prior === undefined) workDirToWorkspace.set(workDir.toLowerCase(), ws);
            await ws.attachSession(sessionId as never);
          }
        } catch {
          // Best-effort: a session whose directory disappeared is skipped.
        }
      }
    }
  }

  /** Register a channel adapter; its inbound messages route through here. */
  registerAdapter(adapter: ChannelAdapter): void {
    if (this.adapters.has(adapter.id)) {
      throw new Error(`connect: channel "${adapter.id}" already registered`);
    }
    // Let a channel recover from a tap whose card id it can no longer route.
    //
    // Feishu's question cards expire, and a tap on an expired card may arrive after the prompt
    // was re-presented under a different card — so the adapter has no handler for that id even
    // though the question is still waiting. Reported live: 「显示选项」 replied 「已经不在这里
    // 等待了」 while the desktop showed the agent waiting, and the task was stuck for hours.
    //
    // The card id is not reliable; the chat is. So the adapter asks by chat and the bridge
    // redraws whatever is live there.
    const recoverable = adapter as { representForChat?: (chatId: string) => boolean };
    if (typeof recoverable.representForChat === "undefined") {
      // A Feishu chat id IS its chat key unless the chat is thread-isolated, in which case the
      // key carries a ":thread=" suffix. Try the bare id first (the common case), then any
      // thread-scoped key rooted at it.
      recoverable.representForChat = (chatId: string) => {
        if (this.interaction.represent(chatId)) return true;
        const prefix = chatId + ":thread=";
        for (const key of this.interaction.pendingChatKeys()) {
          if (key.startsWith(prefix)) return this.interaction.represent(key);
        }
        return false;
      };
    }
    // Wrap outbound delivery with bounded retry so transient channel failures
    // (network blips, 429/5xx) don't silently drop user-visible messages.
    const wrapped = withOutboundRetry(adapter, OUTBOUND_RETRY);
    this.adapters.set(adapter.id, wrapped);
    wrapped.onInbound((msg) => {
      void this.handleInbound(msg).catch((error) => {
        // Inbound handling runs detached; surface failures instead of letting
        // them become silent unhandled rejections.
        this.ctx.logger?.error?.(
          `connect: inbound handling failed (${msg.channel}/${msg.chatKey}): ${String(error)}`,
        );
      });
    });
  }

  /**
   * Tear a channel down: stop its adapter and dispose every runner it owns.
   *
   * Used when a settings change drops a channel from `channels[]`, so the old
   * transport must release its connection before a replacement (a reconfigured
   * version of the same channel) starts — two live Feishu long connections
   * would double-deliver every event.
   *
   * The adapter is removed from the map *first*: a teardown that throws must
   * still leave the channel unregistered, otherwise a partially stopped
   * adapter keeps receiving inbound traffic.
   *
   * Session locks are released by the runners; chat bindings and history are
   * left alone, so re-enabling the channel resumes the same conversations.
   */
  async unregisterAdapter(id: string): Promise<void> {
    const adapter = this.adapters.get(id);
    if (adapter === undefined) return;
    this.adapters.delete(id);

    // Reuse runnerKey for the channel prefix so the separator can't drift.
    const prefix = runnerKey(id, "");
    const doomed = [...this.runners].filter(([key]) => key.startsWith(prefix));
    for (const [key] of doomed) this.runners.delete(key);
    await Promise.all(
      doomed.map(([, runner]) =>
        runner.dispose().catch((error: unknown) => {
          this.ctx.logger?.warn?.(`connect: runner teardown failed (${id}): ${String(error)}`);
        }),
      ),
    );

    await adapter.stop().catch((error: unknown) => {
      this.ctx.logger?.warn?.(`connect: adapter teardown failed (${id}): ${String(error)}`);
    });
  }

  getAdapter(id: string): ChannelAdapter | undefined {
    return this.adapters.get(id);
  }

  /** Allowlist gate for inbound messages (users + chats). Empty list = allow all. */
  isAllowed(msg: InboundMessage): boolean {
    return this.isChatAllowed(msg.channel, msg.chatKey, msg.senderKey);
  }

  /**
   * Adapter-side pre-check (channel + chat key + sender key only, no message
   * object). Channel adapters call this *before* downloading message resources
   * so rejected senders' files never touch disk.
   */
  isChatAllowed(channel: string, chatKey: string, senderKey: string): boolean {
    // Per-channel lists, with the top-level `allowUsers`/`allowChats` as the
    // fallback for a channel that declares none.
    //
    // The channel dimension is not decoration: an `open_id` (`ou_…`) means
    // nothing to Telegram, whose user ids are numeric, and a Feishu `chat_id`
    // (`oc_…`) is not a DingTalk conversation id. One global list therefore
    // cannot be correct for two enabled channels at once — the ids from one are
    // simply absent from the other, so the tighter list either locks everyone
    // out of the second channel or (if the user adds both sets) never rejects
    // anyone. The previous code discarded `channel` outright.
    const perChannel = this.config.channelAccess?.[channel];
    // A channel block that declares the key at all wins — including an empty
    // list, which means "this channel allows everyone". `?? ` is therefore wrong
    // here: it would treat `[]` as absent and re-apply a restrictive global
    // fallback the user deliberately opted this channel out of.
    const users = perChannel?.allowUsers ?? this.config.allowUsers;
    const chats = perChannel?.allowChats ?? this.config.allowChats;
    if (users.length > 0 && !users.includes(senderKey)) return false;
    // Compare on the base chat id. Adapters that scope a conversation more
    // finely (Feishu `threadIsolation` → `chatId:thread=<rootId>`) hand this
    // method the plain chat id in their pre-download check but the encoded key
    // in the core re-check; without the reduction the pre-check lets the
    // message through and the core then drops every thread of an allowlisted
    // chat. `allowChats` is documented as chat ids, so the base id is the
    // right unit for it.
    if (chats.length > 0 && !chats.includes(baseChatId(chatKey))) return false;
    return true;
  }

  /** Entry point every adapter forwards normalized messages into. */
  async handleInbound(msg: InboundMessage): Promise<void> {
    if (!this.isAllowed(msg)) {
      // Logged on purpose: an allowlist that disagrees with an adapter's own
      // pre-check otherwise shows up only as "the bot silently ignores me".
      this.ctx.logger?.warn?.(
        `connect: inbound dropped by allowlist (${msg.channel}/${msg.chatKey} sender=${msg.senderKey})`,
      );
      return;
    }
    const adapter = this.adapters.get(msg.channel);
    if (adapter === undefined) return;

    // Channel SDKs can re-deliver the same event after a reconnect; skip the
    // duplicate so the user's message is not queued twice.
    if (this.dedup.isDuplicate(msg.channel, msg.chatKey, msg.replyRef)) {
      this.ctx.logger?.warn?.(`connect: dropped duplicate inbound (${msg.channel}/${msg.chatKey} msg=${msg.replyRef})`);
      return;
    }

    // A question (ask_user_question) is waiting on this chat: plain text is the
    // user's answer. Commands (starting with "/") still go to the runner so /stop
    // etc. keep working while the agent waits.
    //
    // Only consume the message when it actually became an answer. `answerText`
    // declines when the text decodes to nothing (empty after trimming) *and*
    // whenever any question is unanswered but the pending state has moved on —
    // and an unconditional `return` here swallowed the message in that case:
    // no answer recorded, no reply, and the user's only escape route from an
    // unresponsive card vanished into silence. Falling through to the normal
    // path is strictly better: the text still reaches the agent as a message.
    //
    // The answer must also belong to the session that is waiting. The chat's
    // binding can point at one session while another — the one the user is
    // actually talking in, and the one whose turn is blocked on the question —
    // is the pending owner; treating every text in the chat as its answer either
    // answers the wrong question or, more often, misses the right one and the
    // reply is queued as a brand-new turn (「回复文字没有用，像是处理成了下一个对话」).
    // `pendingFor` alone used to decide that, which is exactly the conflation.
    if (!msg.text.trim().startsWith("/") && this.interaction.pendingFor(msg.chatKey)) {
      const waitingSession = this.runners.get(runnerKey(msg.channel, msg.chatKey))?.drivingSessionId;
      if (this.interaction.answerOwnedText(msg.chatKey, msg.text, waitingSession, msg.senderKey)) return;
      this.ctx.logger?.warn?.(
        `connect: text reply was not usable as an answer (${msg.channel}/${msg.chatKey}); passing it to the runner`,
      );
    }

    // Make sure the DSH workspace registry knows about our work dirs and
    // sessions before the first runner spins up. Awaiting guarantees the
    // workspace exists before a new session is created and attached to it
    // (the registry flag makes subsequent calls a no-op).
    await this.ensureWorkspacesRegistered();

    this.routeInbound(msg);
  }

  /**
   * Route a message to the runner of its (channel, chatKey) pair, creating
   * the runner lazily. Also used to replay queued mirror-lock messages into
   * the runner of their own channel instead of whichever runner released
   * the lock.
   */
  private routeInbound(msg: InboundMessage): void {
    const key = runnerKey(msg.channel, msg.chatKey);
    let runner = this.runners.get(key);
    if (runner === undefined) {
      const adapter = this.adapters.get(msg.channel);
      if (adapter === undefined) return;
      runner = new AgentRunner(
        this.ctx,
        this.config,
        msg.channel,
        msg.chatKey,
        msg.chatType,
        adapter,
        this.bindings,
        this.adapters,
        (m) => this.routeInbound(m),
        this.reminders,
      );
      this.runners.set(key, runner);
    }
    runner.enqueue(msg);
  }

  /**
   * Proactive push for work arrangement: goals/jobs/schedule hooks call this to
   * deliver progress or completion notices back to a bound chat.
   */
  async notify(channel: string, chatKey: string, chatType: "p2p" | "group", markdown: string): Promise<void> {
    const adapter = this.adapters.get(channel);
    if (adapter === undefined) return;
    await adapter.sendText({ chatKey, chatType }, markdown);
  }

  /**
   * Broadcast a message to every bound chat. Admin-gated: requires a
   * non-empty `allowUsers` and a sender listed in it. Returns how many
   * chats received the message; per-chat delivery failures are skipped.
   */
  async broadcast(senderKey: string, markdown: string): Promise<{ ok: boolean; reason?: "disabled" | "not-admin"; count?: number }> {
    if (this.config.allowUsers.length === 0) return { ok: false, reason: "disabled" };
    if (!this.config.allowUsers.includes(senderKey)) return { ok: false, reason: "not-admin" };
    let count = 0;
    const seen = new Set<string>();
    for (const binding of this.bindings.list()) {
      const key = `${binding.channel}\u0000${binding.chatKey}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const adapter = this.adapters.get(binding.channel);
      if (adapter === undefined) continue;
      try {
        await adapter.sendText({ chatKey: binding.chatKey, chatType: binding.chatType }, markdown);
        count += 1;
      } catch (error) {
        this.ctx.logger?.warn?.(`connect: broadcast skipped (${binding.channel}/${binding.chatKey}): ${String(error)}`);
      }
    }
    return { ok: true, count };
  }
}
