/**
 * Per-chat agent driver: serializes inbound messages, creates/resumes the bound
 * DSH agent (with preset composition + model selection), and bridges two live
 * feeds into the adapter's streaming reply: the durable `session/event` stream
 * (turn, tool, todo and settlement events) and the transient
 * `agent/assistant-stream` frames that carry the model's deltas. Since
 * 0.1.5-rc.2 the deltas are no longer session events — `assistant/chunk` is
 * gone — so the two subscriptions are separate and both are required.
 * @module dsh-connect/runner
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { constants as fsConstants } from "node:fs";
import { copyFile, readFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { readDeliverableFile, readOutboundFile } from "./files.js";
import { collectPresentedFiles } from "./deliverables.js";
import {
  actionCardPlan,
  omitActionCardBlocks,
  stripActionCardBlocks,
  type ActionCardDecision,
  type ActionCardLabel,
  type ActionCardPlan,
  type ActionCardProposal,
  type ActionCardResult,
  type ActionCardsLike,
} from "./action-cards.js";
import type { Context } from "@deepseek-ai/cordis";
import { SessionId, type Session, type SessionEvent, type SessionStore } from "@deepseek-ai/dsh-session";
// `todo/write` and its `TodoItem` payload are declared by the todo tool, not by
// dsh-session: the base bundle merges them into `SessionEventMap` at build time,
// so this plugin only sees the event type if the declaring package is in the
// program. The base bundle always ships it, so this is a compile-time-only edge
// and the entry is erased (`import type`) — no runtime import of the tool.
import type { TodoItem } from "@deepseek-ai/dsh-tool-todo";
import { renderSubtasks } from "./subtasks.js";
import type { Agent, AgentHandle, AgentRegistry, ModelSelection } from "@deepseek-ai/dsh-agent";
import { createUserMessage, ReasoningEffortId, type ContentBlock } from "@deepseek-ai/dsh-llm";
import type { ChannelAdapter, ChoiceOption, InboundMessage, OutboundTarget, SummaryCard, TurnOutcome, TurnReason } from "./types.js";
import {
  createAsyncQueue,
  applyStreamChunk,
  applyToolCall,
  toolCallSummary,
  questionTextOf,
  summarizeTurn,
  isResumableFailure,
  classifyError,
  mapReason,
  showsLiveStatus,
  truncate,
  fmtTokens,
  textOf,
  type NotifyLevel,
  type StreamChunkLike,
  type StreamState,
} from "./stream.js";
import { helpText, parseCommand, type Command } from "./commands.js";
import { resolveStateDir } from "./state-dir.js";
import { menuTitle, rootMenuSections, reasonLabel, goalPhaseLabel, listWorkspaces, PROGRESS_PRESET_MS, type MenuId, type MenuItem } from "./menus.js";
import { MenuController, type MenuHost } from "./menu-controller.js";
import type { BindingStore, ChatBinding, ChatSessionRecord } from "./binding.js";
import { messages, type Language, type Messages } from "./i18n.js";
import {
  DEFAULT_LOCK_TIMEOUT_MS,
  acquire as lockAcquire,
  canWrite as lockCanWrite,
  isLockTimedOut as lockIsTimedOut,
  release as lockRelease,
  type QueuedMessage,
} from "./mirror-lock.js";
import { formatRemindAt, parseRemindTime, type ReminderStore } from "./scheduler.js";
import type { TeamRole, TeamStore } from "./team.js";
import {
  firstWorkspaceDirectory,
  workspaceDirectory,
  workspaceRows,
  type WorkspaceLike,
  type WorkspaceRegistryLike,
} from "./workspace-path.js";

export interface ConnectConfig {
  /** Agent preset id composed into each session; `undefined` = roster default. */
  agentPreset?: string;
  /** Absolute working directory for each bound agent; defaults to process cwd. */
  workDir?: string;
  /** Optional workspace directories offered by the `/dir` chooser. */
  workspaces?: string[];
  /** Vision-capable model used to describe images when the main model can't. */
  visionModel?: { provider: string; model: string };
  /** User-facing message language: `zh` (default) or `en`. */
  language?: Language;
  /** Fallback sender allowlist (open ids / user ids) for channels without their own. */
  allowUsers?: string[];
  /** Fallback chat allowlist for channels without their own. */
  allowChats?: string[];
  /**
   * Per-channel access control, keyed by channel id. A channel listed here uses
   * these lists *instead of* the top-level `allowUsers`/`allowChats`, because
   * identifiers are channel-specific and one global list cannot be right for two
   * channels at once.
   */
  channelAccess?: Record<string, { allowUsers?: string[]; allowChats?: string[] }>;
  stateDir?: string;
  /** Automatically create Web mirror for new sessions (default: true). */
  autoMirror?: boolean;
  /** Liveness heartbeat interval ms for the streaming card; 0 disables it (default: 60000). */
  streamHeartbeatMs?: number;
  /** Streaming reply detail. Default 'result' (final answer only) keeps chat cards short. */
  notifyLevel?: NotifyLevel;
  /** Proactive progress-notice interval ms: when a turn goes silent for this long, a standalone status card is sent (default: 300000 = 5 min; 0 disables). */
  progressTimeoutMs?: number;
  /** Compact the session automatically once context usage crosses `autoCompactThresholdPct` (default: false). */
  autoCompact?: boolean;
  /** Context-window usage percentage that triggers `autoCompact` (default: 80). */
  autoCompactThresholdPct?: number;
  /**
   * Retry a turn that ended because of a network/provider failure, every
   * `autoResumeIntervalMs`, until it settles (default: false).
   *
   * Only transient failures qualify — see `isResumableFailure`. A completed turn, a turn the
   * user stopped, and a blocked or budget-limited one are never resumed.
   */
  autoResume?: boolean;
  /** Interval between automatic resume attempts in ms (default: 120000, minimum 30000). */
  autoResumeIntervalMs?: number;
  /** Test-only: lift the 30 s floor on `autoResumeIntervalMs`. Never set in production. */
  allowShortResumeInterval?: boolean;
  /**
   * Opt-in team mode. Configured `allowUsers` become owners; invited users are
   * persisted in `team.json` and allowed by the connect service. Off by default
   * so the original "empty allowUsers = everyone allowed" behaviour is intact.
   */
  teamMode?: boolean;
  /**
   * Group conversation granularity. `shared` keeps the historical chat-scoped
   * session; `per-user` gives each sender their own DSH session and binding
   * within the same group (key suffix `:thread=user=<senderKey>`).
   */
  groupSessionMode?: "shared" | "per-user";
  /**
   * How long a streaming card can be trusted to still exist (ms).
   *
   * Not user configuration — it is Feishu's ten-minute card lifetime. It lives here only so
   * a test can shorten it: the rule it gates applies to turns longer than ten minutes, and
   * a test that has to hold a turn open for ten real minutes would never be written.
   */
  cardLifetimeMs?: number;
}

export interface ResolvedConnectConfig {
  agentPreset?: string;
  workDir?: string;
  workspaces: string[];
  visionModel?: { provider: string; model: string };
  language: Language;
  allowUsers: string[];
  allowChats: string[];
  /** Resolved per-channel access control; a missing channel falls back to the two above. */
  channelAccess: Record<string, { allowUsers?: string[]; allowChats?: string[] }>;
  stateDir?: string;
  autoMirror: boolean;
  streamHeartbeatMs: number;
  notifyLevel: NotifyLevel;
  progressTimeoutMs: number;
  autoCompact: boolean;
  autoCompactThresholdPct: number;
  /**
   * Resume a turn that ended abnormally — timeouts and transport failures — by retrying the
   * same request every `autoResumeIntervalMs` until it settles or the backoff runs out.
   *
   * Off by default, because retrying a failed run is a decision only the user can price: for
   * a metered model a silent retry is a silent charge.
   */
  autoResume: boolean;
  /** How long to wait between automatic resume attempts. Defaults to two minutes. */
  autoResumeIntervalMs: number;
  teamMode: boolean;
  groupSessionMode: "shared" | "per-user";
  /**
   * Test-only: skip the 30 s minimum on `autoResumeIntervalMs`.
   *
   * The floor protects production from a request loop against a provider that is down. A
   * test needs an interval it can actually wait out, and there is no other way to exercise
   * the retry without sleeping half a minute per attempt.
   */
  allowShortResumeInterval?: boolean;
  /** Test-only override of the streaming-card lifetime. See the ConnectConfig field. */
  cardLifetimeMs?: number;
}

/**
 * Pull each channel's own `allowUsers`/`allowChats` out of its config block.
 *
 * A channel appears in the result **only if its block declares one of the two
 * keys**. That distinction is load-bearing: `isChatAllowed` reads a
 * present-but-empty list as "this channel allows everyone", so recording every
 * channel unconditionally would silently opt each one out of the top-level
 * fallback the user set for it.
 *
 * Strings are filtered rather than trusted because this reads raw profile YAML
 * and a stray `null` in a hand-edited list would otherwise become a list entry
 * that can never match a sender.
 */
function collectChannelAccess(config: ConnectConfig): Record<string, { allowUsers?: string[]; allowChats?: string[] }> {
  const out: Record<string, { allowUsers?: string[]; allowChats?: string[] }> = {};
  const strings = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : undefined;
  for (const [channel, block] of Object.entries(config)) {
    if (block === null || typeof block !== "object" || Array.isArray(block)) continue;
    const entry = block as { allowUsers?: unknown; allowChats?: unknown };
    const allowUsers = strings(entry.allowUsers);
    const allowChats = strings(entry.allowChats);
    if (allowUsers === undefined && allowChats === undefined) continue;
    // Preserve which key was actually declared. Turning an absent key into []
    // makes that channel opt out of the top-level fallback independently for
    // users and chats (e.g. feishu.allowChats must not erase global allowUsers).
    out[channel] = {
      ...(allowUsers === undefined ? {} : { allowUsers }),
      ...(allowChats === undefined ? {} : { allowChats }),
    };
  }
  return out;
}

export function resolveConnectConfig(config: ConnectConfig): ResolvedConnectConfig {
  return {
    agentPreset: config.agentPreset,
    workDir: typeof config.workDir === "string" && config.workDir.trim() !== "" ? config.workDir : undefined,
    workspaces: config.workspaces ?? [],
    visionModel: config.visionModel,
    language: config.language ?? "zh",
    allowUsers: config.allowUsers ?? [],
    allowChats: config.allowChats ?? [],
    // Per-channel access control, collected from each channel's OWN config block
    // (`feishu.allowUsers`, `telegram.allowUsers`, …) because that is where the
    // pane puts them and where a per-channel setting belongs: the ids are
    // channel-specific, so a Feishu `ou_…` list is not a Telegram one.
    //
    // Only channels that actually declare a key appear here. That distinction is
    // load-bearing: `isChatAllowed` treats a present-but-empty list as "this
    // channel allows everyone", so recording a channel that never configured
    // access would silently opt it out of the global fallback.
    channelAccess: collectChannelAccess(config),
    stateDir: config.stateDir,
    autoMirror: config.autoMirror ?? true, // Enabled by default
    streamHeartbeatMs: config.streamHeartbeatMs ?? 60_000,
    notifyLevel: config.notifyLevel ?? "result",
    progressTimeoutMs: config.progressTimeoutMs ?? 5 * 60_000, // Proactive progress notice after 5 min of silence
    autoCompact: config.autoCompact ?? false, // Off by default: compaction rewrites history, so it is opted into
    // Clamped to 1–99 so a nonsense value cannot mean "compact on every turn"
    // (0) or "never, even when the window is full" (100+).
    autoCompactThresholdPct: Math.min(99, Math.max(1, Math.round(config.autoCompactThresholdPct ?? 80))),
    // Off unless asked for: a silent retry of a failed run is a silent charge on a metered
    // model, so enabling it has to be a deliberate act.
    autoResume: config.autoResume ?? false,
    teamMode: config.teamMode ?? false,
    groupSessionMode: config.groupSessionMode === "per-user" ? "per-user" : "shared",
    // Clamped to at least 30s. A tiny interval would turn a hard-down provider into a
    // request loop, which is the opposite of what a flaky-network retry is for. The clamp is
    // lifted only for tests, which cannot otherwise wait out a 30 s interval.
    autoResumeIntervalMs: config.allowShortResumeInterval === true
      ? Math.max(0, Math.round(config.autoResumeIntervalMs ?? 120_000))
      : Math.max(30_000, Math.round(config.autoResumeIntervalMs ?? 120_000)),
    allowShortResumeInterval: config.allowShortResumeInterval,
    // Carried through so a test can drive a "long turn" without waiting ten real minutes.
    ...(config.cardLifetimeMs === undefined ? {} : { cardLifetimeMs: config.cardLifetimeMs }),
  };
}

interface ActiveTurn {
  firstSeq: number;
  chunks: ReturnType<typeof createAsyncQueue<string>>;
  lastText: string;
  reasoning: boolean;
  /** Whether the thinking hint has been emitted for this turn. */
  hintPushed: boolean;
  /** Block index of the last content pushed into the chunk queue. */
  lastIndex: number | undefined;
  /** Whether any content has been pushed into the chunk queue. */
  pushedAny: boolean;
  /** Turn wall-clock start (for the liveness heartbeat). */
  startedAt: number;
  /** Last time a chunk/status line was pushed (for the liveness heartbeat). */
  lastPushAt: number;
  /** Latest user-visible milestone (thinking / last tool call) for the proactive progress notice. */
  milestone?: string;
  /** Number of tool calls observed in this turn (for the step counter). */
  toolCount: number;
  /** Last tool name that pushed a status line (dedupes repeat tool calls). */
  lastToolName?: string;
  /** Latest observed context usage (input tokens) and window, for the proactive compaction nudge. */
  contextSize?: number;
  contextWindow?: number;
  /** Whether the proactive context-high nudge was already sent this turn (dedupe). */
  contextNudged: boolean;
  /** User confirmed compaction while the turn was still running — run it once the turn ends. */
  compactAfterTurn: boolean;
}
interface ReminderView {
  id: string;
  kind: string;
  prompt: string;
  scheduledAt: string;
  everySeconds?: number;
}

/** Lightweight fold of `schedule/change` events (create / delete / dispatch). */
function foldReminders(events: readonly SessionEvent[]): ReminderView[] {
  const active = new Map<string, ReminderView>();
  for (const e of events) {
    // `schedule/change` is a plugin-extended event type outside dsh-session's map.
    const evt = e as unknown as { type: string; data: unknown };
    if (evt.type !== "schedule/change") continue;
    const d = evt.data as {
      version?: number;
      operation?: string;
      id?: string;
      schedule?: { id: string; kind: string; prompt: string; scheduledAt: string; everySeconds?: number };
      acceptedAt?: string;
    };
    if (d.version !== 1) continue;
    if (d.operation === "create" && d.schedule !== undefined) {
      active.set(d.schedule.id, {
        id: d.schedule.id,
        kind: d.schedule.kind,
        prompt: d.schedule.prompt,
        scheduledAt: d.schedule.scheduledAt,
        everySeconds: d.schedule.everySeconds,
      });
    } else if (d.operation === "delete" && d.id !== undefined) {
      active.delete(d.id);
    } else if (d.operation === "dispatch" && d.id !== undefined) {
      const rec = active.get(d.id);
      if (rec === undefined) continue;
      if (rec.kind === "every" && rec.everySeconds !== undefined && d.acceptedAt !== undefined) {
        const next = Date.parse(d.acceptedAt) + rec.everySeconds * 1000;
        active.set(d.id, { ...rec, scheduledAt: new Date(next).toISOString() });
      } else {
        active.delete(d.id);
      }
    }
  }
  return [...active.values()];
}

/** Sniff an image's media type from its magic bytes (defaults to PNG). */
function detectImageMediaType(buf: Buffer): "image/png" | "image/jpeg" | "image/webp" | "image/gif" {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (buf.length >= 6 && buf.toString("ascii", 0, 3) === "GIF") return "image/gif";
  return "image/png";
}

/** Compare two work-directory paths ignoring trailing slashes and case (Windows). */
function sameDir(a: string, b: string): boolean {
  return a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();
}


/** How often the proactive progress watchdog re-checks whether a status card is due (ms). */
const PROGRESS_WATCHDOG_CHECK_MS = 15_000;

/**
 * The slice of the host `agentPresets` service this runner uses.
 *
 * `list` is optional because it is consulted only while recovering from an
 * unusable configured id: a host that does not expose it still gets
 * {@link FALLBACK_PRESET_ID} tried on its own.
 */
interface PresetService {
  resolve(id?: string): Promise<{ id: string; broken?: string }>;
  list?(): Promise<Array<{ id: string; broken?: string }>>;
  mount(agentCtx: Context, id: string): Promise<unknown>;
}

/**
 * Preset composed when the configured one cannot be used.
 *
 * `standard` is the roster's general-purpose preset and ships in every build,
 * so it is the safest thing to fall back to. The roster still gets asked first
 * — if it disagrees the first mountable row wins, and only a roster with no
 * usable row at all leaves the agent uncomposted.
 */
const FALLBACK_PRESET_ID = "standard";

/** How a preset id reads in a log line: a quoted id, or the roster's default. */
function describePreset(id: string | undefined): string {
  return id === undefined || id === "" ? "the roster default" : JSON.stringify(id);
}

export class AgentRunner implements MenuHost {
  private readonly queue: InboundMessage[] = [];
  private running = false;
  private turnFinished?: () => void;
  /** Resolves when this runner's current work (including turns waiting on a lock) drains. */
  readonly turnSettled = new Promise<void>(resolve => { this.turnFinished = resolve; });

  /**
   * Is a turn being driven by this runner right now?
   *
   * Used to route a question to the surface the user is actually typing in: a session can
   * be reachable from a chat and from the Web GUI mirror at once, and only the busy one is
   * where they are looking.
   */
  get isDrivingTurn(): boolean {
    return this.running;
  }
  /**
   * The session this runner is turning right now, if it is turning one.
   *
   * A chat can reach several sessions over its lifetime — its binding moves on, `/model`
   * resets the agent, a fresh session is created — and a question may belong to any of them.
   * Which one is the user actually talking in is answered by the runner that is doing the
   * work, not by the binding, which may already point somewhere else. The interaction
   * bridge uses this to claim a question for the right chat and to route a typed reply to
   * the right session instead of queueing it as a new turn.
   */
  get drivingSessionId(): string | undefined {
    if (!this.running) return undefined;
    const id = this.agent?.id ?? this.drivingAgentId;
    return id === undefined || id === "" ? undefined : String(id);
  }
  /** Set by `dispose()`; makes the runner permanently inert. */
  private disposed = false;
  private agent?: Agent;
  private handle?: AgentHandle;
  /**
   * The session this runner's current turn belongs to, set before the turn begins.
   *
   * `this.agent` is only assigned once the turn's session has been resolved, and the
   * interaction bridge may ask which session is being driven while a turn is still starting
   * (its first question can only arrive after that, but a `/model` reset mid-flight leaves
   * `agent` briefly unset). Recording the id at turn start keeps the answer honest.
   */
  private drivingAgentId?: string;
  private turn?: ActiveTurn;
  /** Files declared by DSH 0.4's `present` tool during the current turn (path → descriptor). */
  private readonly presentedFiles = new Map<string, { path: string; description?: string }>();
  workDir: string;
  language: Language;
  notifyLevel: NotifyLevel;
  progressTimeoutMs: number;
  /** Compact automatically once context usage crosses `autoCompactThresholdPct`. */
  autoCompact: boolean;
  /** Context-window usage percentage that triggers auto-compaction. */
  autoCompactThresholdPct: number;
  /** Resume turns that ended on a transient network/provider failure. */
  autoResume: boolean;
  /** Interval between those resume attempts. */
  autoResumeIntervalMs: number;
  t: Messages;
  private readonly menu: MenuController;

  constructor(
    readonly ctx: Context,
    private readonly config: ResolvedConnectConfig,
    readonly channel: string,
    readonly chatKey: string,
    private readonly chatType: "p2p" | "group",
    readonly adapter: ChannelAdapter,
    readonly bindings: BindingStore,
    private readonly adapters?: Map<string, ChannelAdapter>,
    /**
     * Route a replayed queued message back into the runner of its own channel
     * (wired by ConnectService). Without it, replayed messages would run in
     * whichever runner happened to release the lock.
     */
    private readonly requeue?: (msg: InboundMessage) => void,
    /** Persistent chat-level reminders (`/remind`), wired by ConnectService. */
    private readonly reminders?: ReminderStore,
    /** Durable team membership, invitations and usage (created by ConnectService). */
    readonly team?: TeamStore,
  ) {
    this.workDir = config.workDir ?? this.resolveDefaultWorkDir();
    // A per-chat language override (set via the settings menu) wins over config.
    const stored = this.bindings.get(channel, chatKey);
    this.language = stored?.language ?? config.language ?? "zh";
    this.notifyLevel = stored?.notifyLevel ?? config.notifyLevel;
    this.progressTimeoutMs = stored?.progressTimeoutMs ?? config.progressTimeoutMs;
    // Per-chat overrides, like the other two above, so /autocompact can change
    // it for one chat without touching the profile.
    this.autoCompact = stored?.autoCompact ?? config.autoCompact;
    this.autoCompactThresholdPct = stored?.autoCompactThresholdPct ?? config.autoCompactThresholdPct;
    this.autoResume = config.autoResume;
    this.autoResumeIntervalMs = config.autoResumeIntervalMs;
    // A Feishu platform constant, overridable through the resolved config only so tests
    // can drive a "long turn" without waiting ten real minutes.
    this.cardLifetimeMs = config.cardLifetimeMs ?? AgentRunner.CARD_LIFETIME_MS;
    this.t = messages(this.language);
    this.menu = new MenuController(this);
  }

  menuTitle(menuId: MenuId): string {
    return menuTitle(menuId, this.t);
  }

  rootMenuSections(): readonly { title: string; ids: readonly string[]; columnsPerRow?: number }[] {
    return rootMenuSections(this.t);
  }

  private reasonLabel(reason: TurnReason): string {
    return reasonLabel(reason, this.t);
  }

  /** Prefer the user's first DSH workspace over the process cwd as default. */
  private resolveDefaultWorkDir(): string {
    const registry = this.ctx.get("workspaceRegistry") as WorkspaceRegistryLike | undefined;
    return firstWorkspaceDirectory(registry) ?? process.cwd();
  }

  /**
   * Tear the runner down for good — the counterpoint to `enqueue`.
   *
   * Called when the runner's channel adapter is deactivated (a settings change
   * removed that channel from `channels[]`) or the service shuts down. The
   * runner is inert afterwards: `enqueue` drops work and the drain loop stops
   * before its next turn. `ConnectService` deletes its map entry, so a later
   * message builds a fresh runner instead of reviving this one.
   *
   * `queuedMessages` is cleared rather than replayed: those messages belong to
   * a channel that no longer has an adapter to answer on, so replaying them
   * would run agent turns whose output has nowhere to go.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.activeCompaction?.abort();
    this.pauseWake?.();
    this.queue.length = 0;
    await this.disposeAgent();
    const binding = this.bindings.get(this.channel, this.chatKey);
    if (binding !== undefined && binding.lockOwner !== undefined) {
      this.bindings.put({ ...lockRelease(binding), queuedMessages: [] });
    }
  }

  enqueue(msg: InboundMessage): void {
    if (this.disposed) return;
    const command = parseCommand(msg.text);
    if (command.kind !== "message") {
      // Command handlers touch the adapter directly (no per-call catch) — a
      // transient channel error here must never become an unhandled rejection
      // (Node ≥ 15 crashes the process on those by default).
      void this.handleCommand(command, msg).catch((error) => {
        this.log(`connect: command ${command.kind} failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    // A task is already running (or queued): tell the user they can append a
    // note to the in-flight task with /ps instead of queueing a brand-new turn
    // behind it. The message still queues as before.
    // Did this message have to wait? It waits when a turn is running, or when another message
    // is already ahead of it. Recorded here because that is the only moment the answer is
    // knowable — once the turn starts, the queue has been shifted and the count is zero.
    const waited = this.running || this.queue.length > 0;
    if (this.running) {
      const hint = this.t.busyHint(truncate(msg.text, 20));
      void this.adapter.sendText(this.target(msg), hint).catch(() => undefined);
    }
    this.queue.push(waited ? { ...msg, queuedAt: Date.now() } : msg);
    void this.drain();
  }

  /** Route one live session event to the active turn's chunk queue. */
  onSessionEvent(session: Session, event: SessionEvent): void {
    const turn = this.turn;
    if (turn === undefined) return;
    if (this.agent === undefined || session.id !== this.agent.id) return;
    if (event.seq < turn.firstSeq) return;
    // Capture a `present` declaration live as well as from the final read:
    // auto-compaction after the turn can shadow earlier events in the log.
    if ((event as { type: string }).type === "deliverables/presented") {
      for (const file of collectPresentedFiles([event], turn.firstSeq)) {
        const resolved = isAbsolute(file.path) ? file.path : join(this.workDir, file.path);
        this.presentedFiles.set(resolved, { ...file, path: resolved });
      }
      return;
    }

    // Track context usage while the turn runs so we can nudge the user to
    // compact before the window fills up (deduped to one nudge per turn).
    if (event.type === "request/context") {
      if (this.lastContextAgentId !== undefined && this.lastContextAgentId !== session.id) {
        this.lastContextSize = undefined;
        this.lastContextWindow = undefined;
      }
      this.lastContextAgentId = session.id;
      if (typeof event.data.contextWindow === "number") {
        turn.contextWindow = event.data.contextWindow;
        // Mirrored onto the runner: the turn object is discarded at turn end,
        // but auto-compaction runs after that and needs the last measurement.
        this.lastContextWindow = event.data.contextWindow;
      }
      this.maybeNudgeContext(turn);
      return;
    }
    if (event.type === "assistant/message") {
      const usage = (event.data as { usage?: { inputTokens?: number } }).usage;
      if (usage !== undefined && typeof usage.inputTokens === "number") {
        turn.contextSize = usage.inputTokens;
        this.lastContextSize = usage.inputTokens;
        this.lastContextAgentId = session.id;
        this.maybeNudgeContext(turn);
      }
    }

    // A decomposed task: show the plan, then keep it current.
    //
    // This used to be read only on demand (`/task`), which meant a long run showed no
    // plan at all unless the user thought to ask — and by then the useful moment had
    // passed. The list is posted once when the decomposition first appears, and every
    // later write edits that same message rather than adding bubbles, because a plan
    // that re-posts itself is noise rather than progress.
    if (event.type === "todo/write") {
      const todos = [...(event.data.todos as TodoItem[])];
      // Remembered so the end of the turn can re-render from the latest known state: the last
      // write the agent emits is not necessarily the state the turn ends in.
      this.lastTodos = todos;
      this.publishSubtasks(todos);
      return;
    }

    if (event.type === "tool/call") {
      const name = event.data.name as string | undefined;
      if (typeof name !== "string" || name === "") return;
      const summary = toolCallSummary(event.data.arguments);
      turn.toolCount += 1;
      // The milestone the /status report and the progress reminder read. It is
      // deliberately NOT the tool name: a "🔧 调用工具 pwsh" line is the activity
      // detail the quiet levels suppress, so naming the tool here would smuggle
      // the one thing the user removed into the one message they kept. What the
      // reminder is for is "work is still happening", which a count conveys
      // without re-listing the tools.
      //
      // The one exception is a question, which is not activity but a *request*
      // aimed at the user — dropping it would hide the fact that the bot is
      // waiting on them.
      if (name === "ask_user_question") {
        turn.milestone = this.t.questionToolCall(questionTextOf(event.data.arguments));
      } else {
        turn.milestone = this.t.toolProgress(turn.toolCount);
      }
      // Mirrored onto the runner so a reminder that fires after the turn object is
      // gone still reports the real milestone instead of falling back to 「思考中」.
      this.lastMilestone = turn.milestone;
      // Only `full` narrates tool activity. `important` and `result` show the
      // final answer at turn end and nothing in between — a `🔧 调用工具 …` line
      // is live activity, not a milestone, and the user asked for it to go.
      // `turn.milestone` above is still updated before this: the milestone is
      // what the /status report reads, so dropping the *line* must not drop the
      // state that makes /status useful.
      if (!showsLiveStatus(this.notifyLevel)) return;
      // Keep the streaming card short: push a status line only once per distinct
      // tool (not once per call, which would log "tool #51" spam), and label it
      // with the tool name rather than a running counter.
      if (turn.lastToolName === name) return;
      turn.lastToolName = name;
      // Only `full` gets here, so the summary is always shown — the old
      // `notifyLevel === 'full' ? summary : undefined` guard is now unreachable
      // and its ternary would just be a second, silently wrong copy of the gate.
      const label = name === 'ask_user_question'
        ? this.t.questionToolCall(questionTextOf(event.data.arguments))
        : this.t.toolCalling(name, summary);
      applyToolCall(turn, label);
    }
  }

  /**
   * Show the subtask list, and keep it current in place.
   *
   * The first write posts the list; every later write edits that same message. Editing
   * rather than re-posting is the whole point — a plan that arrives as a new bubble every
   * time a step completes buries the conversation, and the user asked for the list to be
   * *updated*, not repeated.
   *
   * Runs at every notification level, for the same reason the progress reminder does: the
   * plan is not live activity chatter, it is the shape of the work, and a user who chose
   * a quiet level chose to stop hearing about individual tool calls — not to be left
   * guessing what the task actually consists of.
   */
  /**
   * Post the progress reminder, or rewrite the one already on screen.
   *
   * Reported from a turn left running overnight: 「一晚上会堆积无数的提醒」. The watchdog was
   * appending a fresh message every interval, so a 13.6-hour turn produced over 160
   * near-identical bubbles — each one repeating the elapsed time and the current milestone.
   * The information in the last one supersedes every earlier one, which makes the earlier
   * ones pure noise.
   *
   * The first notice posts and remembers its id; every later one rewrites that message. A
   * channel that cannot edit text keeps posting, which is the old behaviour rather than a
   * regression — and if the edit fails the id is dropped so the next notice starts a fresh
   * message instead of editing something that no longer exists.
   */
  private publishProgressNotice(target: OutboundTarget, text: string): void {
    const edit = this.adapter.updateText;
    const post = this.adapter.sendTextWithId;
    const send = (): void => {
      if (post === undefined) {
        // No way to learn the id: keep the old behaviour rather than dropping the notice.
        void this.adapter.sendText(target, text).catch((error: unknown) => {
          this.warn(`connect: progress reminder could not be delivered to ${this.channel}/${this.chatKey}: ${String(error)}`);
        });
        return;
      }
      void post
        .call(this.adapter, target, text)
        .then((sent) => {
          this.progressNoticeId = sent.messageId;
        })
        .catch((error: unknown) => {
          this.warn(`connect: progress reminder could not be delivered to ${this.channel}/${this.chatKey}: ${String(error)}`);
        });
    };
    if (this.progressNoticeId !== undefined && edit !== undefined) {
      const id = this.progressNoticeId;
      void edit.call(this.adapter, id, text).catch((error: unknown) => {
        // The rewrite failed. This USED to drop the notice on the floor: the id was
        // cleared and the function returned, so the report the user configured silently
        // stopped arriving — which is the reported symptom of "nothing after five minutes".
        //
        // A failed rewrite must fall back to posting, and must say so. The reminder's one
        // job is to be read; losing it to a failed edit is the failure mode it exists to
        // avoid, and it was reintroduced by the very change meant to stop the flooding.
        if (this.progressNoticeId === id) this.progressNoticeId = undefined;
        this.warn(
          `connect: rewriting the progress reminder failed (${String(error)}); posting a new one for ${this.chatKey}`,
        );
        send();
      });
      return;
    }
    send();
  }

  /**
   * The list body plus the time it was last accurate.
   *
   * Measured on a real session: the agent calls `todo_write` rarely — one stretch had 224
   * tool calls between writes, with the card showing "0 done" throughout. The card was not
   * wrong, it was *old*: it can only reflect what the agent last reported, and the agent
   * does not re-report after every step. The user read that as "the progress stopped
   * updating" (「实际可能已经到了第5步」), which is the reasonable reading of a live-looking
   * list that is an hour out of date.
   *
   * So the card says how old it is. What it must NOT do is guess: inferring progress from
   * tool activity would mean inventing which step a tool call belongs to, and a plan that
   * states a status the agent never reported is worse than one that admits its age.
   */
  private subtaskBody(body: string): string {
    const at = new Date().toLocaleTimeString(this.language === "en" ? "en-GB" : "zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    return `${body}\n${this.t.subtasksUpdatedAt(at)}`;
  }

  private publishSubtasks(todos: readonly TodoItem[]): void {
    const rendered = renderSubtasks(todos);
    if (rendered === undefined) return;
    // Nothing the user can see changed: a rewrite would be an API call that redraws
    // identical text, and on a fast-moving turn those add up.
    if (rendered.key === this.lastSubtasksKey) return;
    this.lastSubtasksKey = rendered.key;
    const target: OutboundTarget = { chatKey: this.chatKey, chatType: this.chatType };
    const post = this.adapter.sendCardWithId;
    const edit = this.adapter.updateCard;
    // Without a way to post-with-id there is nothing to edit later, so the plan is
    // posted once and left at that — losing the updates is better than losing the list.
    if (this.subtasksMessageId === undefined || edit === undefined) {
      // Only the first write posts. These writes arrive back-to-back, so without this the
      // send has not resolved when the next one runs, `subtasksMessageId` is still
      // undefined, and a decomposed task gets one card per todo/write — the exact noise
      // this feature exists to avoid.
      if (this.subtasksPosting) {
        // Coalesce: keep only the newest render, so the state shown once the id lands is
        // the current one rather than whichever happened to arrive first.
        this.subtasksPending = { key: rendered.key, todos: [...todos] };
        return;
      }
      this.subtasksPosting = true;
      if (post === undefined) {
        void this.adapter
          .sendCard(target, { markdown: this.subtaskBody(rendered.body) })
          .catch(() => undefined)
          .finally(() => {
            this.subtasksPosting = false;
          });
        return;
      }
      void (async () => {
        try {
          const sent = await post.call(this.adapter, target, { markdown: this.subtaskBody(rendered.body) });
          if (this.subtasksMessageId === undefined) this.subtasksMessageId = sent.messageId;
        } catch (error) {
          this.warn(`connect: subtask list could not be delivered to ${this.channel}/${this.chatKey}: ${String(error)}`);
        } finally {
          this.subtasksPosting = false;
          // Converge on the newest state that arrived while the post was in flight. It is
          // re-entered through the normal path rather than edited here, so the id, the
          // "nothing changed" check and the failure handling all stay in one place — the
          // earlier replay duplicated that logic and lost the update when the guard above
          // had already recorded the key.
          const pending = this.subtasksPending;
          this.subtasksPending = undefined;
          if (pending !== undefined) {
            this.lastSubtasksKey = undefined;
            this.publishSubtasks(pending.todos);
          }
        }
      })();
      return;
    }
    const id = this.subtasksMessageId;
    void edit
      .call(this.adapter, id, { markdown: this.subtaskBody(rendered.body) })
      .catch((error: unknown) => {
        // The card could not be edited — deleted, or an id from a previous process.
        //
        // Clearing the id was all this used to do, so the list stayed frozen at whatever the
        // old card said until some LATER write happened to arrive. Reported: a card showing
        // 「0/9 已完成」 and 「更新于 11:47」 while the session had already recorded 5/9 at 12:03.
        // When no further write comes — the turn ended, or the agent went quiet — the stale
        // card is the last thing the user ever sees, with nothing saying it is stale.
        //
        // So converge immediately: clear the id and post the current state as a new card.
        // A second card is a small price for telling the truth; a silently frozen plan is not.
        this.warn(
          "connect: subtask card " + id + " could not be updated (" +
            (error instanceof Error ? error.message : String(error)) +
            "); reposting the current list",
        );
        if (this.subtasksMessageId === id) this.subtasksMessageId = undefined;
        this.lastSubtasksKey = undefined;
        this.publishSubtasks(todos);
      });
  }


  /**
   * Proactive context-high nudge: when the turn's observed context usage
   * crosses the compaction threshold, ask the user (once per turn) whether to
   * compact now, instead of waiting until the turn ends to report it.
   */
  private maybeNudgeContext(turn: ActiveTurn): void {
    if (turn.contextNudged) return;
    const size = turn.contextSize;
    const window = turn.contextWindow;
    if (size === undefined || window === undefined || window <= 0) return;
    const pct = Math.round((size / window) * 100);
    if (pct < AgentRunner.COMPACT_THRESHOLD_PCT) return;
    turn.contextNudged = true;
    void (async () => {
      const target: OutboundTarget = { chatKey: this.chatKey, chatType: this.chatType };
      const nudge = this.t.contextHighPrompt(pct);
      try {
        if (await this.confirmAction(target, nudge)) {
          if (this.agent?.status === "running" || this.running) {
            // Compaction needs an idle agent; run it right after this turn ends.
            turn.compactAfterTurn = true;
            await this.adapter.sendText(target, this.t.compactQueued);
          } else {
            await this.compact(target);
          }
        } else {
          await this.adapter.sendText(target, this.t.actionCancelled);
        }
      } catch (error) {
        this.log(`connect: context nudge failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    })();
  }

  private target(msg: InboundMessage): OutboundTarget {
    return {
      chatKey: this.chatKey,
      chatType: this.chatType,
      // Adapters use this to bind a prompt to the member being answered. It is
      // required in per-user groups and for detached action-card prompts, whose
      // async continuation is no longer inside the inbound handler's context.
      senderKey: msg.senderKey,
      ...(msg.replyRef === undefined ? {} : { replyRef: msg.replyRef }),
    };
  }

  /** Completion-card target: in groups, @ the requester so they notice the result. */
  private taskTarget(msg: InboundMessage): OutboundTarget {
    return this.chatType === "group"
      ? { ...this.target(msg), atUsers: [msg.senderKey] }
      : this.target(msg);
  }

  /** Send the one-time welcome card on a chat's first message (persisted marker). */
  private async maybeSendWelcome(msg: InboundMessage): Promise<void> {
    const binding = this.bindings.get(this.channel, this.chatKey);
    if (binding !== undefined && binding.welcomedAt !== undefined) return;
    const base = binding ?? {
      channel: this.channel,
      chatKey: this.chatKey,
      chatType: this.chatType,
      sessionId: "",
      ownerKey: msg.senderKey,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      sessions: [],
    };
    this.bindings.put({ ...base, welcomedAt: Date.now(), lastActiveAt: Date.now() });
    await this.adapter
      .sendCard(this.target(msg), { markdown: `${this.t.welcomeTitle}\n\n${this.t.welcomeBody(this.workDir)}` })
      .catch(() => undefined);
  }

  /** Pick the localized advice text for a failed turn. */
  private errorAdvice(detail: string): string {
    switch (classifyError(detail)) {
      case "permission":
        return this.t.errorAdvicePermission;
      case "network":
        return this.t.errorAdviceNetwork;
      case "model":
        return this.t.errorAdviceModel;
      default:
        return this.t.errorAdviceGeneric;
    }
  }

  /** Present a destructive-action confirmation; true only when the user confirms. */
  async confirmAction(target: OutboundTarget, promptText: string, messageId?: string): Promise<boolean> {
    const { choice } = await this.adapter.promptChoice(
      target,
      {
        title: this.t.confirmTitle,
        description: promptText,
        options: [
          { id: "confirm:yes", label: this.t.confirmYes },
          { id: "confirm:no", label: this.t.confirmNo },
        ],
      },
      messageId,
    );
    return choice === "confirm:yes";
  }

  private async drain(): Promise<void> {
    if (this.running || this.disposed) return;
    this.running = true;
    try {
      while (this.queue.length > 0 && !this.disposed) {
        const msg = this.queue.shift();
        if (msg === undefined) break;
        await this.runTurn(msg);
      }
    } finally {
      this.running = false;
      this.drivingAgentId = undefined;
      this.turnFinished?.();
    }
  }

  private async runTurn(msg: InboundMessage): Promise<void> {
    // A sender can be removed while their message is already in this queue.
    // Membership is checked again at the turn boundary, not only on arrival.
    if (this.config.teamMode && this.effectiveTeamRole(msg.senderKey) === undefined) return;
    // Daily quota is enforced at turn boundaries: token use is only known after
    // a turn settles, so the turn that crosses the limit completes and the next
    // one is refused. Configured owners are exempt even if they once had a
    // member record with a daily limit.
    const quota = this.config.teamMode && this.effectiveTeamRole(msg.senderKey) !== "owner"
      ? this.team?.checkQuota(this.channel, msg.senderKey)
      : undefined;
    if (quota?.exceeded && quota.limit !== undefined) {
      await this.adapter
        .sendText(this.target(msg), this.t.teamQuotaExceeded(this.teamTokenText(quota.used), this.teamTokenText(quota.limit)))
        .catch(() => undefined);
      return;
    }
    this.presentedFiles.clear();
    // The mutual-exclusion lock arbitrates between the Feishu side and the Web
    // mirror of the *same* session. Channels without a mirror (Telegram /
    // DingTalk) must not be classified as "web" and must not take part in the
    // lock at all.
    const usesLock = this.channel === "feishu" || this.channel === "web";
    const currentChannel: "feishu" | "web" = this.channel === "feishu" ? "feishu" : "web";

    // Check timeout before attempting to acquire
    if (usesLock) this.checkAndReleaseTimeoutLock();

    if (usesLock && !this.acquireLock(currentChannel)) {
      const binding = this.bindings.get(this.channel, this.chatKey);
      const lockedBy = binding?.lockOwner ?? "unknown";

      // If from Web channel, queue the message instead of rejecting
      if (currentChannel === "web") {
        const position = this.queueMessage(msg);
        await this.adapter
          .sendText(this.target(msg), this.t.messageQueued(position))
          .catch(() => undefined);
      } else {
        // Feishu gets immediate feedback
        await this.adapter
          .sendText(this.target(msg), this.t.sessionLockedBy(lockedBy))
          .catch(() => undefined);
      }
      return;
    }

    let usageRecorded = false;
    try {
      // Acknowledge before the (possibly slow) agent spin-up — and say which of the two things
      // actually happened: this turn STARTS the message, or the message had been WAITING and is
      // only now getting its turn.
      //
      // The distinction is the whole point. 「已收到，开始处理」 is right for a message that begins
      // immediately; for one that waited it reads as though it had been handled at send time.
      // Reported twice: 「我发内容时，其实当前已经正在处理会话…但提示给用户的还是说开始处理」 and then
      // 「我在乎的是需要明确告诉用户进入队列，而不是说开始处理」.
      const waitedMs = msg.queuedAt === undefined ? undefined : Math.max(0, Date.now() - msg.queuedAt);
      const ack = waitedMs === undefined
        ? this.t.processingStarted(truncate(msg.text, 60))
        : this.t.processingResumed(truncate(msg.text, 60), Math.round(waitedMs / 1000), this.queue.length);
      await this.adapter
        .sendText(this.target(msg), ack)
        .catch(() => undefined);

      // First message in this chat: one-time welcome card.
      await this.maybeSendWelcome(msg);

      const agent = await this.ensureAgent(msg);
      this.drivingAgentId = String(agent.id);
      // DSH 0.4 action cards are admitted by the Host projection, not by our
      // own re-parsing of the fenced block. Snapshot the open cards before the
      // turn and offer only proposals this turn newly added.
      const actionCards = this.actionCardsService();
      let actionCardsBefore: Set<string> | undefined;
      if (actionCards !== undefined) {
        try {
          actionCardsBefore = new Set(Object.keys(actionCards.view(agent.session).proposals));
        } catch (error) {
          this.log(`connect: could not read action cards before turn: ${String(error)}`);
        }
      }
      let outcome = await this.driveAgent(agent, msg);
      outcome = await this.resumeIfTransient(msg, agent, outcome);
      // Record every settled turn (successful or not): failed turns can still
      // consume tokens, and the quota/usage reports must not hide that spend.
      if (this.config.teamMode) {
        this.team?.recordUsage(this.channel, msg.senderKey, {
          inputTokens: outcome.inputTokens,
          outputTokens: outcome.outputTokens,
          cacheReadTokens: outcome.cacheReadTokens,
        });
        usageRecorded = true;
      }
      // An old turn finishing must never overwrite a replacement session's
      // owner. Match live state even for bindings without an update() method.
      const latest = this.bindings.get(this.channel, this.chatKey);
      if (latest?.sessionId === agent.id && latest.ownerKey === msg.senderKey) this.touchBinding(msg);

      let newActionCards: ActionCardProposal[] = [];
      let actionCardDecisions: Readonly<Record<string, ActionCardDecision>> = {};
      if (actionCards !== undefined && actionCardsBefore !== undefined) {
        try {
          const view = actionCards.view(agent.session);
          newActionCards = Object.values(view.proposals).filter((proposal) => !actionCardsBefore.has(proposal.cardId));
          actionCardDecisions = view.decisions;
        } catch (error) {
          this.log(`connect: could not read action cards after turn: ${String(error)}`);
        }
      }
      if (newActionCards.length > 0) {
        // The fenced block is model-facing submission data, like the Web
        // client's hidden fence; the chat gets the card + readable answer only.
        const cleaned = stripActionCardBlocks(outcome.text);
        if (cleaned !== outcome.text) outcome = { ...outcome, text: cleaned };
      }

      // Task-end stats: model, tokens, elapsed, and a compaction suggestion.
      await this.sendTurnStats(msg, outcome);
      // DSH 0.4's `present` tool declares files as durable deliverables. The
      // declaration is the permission: hand those same files to the chat.
      await this.deliverPresentedFiles(msg);
      this.offerActionCards(agent, msg, newActionCards, actionCardDecisions);

      // Release lock after task completion
      if (usesLock) await this.releaseLock();

      if (outcome.reason !== "completed") {
        await this.sendSummary(msg, outcome);
      }
    } catch (error) {
      // A transport/delivery exception can occur after the model has already
      // consumed tokens. Reflect the committed turn events before reporting the
      // failure, otherwise repeated failed deliveries would be invisible to
      // /usage and could bypass a member's daily budget.
      if (this.config.teamMode && !usageRecorded && this.turn !== undefined && this.agent !== undefined) {
        try {
          const spent = summarizeTurn(await this.agent.session.readEvents(), this.turn.firstSeq);
          this.team?.recordUsage(this.channel, msg.senderKey, {
            inputTokens: spent.inputTokens,
            outputTokens: spent.outputTokens,
            cacheReadTokens: spent.cacheReadTokens,
          });
        } catch (usageError) {
          this.log(`connect: could not reconcile failed-turn usage: ${String(usageError)}`);
        }
      }
      this.turn = undefined;
      // Release lock even on error
      if (usesLock) await this.releaseLock();

      const detail = error instanceof Error ? error.message : String(error);
      await this.adapter
        .sendText(this.target(msg), this.t.processingFailedAdvice(truncate(detail, 400), this.errorAdvice(detail)))
        .catch(() => undefined);
    }
  }

  private async ensureAgent(msg: InboundMessage): Promise<Agent> {
    await (this.ctx.get("loader") as { await?: () => Promise<void> } | undefined)?.await?.();

    const binding = this.bindings.get(this.channel, this.chatKey);
    const live = binding === undefined ? undefined : this.agents.get(SessionId(binding.sessionId));
    if (live !== undefined) {
      this.agent = live;
      // The live agent may have been recreated outside the runner (e.g. by
      // the Web GUI's api-proxy) since we last saw it — make sure we are
      // listening to the current instance so streaming can't silently die.
      this.watchAgent(live);
      return live;
    }

    const selection: ModelSelection = this.defaultSelection();
    const composed = await this.composeSetup(selection);

    // Set when the stored session could not be resumed and this turn therefore
    // starts a new one. Reported to the chat only *after* the fresh session exists
    // — see the notice below.
    let resumeFailure: string | undefined;

    if (binding !== undefined) {
      try {
        const handle = await this.agents.resume({
          resumeSessionId: SessionId(binding.sessionId),
          agentOptions: { provider: selection.provider, model: selection.model },
          setup: composed.setup,
        });
        this.handle = handle;
        this.agent = handle.agent;
        this.watchAgent(handle.agent);
        
        // Ensure Web mirror exists for resumed sessions
        this.autoCreateWebMirror(binding.sessionId, msg.senderKey);
        
        // Ensure the session shows up under its workspace in the Web GUI
        void this.attachToWorkspace(binding.sessionId);
        
        return handle.agent;
      } catch (error) {
        // An empty id is not a lost conversation. `maybeSendWelcome` writes the
        // binding for a brand-new chat with `sessionId: ""` before the first
        // `ensureAgent`, so this same catch runs once on every chat's first
        // message with nothing to resume — the log line is right, a chat notice
        // saying "could not resume your session" would not be.
        if (binding.sessionId !== "") resumeFailure = String(error);
        (this.ctx.get("logger") as { warn?: (...args: unknown[]) => void } | undefined)?.warn?.(`connect: resume of ${binding.sessionId} failed, creating fresh session: ${String(error)}`);
      }
    }

    const sessionId = SessionId(`connect-${randomUUID()}`);
    const handle = await this.agents.create({
      sessionId,
      meta: {
        cwd: this.workDir,
        ...(composed.agentPreset === undefined ? {} : { agentPreset: composed.agentPreset }),
      },
      agentOptions: { provider: selection.provider, model: selection.model },
      setup: composed.setup,
    });
    this.handle = handle;
    this.agent = handle.agent;
    this.watchAgent(handle.agent);
    this.recordSession(String(sessionId), truncate(msg.text, 40), msg.senderKey);

    // The resume above failed. Until now only the log said so, which is the one
    // place a chat user never looks: they send a follow-up into a conversation that
    // looks intact, and the reply arrives with no memory of it. The old session is
    // not lost — it is still in the session store and still viewable in the Web GUI
    // — so the honest report is "continuing in a new one", plus the reason, so a
    // permanent cause (a deleted session store, a moved work dir) is distinguishable
    // from a one-off.
    //
    // Sent only here, after `create` succeeded, and never from the catch: claiming a
    // session was started before it exists would be the same lie in the other
    // direction. `recordSession` has already repointed the binding at the new
    // session, so this fires once per breakage rather than once per message.
    if (resumeFailure !== undefined) {
      await this.adapter
        .sendText(this.target(msg), this.t.resumeFallback(truncate(resumeFailure, 300)))
        .catch((error: unknown) => {
          this.warn(`connect: resume-fallback notice could not be delivered (${this.channel}/${this.chatKey}): ${String(error)}`);
        });
    }

    // Auto-create Web mirror for new sessions (if enabled)
    this.autoCreateWebMirror(String(sessionId), msg.senderKey);
    
    // Ensure the new session shows up under its workspace in the Web GUI
    void this.attachToWorkspace(String(sessionId));
    
    return handle.agent;
  }

  /**
   * Attach a session to the DSH workspace matching its work directory so the
   * Web GUI groups it under the same workspace the Feishu side uses.
   * Best-effort: without a workspace registry this is a no-op.
   */
  private async attachToWorkspace(sessionId: string): Promise<void> {
    const registry = this.ctx.get("workspaceRegistry") as
      | { resolveByPath?: (path: string) => Promise<{ attachSession?(id: string): Promise<void> } | undefined> }
      | undefined;
    if (registry?.resolveByPath === undefined) return;
    try {
      const ws = await registry.resolveByPath(this.workDir);
      await ws?.attachSession?.(sessionId as never);
    } catch (error) {
      this.log(`connect: attachToWorkspace(${sessionId}) skipped: ${String(error)}`);
    }
  }

  /**
   * Historical sessions for the CURRENT work directory: this chat's binding
   * records (filtered by workDir), then any other session the DSH workspace
   * registry attaches to the directory (e.g. Web-created or older-chat
   * sessions). Titles come from the binding record when known, otherwise from
   * the host's session title service. Sorted newest first.
   */
  /**
   * Whether this caller may only see/switch sessions recorded in its own chat
   * binding. A per-user group scope is a private conversation, and in team mode
   * invited members are not admins merely because every session shares a work
   * directory. Owners/admins and legacy users retain the workspace-wide list.
   */
  private sessionsAreScoped(senderKey: string | undefined): boolean {
    if (this.chatKey.includes(":thread=user=")) return true;
    if (!this.config.teamMode) return false;
    return senderKey === undefined || !this.isTeamAdmin(senderKey);
  }

  async collectWorkdirSessions(senderKey?: string): Promise<{ sessionId: string; title: string }[]> {
    const binding = this.bindings.get(this.channel, this.chatKey);
    const byId = new Map<string, string>();
    for (const s of binding?.sessions ?? []) {
      if (sameDir(s.workDir, this.workDir)) byId.set(s.sessionId, s.title);
    }
    if (this.sessionsAreScoped(senderKey)) {
      // Keep this binding's own history, but never expose workspace-wide ids:
      // those belong to other chats/members and are not the caller's to resume.
      const lastActive = new Map((binding?.sessions ?? []).map((s) => [s.sessionId, s.lastActiveAt]));
      return [...byId.entries()]
        .map(([sessionId, title]) => ({ sessionId, title }))
        .sort((a, b) => (lastActive.get(b.sessionId) ?? 0) - (lastActive.get(a.sessionId) ?? 0));
    }
    for (const sessionId of await this.workspaceSessionIds(this.workDir)) {
      if (byId.has(sessionId)) continue;
      const known = (binding?.sessions ?? []).find((s) => s.sessionId === sessionId);
      const title = known?.title ?? (await this.sessionTitleOf(sessionId)) ?? sessionId;
      byId.set(sessionId, title);
    }
    const lastActive = new Map<string, number>();
    for (const s of binding?.sessions ?? []) lastActive.set(s.sessionId, s.lastActiveAt);
    return [...byId.entries()]
      .map(([sessionId, title]) => ({ sessionId, title }))
      .sort((a, b) => (lastActive.get(b.sessionId) ?? 0) - (lastActive.get(a.sessionId) ?? 0));
  }

  /**
   * Session ids the DSH workspace registry attaches to a work directory.
   * Best-effort: without a workspace registry this returns `[]`.
   */
  private async workspaceSessionIds(workDir: string): Promise<string[]> {
    const registry = this.ctx.get("workspaceRegistry") as
      | {
          resolveByPath?: (path: string) => Promise<{ sessionIds?: readonly unknown[] } | undefined>;
        }
      | undefined;
    if (registry?.resolveByPath === undefined) return [];
    try {
      const ws = await registry.resolveByPath(workDir);
      return (ws?.sessionIds ?? []).map(String);
    } catch {
      return [];
    }
  }

  /** Latest display title of a session via the host query service, or undefined. */
  private async sessionTitleOf(sessionId: string): Promise<string | undefined> {
    const query = this.ctx.get("sessionQuery") as
      | {
          readTitle?: (
            id: string,
            signal?: AbortSignal,
          ) => Promise<string | { title?: unknown } | undefined>;
        }
      | undefined;
    if (query?.readTitle === undefined) return undefined;
    try {
      // `readTitle` returns the folded `SessionTitleSnapshot` object in some
      // host versions and the bare title string in others — accept both.
      const result = await query.readTitle(sessionId);
      if (typeof result === "string") return result;
      if (result !== undefined && typeof result.title === "string") return result.title;
      return undefined;
    } catch {
      return undefined;
    }
  }

  // Service lookups must go through ctx.get(): property access (ctx.agents) is
  // fiber-scoped and rejected from the async Feishu callback with "without inject".
  private get agents(): AgentRegistry {
    return this.ctx.get("agents") as AgentRegistry;
  }

  private get sessions(): SessionStore {
    return this.ctx.get("sessions") as SessionStore;
  }

  defaultSelection(): ModelSelection {
    const service = this.ctx.get("agentDefaultModel") as { currentSelection?: () => ModelSelection } | undefined;
    return service?.currentSelection?.() ?? { provider: "", model: "" };
  }

  /**
   * Compose the preset-only agent setup.
   *
   * Deliberately does NOT install a static model selection on the agent. The
   * DSH Web GUI switches models through the host api-proxy's session-scoped
   * selection (`selectionFor` + `installModelSelection`), which is installed
   * lazily when a session's model directory is loaded and wins the
   * `agent/request` waterfall. A static selection captured here at create /
   * resume time would take precedence over that and silently pin every request
   * to the default model captured at composition — so a model the user picks
   * in the Web GUI would appear to succeed (the seat and `session.models`
   * report it) while the actual LLM requests keep using the old default.
   * The default model still seeds the agent through `agentOptions` in
   * `ensureAgent`, which `buildRequest` uses as its fallback route.
   *
   * Preset resolution is best-effort — see {@link resolvePresetId}. This method
   * never throws for a preset reason, so no configuration id can stop a turn
   * from composing an agent at all.
   */
  private async composeSetup(_selection: ModelSelection): Promise<{
    agentPreset?: string;
    setup: (agentCtx: Context) => void | Promise<void>;
  }> {
    const presets = this.ctx.get("agentPresets") as PresetService | undefined;

    if (presets === undefined) {
      return {
        setup: () => undefined,
      };
    }

    const id = await this.resolvePresetId(presets);
    if (id === undefined) {
      return {
        setup: () => undefined,
      };
    }

    return {
      agentPreset: id,
      setup: async (agentCtx) => {
        await presets.mount(agentCtx, id);
      },
    };
  }

  /**
   * Resolve the preset to compose, degrading instead of aborting the turn.
   *
   * The host looks a preset up by id, so one stale id — `agentPresets.default`
   * naming a preset this install does not ship, or a preset directory edited
   * into an unreadable state — used to throw straight out of `composeSetup`.
   * That happens before an agent exists, so *every* turn of every bound chat
   * died with the raw host error and nothing in the session log to explain it.
   * Resolution is therefore best-effort: the configured id is tried, then
   * {@link FALLBACK_PRESET_ID}, and when neither composes the agent is built
   * without a preset — the same shape a host with no `agentPresets` service
   * already produced — so the turn still runs.
   */
  private async resolvePresetId(presets: PresetService): Promise<string | undefined> {
    const wanted = this.config.agentPreset;

    const resolved = await this.tryPreset(presets, wanted);
    if (resolved !== undefined) return resolved;

    const recovered = await this.tryPreset(presets, await this.fallbackPresetId(presets));
    if (recovered !== undefined) {
      this.log(`connect: falling back to agent preset ${JSON.stringify(recovered)}`);
      return recovered;
    }

    this.log("connect: no usable agent preset; composing the agent without one");
    return undefined;
  }

  /**
   * Resolve `id`, reporting why it is unusable instead of throwing.
   *
   * A preset that resolves but reports `broken` counts as unusable: the host's
   * mounting paths refuse those, so composing one would only move this failure
   * to `mount`, after the log line that would have explained it.
   *
   * `undefined` id means "the roster default", which is what `resolve` does
   * with it — the default is as fallible as an explicit id, so it is routed
   * through the same recovery.
   */
  private async tryPreset(presets: PresetService, id: string | undefined): Promise<string | undefined> {
    try {
      const resolved = await presets.resolve(id);
      if (resolved.broken !== undefined) {
        this.log(`connect: agent preset ${describePreset(id)} failed to load: ${resolved.broken}`);
        return undefined;
      }
      return resolved.id;
    } catch (error) {
      this.log(`connect: agent preset ${describePreset(id)} is unusable: ${String(error)}`);
      return undefined;
    }
  }

  /**
   * The id to retry with: {@link FALLBACK_PRESET_ID} while the roster still
   * offers it, otherwise the roster's first mountable row.
   *
   * Never throws — the caller is already handling a failure, and a roster that
   * cannot be listed should still leave the hardcoded id to be tried.
   */
  private async fallbackPresetId(presets: PresetService): Promise<string> {
    try {
      const mountable = ((await presets.list?.()) ?? []).filter((row) => row.broken === undefined);
      return mountable.find((row) => row.id === FALLBACK_PRESET_ID)?.id ?? mountable[0]?.id ?? FALLBACK_PRESET_ID;
    } catch {
      return FALLBACK_PRESET_ID;
    }
  }

  /** Agents this runner has already attached a `session/event` listener to. */
  private readonly watchedAgents = new WeakSet<Agent>();

  private watchAgent(agent: Agent): void {
    // Scope-filtered: receives only this agent's session events. Deduplicated
    // by object so a re-resumed agent (possibly recreated outside the runner,
    // e.g. by the Web GUI's api-proxy) is re-watched without double-firing on
    // a still-live agent.
    if (this.watchedAgents.has(agent)) return;
    this.watchedAgents.add(agent);
    agent.ctx.on("session/event", (session, event) => {
      this.onSessionEvent(session, event);
    });
    // Live model deltas. Deltas used to arrive as `assistant/chunk` session
    // events; that type is gone, and a turn's stream is now durable only at
    // settlement (embedded in `assistant/message` / `assistant/attempt`). The
    // live feed is this separate agent-scoped event instead — `dsh-scope`
    // routes it by its `agent` subject, so a listener on `agent.ctx` sees only
    // this agent's frames, exactly like the `session/event` subscription above
    // (no id filter needed). Frames carry real `StreamChunk`s, so
    // `applyStreamChunk` is unchanged.
    agent.ctx.on("agent/assistant-stream", ({ frame }) => {
      const turn = this.turn;
      if (turn === undefined) return;
      // `start` / `end` only bracket the attempt; the card is driven by chunks.
      if (frame.type !== "chunk") return;
      const chunk = frame.chunk as StreamChunkLike;
      // First reasoning delta = the milestone the proactive progress notice reports.
      if (chunk.type === "reasoning-delta" && turn.milestone === undefined) {
        turn.milestone = this.t.progressThinking;
      }
      applyStreamChunk(turn, this.t.thinkingHint, chunk, this.notifyLevel);
    });
  }

  private async driveAgent(agent: Agent, msg: InboundMessage): Promise<TurnOutcome> {
    const firstSeq = agent.session.seq;
    const userMessage = async (): Promise<ReturnType<typeof createUserMessage>> => {
      const content = await this.buildUserContent(msg);
      return createUserMessage({ content, source: { kind: "user" } });
    };

    const chunks = createAsyncQueue<string>();
    const now = Date.now();
    // Recorded here so the progress reminder can still report an honest elapsed time
    // if the turn object is gone by the time it fires. The milestone is cleared for
    // the same reason in reverse: carrying the previous turn's last tool into a new
    // turn's first reminder would describe work that already finished.
    this.workStartedAt = now;
    this.lastMilestone = undefined;
    this.turn = {
      firstSeq, chunks, lastText: "",
      reasoning: false, hintPushed: false, lastIndex: undefined, pushedAny: false,
      startedAt: now, lastPushAt: now, toolCount: 0, lastToolName: undefined, contextNudged: false, compactAfterTurn: false,
    };

    // Liveness heartbeat: while the agent is working, keep the streaming card
    // visibly alive even through long reasoning or tool-execution stretches
    // (a card that sits on "Thinking…" for minutes looks frozen). Configurable
    // via `streamHeartbeatMs`; 0 disables it.
    //
    // `full` only. This is a repeating "still processing" line, and the two
    // quieter levels describe themselves in discrete events: `important` as
    // 「思考开始、工具调用、最终回答」 and `result` as the final answer alone. A
    // per-minute heartbeat is neither, so gating it on `!== "result"` — which is
    // what let `important` receive it — made the setting a lie for anyone who
    // chose 输出重要节点 and then watched a status line arrive every minute.
    const heartbeatMs = this.config.streamHeartbeatMs;
    const heartbeat = heartbeatMs > 0 && showsLiveStatus(this.notifyLevel)
      ? setInterval(() => {
          const turn = this.turn;
          if (turn === undefined) return;
          const elapsed = Date.now() - turn.lastPushAt;
          if (elapsed < heartbeatMs) return;
          turn.lastPushAt = Date.now();
          const minutes = Math.max(1, Math.round((turn.lastPushAt - turn.startedAt) / 60_000));
          turn.chunks.push(`\n\n${this.t.processingHeartbeat(minutes)}\n\n`);
        }, heartbeatMs)
      : undefined;

    // Proactive progress watchdog: when no standalone card/text has been sent
    // for `progressTimeoutMs` (default 5 min, user-configurable), re-sync the
    // latest milestone INTO the streaming card (via its chunk stream) so a long
    // turn never looks frozen — WITHOUT posting a separate message. The card is
    // edited in place, keeping the chat history clean. Streaming-card heartbeats
    // deliberately do NOT reset this: the progress watchdog only fires when no
    // explicit milestone sync has been pushed for the configured interval.
    const progressTimeoutMs = this.progressTimeoutMs;
    let lastProgressNoticeAt = now;
    // The tick is derived from the configured interval instead of being fixed at
    // `PROGRESS_WATCHDOG_CHECK_MS`: a fixed 15s tick means `progressTimeoutMs:
    // 30_000` is honoured at 30–45s, i.e. up to 1.5× what the user asked for,
    // and no test can observe the feature without sleeping the constant out.
    // Half the interval lands within 1–1.5× of the request; the 250ms floor
    // stops a pathologically small value from becoming a busy loop; the cap
    // leaves the default (5 min) on the same 15s tick as before.
    const watchdogTickMs = Math.max(250, Math.min(PROGRESS_WATCHDOG_CHECK_MS, Math.round(progressTimeoutMs / 2)));
    // NOT gated on the notification level, unlike the heartbeat above, and the
    // distinction is the whole point of this timer. The heartbeat is *liveness
    // chatter* — a line every 60s saying nothing but "still here" — which the
    // quiet levels exist to suppress. This watchdog is a *status report the user
    // explicitly configured* (`progressTimeoutMs`, default 5 min), it fires once
    // per interval rather than continuously, and it carries the elapsed time and
    // the latest milestone. Turning off the reminder as a side effect of choosing
    // a quieter level would silently discard a setting the user set on purpose.
    //
    // Its milestone is tool-free (see the `tool/call` handler), so keeping it at
    // every level does not smuggle tool activity back into the quiet levels.
    const progressWatchdog = progressTimeoutMs > 0
      ? setInterval(() => {
          const elapsed = Date.now() - lastProgressNoticeAt;
          if (elapsed < progressTimeoutMs) return;
          lastProgressNoticeAt = Date.now();
          const turn = this.turn;
          // Feishu closes a streaming card after ten minutes, regardless of the producer
          // — three separate notes in the SDK say so. Until now the reminder's ONLY
          // channel was that card, so on a long turn every notice after the tenth minute
          // was appended to a card that no longer existed and vanished without a trace.
          //
          // Measured on a real turn: 55.6 minutes, 54 tool calls, ONE reminder seen (the
          // 5-minute one) where eleven were due. The report kept firing; nothing reached
          // the user.
          //
          // So past the card's lifetime the notice becomes a message of its own. A little
          // noisier, and the only version that keeps its one promise.
          const cardAlive = turn !== undefined
            && Date.now() - turn.startedAt < this.cardLifetimeMs;
          if (turn !== undefined && cardAlive) {
            const minutes = Math.max(1, Math.round((Date.now() - turn.startedAt) / 60_000));
            const status = turn.milestone ?? this.t.progressThinking;
            // Edit the existing streaming card in place instead of sending a new
            // message: the milestone is appended to the same card via the chunk
            // stream, so progress updates never clutter the chat with new bubbles.
            turn.chunks.push(`\n\n${this.t.progressReminder(minutes, status)}\n\n`);
            return;
          }
          // No turn state, but the timer is still running — which means the agent is
          // still busy. This used to `return` silently, and that is the reported
          // defect: the card took the first reminder and then stopped updating, so
          // the user's last message said 「已进行 5 分钟」 forever while the task ran
          // on. A live card edit is only reachable through `turn.chunks`; with the
          // turn gone there is no card to edit, so the notice has to be its own
          // message. Slightly noisier beats a progress report that silently stops
          // reporting — that is the one job it has.
          // Same elapsed clock either way: the turn's start when there is a turn, the
          // work-start stamp when there is not.
          const sinceStart = turn?.startedAt ?? this.workStartedAt;
          const minutes = sinceStart === undefined ? 1 : Math.max(1, Math.round((Date.now() - sinceStart) / 60_000));
          const status = turn?.milestone ?? this.lastMilestone ?? this.t.progressThinking;
          // Deliberately NOT `this.target(msg)`: that carries `replyRef`, and replying
          // quotes the user's original message above every notice. On a long turn that
          // re-quotes a paragraph of text each time, which is what made the transcript
          // unreadable (「回复 吴鑫: <整条原消息>」 before every line). A recurring status line
          // belongs in the chat, not as an answer to one message.
          this.publishProgressNotice(
            { chatKey: this.chatKey, chatType: this.chatType },
            this.t.progressReminder(minutes, status),
          );
        }, watchdogTickMs)
      : undefined;

    // End the chunk stream unconditionally: if `followup` / `whenIdle` /
    // `flush` throws, the adapter's `for await` over `chunks` must still be
    // released, otherwise the streaming card hangs in "streaming" forever and
    // the chunk queue / adapter promise leak. On the error path we also await
    // (and swallow) the stream promise so its rejection can't escape as an
    // unhandled rejection while the original error propagates.
    const endChunks = (): void => {
      try {
        chunks.end();
      } catch {
        // no-op
      }
    };
    let streamPromise: Promise<void> | undefined;
    try {
      streamPromise = this.adapter.streamText(this.target(msg), omitActionCardBlocks(chunks));
      agent.followup(await userMessage());
      await agent.whenIdle();
      await this.sessions.flush(agent.session);
    } catch (error) {
      endChunks();
      await streamPromise?.catch(() => undefined);
      throw error;
    } finally {
      if (heartbeat !== undefined) clearInterval(heartbeat);
      if (progressWatchdog !== undefined) clearInterval(progressWatchdog);
    }
    endChunks();
    await streamPromise;

    // The user confirmed a compaction nudge while this turn was still running:
    // the agent is idle now, so compact before summarizing.
    const compactAfterTurn = this.turn.compactAfterTurn;
    if (compactAfterTurn) {
      await this.compact(this.target(msg)).catch((error) => {
        this.log(`connect: deferred compaction failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    } else {
      // Auto-compaction, checked here rather than mid-turn because compaction
      // needs an idle agent and because the threshold is about what the *next*
      // turn will have to carry. Running it here means the turn that fills the
      // window still finishes with its full history, and the one after it
      // starts on a compacted session.
      await this.maybeAutoCompact(agent, msg);
    }

    // Compaction can replace a span committed within this turn. Keep the whole
    // snapshot so the summary follows the compacted surface, not shadowed nodes.
    const events = await agent.session.readEvents();
    const outcome = summarizeTurn(events, firstSeq);
    for (const file of collectPresentedFiles(events, firstSeq)) {
      const resolved = isAbsolute(file.path) ? file.path : join(this.workDir, file.path);
      this.presentedFiles.set(resolved, { ...file, path: resolved });
    }
    const text = outcome.text !== "" ? outcome.text : this.turn.lastText;
    this.turn = undefined;
    return { ...outcome, text };
  }

  /**
   * Retry a turn that ended because the network or the provider gave up.
   *
   * Reported: 「部分电脑网络不稳定，会导致任务中止」. A TIMEOUT or TRANSPORT failure leaves the
   * work half done and the user staring at an error they can only clear by retyping the
   * request — on a flaky link, repeatedly.
   *
   * What is deliberately NOT retried matters more than what is:
   *
   *   - a **completed** turn. Retrying finished work is the one outcome that would be
   *     actively harmful: it repeats what the user already has, and on a metered model it
   *     bills for the repeat;
   *   - a turn the user **aborted**, or one the host **interrupted**;
   *   - budget and credential failures, where waiting cures nothing.
   *
   * See {@link isResumableFailure} for the exact test. It requires both the `error` reason
   * and a known-transient code, so an unrecognised failure is left alone rather than retried
   * on a guess.
   *
   * Bounded by `MAX_RESUME_ATTEMPTS` during one turn: a provider that is simply down should
   * produce a handful of attempts and then an honest error, not a request loop.
   */
  private async resumeIfTransient(msg: InboundMessage, agent: Agent, first: TurnOutcome): Promise<TurnOutcome> {
    if (!this.autoResume) return first;
    let outcome = first;
    for (let attempt = 1; attempt <= AgentRunner.MAX_RESUME_ATTEMPTS; attempt += 1) {
      if (!isResumableFailure(outcome.reason, outcome.code)) return outcome;
      // The user may have stopped the run between the failure and now; never resurrect what
      // they asked to stop. Re-check after the notice and after the backoff:
      // both await an external operation while disposal can happen.
      if (this.disposed) return outcome;
      this.log(
        `connect: resuming after ${outcome.code ?? outcome.reason} in ${this.chatKey} (attempt ${attempt}/${AgentRunner.MAX_RESUME_ATTEMPTS})`,
      );
      // Tell the user, or a silent two-minute pause reads as the bot having forgotten them.
      await this.adapter
        .sendText(this.target(msg), this.t.autoResuming(attempt, AgentRunner.MAX_RESUME_ATTEMPTS))
        .catch(() => undefined);
      await this.pause(this.autoResumeIntervalMs);
      if (this.disposed) return outcome;
      // Another message may have removed the stopped agent while this retry
      // was sleeping. A disposed agent must not be driven back to life.
      if (this.agent !== agent || agent.ctx === undefined) return outcome;
      try {
        outcome = await this.driveAgent(agent, msg);
      } catch (error) {
        // A throw here is not a turn outcome, so there is nothing to classify — report it
        // rather than looping on an unknown.
        this.log(`connect: resume attempt ${attempt} threw: ${String(error)}`);
        return outcome;
      }
    }
    // Attempts exhausted, still failing: say so plainly instead of looping forever.
    this.log(`connect: gave up resuming ${this.chatKey} after ${AgentRunner.MAX_RESUME_ATTEMPTS} attempts`);
    await this.adapter
      .sendText(this.target(msg), this.t.autoResumeGaveUp(AgentRunner.MAX_RESUME_ATTEMPTS))
      .catch(() => undefined);
    return outcome;
  }

  private pauseWake?: () => void;

  /** A cancellable pause, so disposing the runner does not leave a timer holding the process. */
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = (): void => {
        if (this.pauseWake === wake) this.pauseWake = undefined;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      timer.unref?.();
      this.pauseWake = wake;
    });
  }

  /**
   * Build the user content for one inbound message. When the message carries
   * images, either pass them directly to the main model (if it supports
   * vision) or run a vision sub-task with a capable model and inject its
   * description as text — so a text-only main model never stalls on images.
   */
  private async buildUserContent(msg: InboundMessage): Promise<ContentBlock[]> {
    const content: ContentBlock[] = [{ type: "text", text: msg.text }];
    const rawImages = msg.images;

    // Images: pass directly to the main model when it supports vision,
    // otherwise run a vision sub-task and inject its description as text —
    // a text-only main model never stalls on images.
    if (rawImages !== undefined && rawImages.length > 0) {
      const paths = await this.stageImages(rawImages);
      const locationText = paths.map((p) => `- ${p}`).join("\n");

      const imageBlocks = await this.imageBlocks(paths);
      const mainVision = imageBlocks.length > 0 || await this.modelSupportsVision(this.agent?.options.provider, this.agent?.options.model);
      if (mainVision) {
        if (imageBlocks.length > 0) {
          this.log(`connect: main model supports vision — passing ${imageBlocks.length} image block(s) directly`);
        } else {
          this.log("connect: main model supports vision but image blocks failed to attach — falling back to paths");
        }
        // The model can receive the image natively and still needs the staged
        // path: tools in the same turn must not lose access to the attachment.
        content.push({ type: "text", text: this.t.imagesStaged(locationText, "") }, ...imageBlocks);
      } else {
        const description = await this.describeImages(paths);
        content.push({ type: "text", text: this.t.imagesStaged(locationText, description) });
      }
    } else if (msg.imageError !== undefined) {
      content.push({ type: "text", text: this.t.imageDownloadFailed(msg.imageError) });
    }

    // Non-image attachments (files / audio / video) are staged independently of
    // images: a pure-file message, or a vision-capable main model, must never
    // silently drop them.
    const rawFiles = msg.files;
    if (rawFiles !== undefined && rawFiles.length > 0) {
      const stagedFiles = await this.stageFiles(rawFiles);
      content.push({
        type: "text",
        text: this.t.filesStaged(stagedFiles.length, stagedFiles.map((p) => `- ${p}`).join("\n")),
      });
    }
    if (msg.fileError !== undefined) {
      content.push({ type: "text", text: this.t.fileDownloadFailed(msg.fileError) });
    }
    return content;
  }

  /** Copy images into `<workDir>/.dsh-connect-images` so the agent's tools can reach them. */
  private async stageImages(paths: readonly string[]): Promise<string[]> {
    const dir = join(this.workDir, ".dsh-connect-images");
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      return [...paths];
    }
    const staged: string[] = [];
    for (const p of paths) {
      try {
        // Preserve the unique path announced to each model turn. Two senders
        // can attach files with the same display name, and an existing staged
        // file must not be adopted or overwritten by a later arrival.
        const identity = createHash("sha256").update(p).digest("hex").slice(0, 16);
        const target = join(dir, `${identity}-${basename(p)}`);
        try {
          await copyFile(p, target, fsConstants.COPYFILE_EXCL);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          await readFile(target, { flag: fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW });
        }
        staged.push(target);
      } catch {
        staged.push(p);
      }
    }
    return staged;
  }

  /** Copy non-image attachments into `<workDir>/.dsh-connect-files` so the agent's tools can reach them. */
  private async stageFiles(paths: readonly string[]): Promise<string[]> {
    const dir = join(this.workDir, ".dsh-connect-files");
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      return [...paths];
    }
    const staged: string[] = [];
    for (const p of paths) {
      try {
        const identity = createHash("sha256").update(p).digest("hex").slice(0, 16);
        const target = join(dir, `${identity}-${basename(p)}`);
        try {
          await copyFile(p, target, fsConstants.COPYFILE_EXCL);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          await readFile(target, { flag: fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW });
        }
        staged.push(target);
      } catch {
        staged.push(p);
      }
    }
    return staged;
  }

  private async imageBlocks(paths: readonly string[]): Promise<ContentBlock[]> {
    const attachments = this.ctx.get("attachments") as
      | { saveImage?: (input: { data: Uint8Array; mediaType: string; name?: string }) => Promise<unknown> }
      | undefined;
    if (attachments?.saveImage === undefined) return [];
    const blocks: ContentBlock[] = [];
    for (const path of paths) {
      try {
        const buf = await readFile(path);
        const mediaType = detectImageMediaType(buf);
        const ref = await attachments.saveImage({ data: new Uint8Array(buf), mediaType });
        blocks.push({ type: "image", attachment: ref } as ContentBlock);
      } catch {
        // Skip unreadable / unsupported images.
      }
    }
    return blocks;
  }

  private async describeImages(paths: readonly string[]): Promise<string> {
    const vision = await this.findVisionModel();
    if (vision === null) {
      this.log("connect: describeImages skipped — no vision model available");
      return "";
    }
    const attachments = this.ctx.get("attachments") as
      | { saveImage?: (input: { data: Uint8Array; mediaType: string }) => Promise<unknown> }
      | undefined;
    const llm = this.ctx.get("llm") as
      | {
          stream?: (options: {
            provider: string;
            model: string;
            messages: unknown[];
            maxTokens?: number;
            signal?: AbortSignal;
          }) => AsyncIterable<{ type: string; text?: string }>;
        }
      | undefined;
    if (attachments?.saveImage === undefined || llm?.stream === undefined) {
      this.log(`connect: describeImages skipped — attachments.saveImage=${attachments?.saveImage !== undefined}, llm.stream=${llm?.stream !== undefined}`);
      return "";
    }

    const refs: unknown[] = [];
    for (const path of paths) {
      try {
        const buf = await readFile(path);
        refs.push(await attachments.saveImage({ data: new Uint8Array(buf), mediaType: detectImageMediaType(buf) }));
      } catch (error) {
        this.log(`connect: saveImage failed for ${path}: ${String(error)}`);
      }
    }
    if (refs.length === 0) {
      this.log("connect: describeImages skipped — no image could be attached");
      return "";
    }

    this.log(`connect: describing ${refs.length} image(s) with ${vision.provider}/${vision.model}`);

    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: this.t.visionPrompt },
          ...refs.map((ref) => ({ type: "image", attachment: ref })),
        ],
      },
    ];
    try {
      let text = "";
      const stream = llm.stream({ provider: vision.provider, model: vision.model, messages, maxTokens: 2048 });
      for await (const chunk of stream) {
        if (chunk.type === "text-delta" && typeof chunk.text === "string") text += chunk.text;
      }
      this.log(`connect: vision description produced ${text.length} char(s)`);
      return text.trim();
    } catch (error) {
      this.log(`connect: vision description call failed: ${error instanceof Error ? error.message : String(error)}`);
      return "";
    }
  }

  private async modelSupportsVision(provider?: string, model?: string): Promise<boolean> {
    if (provider === undefined || model === undefined) return false;
    const llm = this.ctx.get("llm") as
      | { resolveModelInfo?: (p: string, m: string) => Promise<{ inputModalities?: readonly string[] }> }
      | undefined;
    try {
      const info = await llm?.resolveModelInfo?.(provider, model);
      const supports = info?.inputModalities?.includes("image") ?? false;
      this.log(`connect: main model vision check ${provider}/${model} -> ${supports} (inputModalities=${JSON.stringify(info?.inputModalities)})`);
      return supports;
    } catch (error) {
      this.log(`connect: main model vision check ${provider}/${model} failed: ${String(error)}`);
      return false;
    }
  }

  private async findVisionModel(): Promise<{ provider: string; model: string } | null> {
    if (this.config.visionModel !== undefined) {
      this.log(`connect: vision model configured: ${this.config.visionModel.provider}/${this.config.visionModel.model}`);
      return this.config.visionModel;
    }
    const llm = this.ctx.get("llm") as
      | {
          listProviders?: () => { id: string }[];
          listModels?: (p: string) => Promise<{ id: string }[]>;
          resolveModelInfo?: (p: string, m: string) => Promise<{ inputModalities?: readonly string[] }>;
        }
      | undefined;
    if (llm?.listProviders === undefined || llm.resolveModelInfo === undefined) {
      this.log("connect: vision auto-detection unavailable — llm service lacks listProviders/resolveModelInfo");
      return null;
    }
    const providers = llm.listProviders() ?? [];
    this.log(`connect: vision auto-detection scanning ${providers.length} provider(s): ${providers.map((p) => p.id).join(", ") || "(none)"}`);
    for (const p of providers) {
      let models: { id: string }[] = [];
      try {
        models = (await llm.listModels?.(p.id)) ?? [];
      } catch (error) {
        this.log(`connect: listModels(${p.id}) failed: ${String(error)}`);
        continue;
      }
      this.log(`connect: provider ${p.id} advertises ${models.length} model(s)`);
      for (const m of models) {
        try {
          const info = await llm.resolveModelInfo(p.id, m.id);
          this.log(`connect:   ${p.id}/${m.id} inputModalities=${JSON.stringify(info.inputModalities)}`);
          if (info.inputModalities?.includes("image")) {
            this.log(`connect: vision model selected: ${p.id}/${m.id}`);
            return { provider: p.id, model: m.id };
          }
        } catch (error) {
          this.log(`connect:   resolveModelInfo(${p.id}/${m.id}) failed: ${String(error)}`);
        }
      }
    }
    this.log("connect: no image-capable model found via auto-detection");
    return null;
  }

  private log(message: string): void {
    (this.ctx.get("logger") as { info?: (...args: unknown[]) => void } | undefined)?.info?.(message);
  }

  private warn(message: string): void {
    (this.ctx.get("logger") as { warn?: (...args: unknown[]) => void } | undefined)?.warn?.(message);
  }

  /**
   * Send a task-end card and report a delivery failure instead of discarding it.
   *
   * The catch used to be a bare `undefined`, which made a dropped card and a card
   * with nothing to say indistinguishable. It is neither: this card is the
   * durable record of the turn — the result text and the token/duration summary —
   * and the streaming card it replaces is meanwhile stuck on its last frame. A
   * silent failure here leaves the user watching a frozen "running" indicator
   * with no reason to think anything went wrong.
   *
   * The log is the only report available: the user-facing channel is precisely
   * what just failed, so there is nothing to send the notice on.
   */
  private async sendTaskCard(msg: InboundMessage, card: SummaryCard, kind: string): Promise<void> {
    try {
      await this.adapter.sendCard(this.taskTarget(msg), card);
    } catch (error) {
      this.warn(`connect: ${kind} card could not be delivered to ${this.channel}/${this.chatKey}: ${String(error)}`);
    }
  }

  private static readTodos(events: readonly SessionEvent[]): TodoItem[] {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (event.type === "todo/write") return [...event.data.todos];
    }
    return [];
  }

  private touchBinding(msg: InboundMessage): void {
    const binding = this.bindings.get(this.channel, this.chatKey);
    if (binding === undefined) return;
    const next = { ...binding, ownerKey: msg.senderKey, lastActiveAt: Date.now() };
    if (typeof this.bindings.update === "function") this.bindings.update(this.channel, this.chatKey, current => current ? { ...current, ownerKey: msg.senderKey, lastActiveAt: next.lastActiveAt } : next);
    else this.bindings.put(next);
  }

  private async sendSummary(msg: InboundMessage, outcome: TurnOutcome): Promise<void> {
    const lines = [this.t.taskEnded(this.reasonLabel(outcome.reason))];
    if (outcome.code !== undefined) lines.push(this.t.errorCode(outcome.code));
    if (outcome.message !== undefined) lines.push(this.t.reasonMessage(truncate(outcome.message)));
    // Full answer here too: on a failed/aborted turn this summary is the only
    // report of what was produced before the stop, and truncating it hides
    // exactly the part the user needs to judge whether any of it is usable.
    if (outcome.text !== "") lines.push(this.t.produced(outcome.text));
    const card: SummaryCard = { markdown: lines.join("\n") };
    await this.sendTaskCard(msg, card, "summary");
  }

  /** Context-window usage at or above this percentage suggests compaction. */
  /**
   * How long a streaming card can be trusted to still exist.
   *
   * Feishu closes a streaming card ten minutes after it is created — stated three times in
   * the Lark SDK's own comments ("Feishu auto-closes after 10min"). Treated as a hard
   * boundary here because edits to a closed card are accepted by the API and then simply
   * not shown, which is the worst failure mode available: no error, no log, no update.
   *
   * The value is deliberately the conservative reading of the documented figure.
   */
  private static readonly CARD_LIFETIME_MS = 10 * 60_000;

  /**
   * The card lifetime this runner uses.
   *
   * Overridable so the behaviour can be tested without holding a turn open for ten real
   * minutes — a rule that only shows up on long turns is exactly the kind that goes
   * untested, and this one already shipped broken once. The override is not exposed as
   * user configuration: it is a Feishu platform constant, not a preference.
   */
  private readonly cardLifetimeMs: number;

  private static readonly COMPACT_THRESHOLD_PCT = 75;

  /**
   * How many automatic resume attempts one turn may make.
   *
   * Bounded on purpose: a provider that is down rather than flaky does not recover because
   * we asked again, and an unbounded retry turns a transient error into a request loop that
   * costs money. Five attempts at the default two-minute interval spans about ten minutes,
   * which covers a dropped connection or a rolling restart.
   */
  private static readonly MAX_RESUME_ATTEMPTS = 5;

  /**
   * Send a compact task-end card: the model used, input/output tokens, elapsed
   * time, and whether compaction is advisable given context-window usage.
   */
  private async sendTurnStats(msg: InboundMessage, outcome: TurnOutcome): Promise<void> {
    const hasStats = outcome.model !== undefined || outcome.inputTokens !== undefined || outcome.outputTokens !== undefined;
    const hasResult = outcome.reason === "completed" && outcome.text !== "";
    // No stats and no result to report — nothing to show (a bare stats card with
    // only a duration would be noise).
    if (!hasStats && !hasResult) return;
    const lines: string[] = [
      this.t.taskStatsHeader(outcome.elapsedMs === undefined ? "—" : this.t.taskDuration(outcome.elapsedMs)),
    ];
    if (outcome.model !== undefined) lines.push(this.t.taskStatsModel(outcome.model));
    if (outcome.inputTokens !== undefined) {
      lines.push(this.t.taskStatsTokensIn(fmtTokens(outcome.inputTokens), outcome.cacheReadTokens !== undefined ? fmtTokens(outcome.cacheReadTokens) : undefined));
    }
    if (outcome.outputTokens !== undefined) lines.push(this.t.taskStatsTokensOut(fmtTokens(outcome.outputTokens)));
    if (outcome.steps !== undefined) lines.push(this.t.taskStatsSteps(outcome.steps));
    // Context usage is part of every turn-end report, by request: the user wants
    // to see where the window stands after each round without asking. When the
    // window is unknown the absolute token count is still reported with an
    // explicit "window unknown" rather than omitting the line — a silently
    // missing field reads as "nothing to worry about", which is the opposite of
    // what a usage report is for.
    if (outcome.contextWindow !== undefined && outcome.contextWindow > 0 && outcome.contextSize !== undefined) {
      const pct = Math.round((outcome.contextSize / outcome.contextWindow) * 100);
      lines.push(this.t.taskStatsContext(`${pct}`, fmtTokens(outcome.contextWindow)));
      // The advice names the *active* rule: with auto-compaction on, telling the
      // user to send /compact by hand would be wrong — it is already handled.
      if (this.autoCompact) {
        lines.push(
          pct >= this.autoCompactThresholdPct
            ? this.t.taskStatsAutocompactDue(`${this.autoCompactThresholdPct}`)
            : this.t.taskStatsAutocompactArmed(`${this.autoCompactThresholdPct}`),
        );
      } else {
        lines.push(pct >= AgentRunner.COMPACT_THRESHOLD_PCT ? this.t.taskStatsCompactSuggest : this.t.taskStatsCompactOk);
      }
    } else if (outcome.contextSize !== undefined) {
      lines.push(this.t.taskStatsContextUnknown(fmtTokens(outcome.contextSize)));
    }
    // A finished task's answer must survive the end of the run: the live
    // streaming card shows the output as it is produced, but the stats card is
    // the durable post-task report. When the turn completed and produced text,
    // append the result here instead of leaving a bare stats card.
    if (hasResult) {
      lines.push("");
      // The full answer, NOT `truncate(outcome.text, 300)`. This card is the
      // durable post-task report — under `result` it is the *only* place the
      // answer appears, so a 300-char cap silently shipped a third of a long
      // answer and looked like the agent had stopped mid-sentence.
      lines.push(this.t.produced(outcome.text));
    }
    const card: SummaryCard = { markdown: lines.join("\n") };
    await this.sendTaskCard(msg, card, "stats");
  }

  private async handleCommand(command: Command, msg: InboundMessage): Promise<void> {
    const target = this.target(msg);
    switch (command.kind) {
      case "new": {
        if (!(await this.confirmAction(target, this.t.confirmNewText))) {
          await this.adapter.sendText(target, this.t.actionCancelled);
          break;
        }
        await this.newChat(msg);
        await this.adapter.sendText(target, this.t.newChatDone);
        break;
      }
      case "clear": {
        if (!(await this.confirmAction(target, this.t.confirmClearText))) {
          await this.adapter.sendText(target, this.t.actionCancelled);
          break;
        }
        await this.clearChat(msg);
        await this.adapter.sendText(target, this.t.chatCleared);
        break;
      }
      case "stop": {
        this.agent?.cancel({ kind: "user" });
        await this.adapter.sendText(target, this.t.stopRequested);
        break;
      }
      case "status": {
        await this.showStatus(target);
        break;
      }
      case "task": {
        await this.showTasks(target);
        break;
      }
      case "dir": {
        if (command.path === undefined) {
          await this.menu.openMenu(target, msg, "workspace", ["root"]);
          break;
        }
        const path = command.path;
        if (!isAbsolute(path)) {
          await this.adapter.sendText(target, this.t.dirUsage);
          break;
        }
        try {
          if (!existsSync(path) || !statSync(path).isDirectory()) {
            await this.adapter.sendText(target, this.t.dirNotExists(path));
            break;
          }
        } catch {
          await this.adapter.sendText(target, this.t.dirUnreadable(path));
          break;
        }
        this.workDir = path;
        await this.newChat(msg);
        await this.adapter.sendText(target, this.t.dirSwitched(path));
        break;
      }
      case "chat": {
        await this.menu.openMenu(target, msg, "chat", ["root"]);
        break;
      }
      case "menu": {
        await this.menu.openMenu(target, msg, "root");
        break;
      }
      case "settings": {
        await this.menu.openMenu(target, msg, "settings", ["root"]);
        break;
      }
      case "plugins": {
        await this.showPlugins(target);
        break;
      }
      case "workspace": {
        if (command.path === undefined) {
          await this.adapter.sendText(target, this.t.workspaceUsage);
          break;
        }
        await this.createWorkspace(command.path, target);
        break;
      }
      case "compact": {
        await this.compact(target, msg);
        break;
      }
      case "history": {
        await this.showHistory(target, command.limit ?? 10, msg.senderKey);
        break;
      }
      case "goals": {
        await this.showGoals(target);
        break;
      }
      case "schedule": {
        await this.showSchedule(target);
        break;
      }
      case "model": {
        await this.menu.openMenu(target, msg, "model", ["root"]);
        break;
      }
      case "notify": {
        await this.openNotifyPicker(target, msg);
        break;
      }
      case "progress": {
        await this.openProgressPicker(target, msg);
        break;
      }
      case "autocompact": {
        await this.handleAutocompact(command.arg, target);
        break;
      }
      case "workspaces": {
        await this.showAllWorkspaces(target);
        break;
      }
      case "mirror": {
        await this.handleMirror(target, msg);
        break;
      }
      case "unlock": {
        await this.handleUnlock(target);
        break;
      }
      case "renew": {
        await this.handleRenewLock(target);
        break;
      }
      case "export": {
        await this.handleExport(target, command.format);
        break;
      }
      case "ps": {
        await this.handleAppend(command.text, target, msg);
        break;
      }
      case "remind": {
        await this.handleRemind(command.text, target, msg);
        break;
      }
      case "send": {
        await this.handleSend(command.path, target);
        break;
      }
      case "broadcast": {
        await this.handleBroadcast(command.text, target, msg);
        break;
      }
      case "invite": {
        await this.handleInvite(command.admin, command.minutes, target, msg, command.invalid === true);
        break;
      }
      case "members": {
        await this.handleMembers(target, msg);
        break;
      }
      case "kick": {
        await this.handleKick(command.userKey, target, msg);
        break;
      }
      case "role": {
        await this.handleRole(command.userKey, command.role, target, msg);
        break;
      }
      case "usage": {
        await this.handleUsage(command.days, target, msg, command.invalid === true);
        break;
      }
      case "quota": {
        await this.handleQuota(command.arg, target, msg);
        break;
      }
      case "doctor": {
        await this.handleDoctor(target);
        break;
      }
      case "help": {
        await this.adapter.sendText(target, helpText(this.t));
        break;
      }
      default:
        break;
    }
  }

  private async disposeAgent(): Promise<void> {
    const agent = this.agent;
    const handle = this.handle;
    this.agent = undefined;
    this.handle = undefined;
    this.turn = undefined;
    if (agent !== undefined) {
      agent.cancel({ kind: "disposed" });
      await agent.whenIdle().catch(() => undefined);
    }
    await handle?.dispose().catch(() => undefined);
  }

  /**
   * `/ps <note>` — append a note to the running task. Uses the agent's `steer`
   * inbox: a running driver consumes the note at its next step boundary (so it
   * steers the in-flight task), and an idle driver starts a new turn with it.
   */
  private async handleAppend(text: string, target: OutboundTarget, msg: InboundMessage): Promise<void> {
    if (text === "") {
      await this.adapter.sendText(target, this.t.psUsage);
      return;
    }
    const agent = this.agent;
    if (agent === undefined) {
      await this.adapter.sendText(target, this.t.psNoActiveSession);
      return;
    }
    if (this.config.teamMode && this.effectiveTeamRole(msg.senderKey) !== "owner") {
      const quota = this.team?.checkQuota(this.channel, msg.senderKey);
      if (quota?.exceeded && quota.limit !== undefined) {
        await this.adapter.sendText(target, this.t.teamQuotaExceeded(this.teamTokenText(quota.used), this.teamTokenText(quota.limit))).catch(() => undefined);
        return;
      }
    }
    if (!this.running) {
      // An idle `/ps` used to call steer() directly and start a turn outside
      // runTurn: no quota boundary, no usage record, no turn stats. Treat it
      // as the ordinary next message so all of those paths apply.
      this.queue.push({ ...msg, text });
      void this.drain();
      return;
    }
    // Steering a turn already being driven stays inside that turn, whose
    // final events are summarized and recorded by runTurn.
    const note = this.t.psAppendLabel(text);
    const content = await this.buildUserContent({ ...msg, text: note });
    agent.steer(createUserMessage({ content, source: { kind: "user" } }));
    this.touchBinding(msg);
    await this.adapter.sendText(target, this.t.psReceived(text));
  }

  /**
   * `/remind <time> <text>` — persist a chat-level reminder that fires
   * without waking the agent (see src/scheduler.ts).
   */
  private async handleRemind(argText: string, target: OutboundTarget, msg: InboundMessage): Promise<void> {
    if (this.reminders === undefined) {
      await this.adapter.sendText(target, this.t.reminderNoText);
      return;
    }
    const arg = argText.trim();
    if (arg === "") {
      await this.adapter.sendText(target, this.t.reminderNoText);
      return;
    }
    const space = arg.indexOf(" ");
    const time = space === -1 ? arg : arg.slice(0, space);
    const body = space === -1 ? "" : arg.slice(space + 1).trim();
    const dueAt = parseRemindTime(time);
    if (dueAt === undefined) {
      await this.adapter.sendText(target, this.t.reminderParseFailed(time));
      return;
    }
    if (body === "") {
      await this.adapter.sendText(target, this.t.reminderNoText);
      return;
    }
    const { persisted } = this.reminders.add({
      channel: this.channel,
      chatKey: this.chatKey,
      chatType: this.chatType,
      text: body,
      dueAt,
      ownerKey: msg.senderKey,
    });
    // Two outcomes and one message would hide half of one: the reminder is live in
    // this process and will fire, but a failed write means it will not survive a
    // restart. Saying only 「已设置」 is how a reminder set for tomorrow quietly
    // disappears overnight, and refusing to set it at all would be the opposite lie.
    const line = this.t.reminderSet(formatRemindAt(dueAt, this.language), body);
    await this.adapter.sendText(target, persisted ? line : `${line}\n${this.t.reminderNotPersisted}`);
  }

  /**
   * `/send <path>` — deliver a file from the workspace through the channel's
   * `sendFile` capability; falls back to sending the path as text.
   */
  private async handleSend(pathArg: string, target: OutboundTarget): Promise<void> {
    if (pathArg === "") {
      await this.adapter.sendText(target, this.t.sendUsage);
      return;
    }
    const workspaces = [...(this.config.workspaces ?? []), ...this.listWorkspaces().map(w => w.path)];
    const file = await readOutboundFile(pathArg, this.workDir, workspaces);
    if ("error" in file) {
      const message = file.error === "outside" ? this.t.sendOutside(file.path)
        : file.error === "directory" ? this.t.sendIsDir(file.path)
        : file.error === "too-large" ? this.t.sendTooLarge(file.path) : this.t.sendNotFound(file.path);
      await this.adapter.sendText(target, message);
      return;
    }
    if (this.adapter.sendFile === undefined) {
      // Network-disabled adapters still show the canonical path.
      await this.adapter.sendText(target, `${this.t.sendUnsupported}\n${file.path}`);
      return;
    }
    try {
      await this.adapter.sendFile(target, file.data, { filename: file.filename });
      await this.adapter.sendText(target, this.t.sendSent(file.path));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await this.adapter.sendText(target, this.t.sendFailed(truncate(detail)));
    }
  }

  /**
   * Deliver files the agent declared with DSH 0.4's `present` tool. Declarations
   * are per turn and deduplicated; channels without file support get the paths.
   */
  private async deliverPresentedFiles(msg: InboundMessage): Promise<void> {
    if (this.presentedFiles.size === 0) return;
    const files = [...this.presentedFiles.values()];
    this.presentedFiles.clear();
    const target = this.target(msg);
    if (this.adapter.sendFile === undefined) {
      const list = files.map((file) => `- ${file.path}${file.description === undefined ? "" : ` — ${file.description}`}`).join("\n");
      await this.adapter.sendText(target, this.t.presentedFilesUnsupported(list)).catch(() => undefined);
      return;
    }
    for (const file of files) {
      const loaded = await readDeliverableFile(file.path, this.workDir, this.config.workspaces);
      if ("error" in loaded) {
        // Do not echo a rejected host path into a group chat; its basename is
        // enough to tell the requester that the file was not uploaded.
        const shown = loaded.error === "outside" ? basename(file.path) : file.path;
        const detail = loaded.error === "too-large"
          ? this.t.sendTooLarge(shown)
          : loaded.error === "directory"
            ? this.t.sendIsDir(shown)
            : loaded.error === "outside"
              ? this.t.sendOutside(shown)
              : this.t.sendNotFound(shown);
        await this.adapter.sendText(target, this.t.presentedFileFailed(shown, detail)).catch(() => undefined);
        continue;
      }
      try {
        await this.adapter.sendFile(target, loaded.data, { filename: loaded.filename });
        await this.adapter.sendText(target, this.t.presentedFileSent(loaded.path, file.description)).catch(() => undefined);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        await this.adapter.sendText(target, this.t.presentedFileFailed(file.path, truncate(detail))).catch(() => undefined);
      }
    }
  }

  /** Optional DSH 0.4 action-card service; absent in older or minimal hosts. */
  private actionCardsService(): ActionCardsLike | undefined {
    return this.ctx.get("actionCards") as ActionCardsLike | undefined;
  }

  private actionCardVerbLabel(label: ActionCardLabel): string {
    switch (label) {
      case "enable": return this.t.actionCardVerbEnable;
      case "approve": return this.t.actionCardVerbApprove;
      case "create": return this.t.actionCardVerbCreate;
      case "retry": return this.t.actionCardVerbRetry;
      case "undo": return this.t.actionCardVerbUndo;
      case "restore": return this.t.actionCardVerbRestore;
      case "cancel": return this.t.actionCardVerbCancel;
    }
  }

  private actionCardResultText(title: string, result: ActionCardResult): string {
    if (result.status === "accepted") return this.t.actionCardAccepted(title);
    if (result.status === "refused") return this.t.actionCardRefused(title, result.reason);
    if (result.status === "unconfirmed") return this.t.actionCardUnconfirmed(title, result.reason);
    const settled = this.t.actionCardSettled(title, this.t.actionCardPhase(result.decision.phase));
    return result.decision.data?.application === "restart-required"
      ? `${settled}\n${this.t.actionCardRestartRequired}`
      : settled;
  }

  /** Offer this turn's new action cards; unknown kinds stay informational. */
  private offerActionCards(
    agent: Agent,
    msg: InboundMessage,
    cards: readonly ActionCardProposal[],
    decisions: Readonly<Record<string, ActionCardDecision>>,
  ): void {
    for (const card of cards) {
      // Built-in cards enable plugins and create/install host pages (global
      // Remote operations in DSH). An invited team member is not an admin of
      // the host merely because they may chat with this agent.
      if (this.config.teamMode && !this.isTeamAdmin(msg.senderKey)) {
        void this.adapter
          .sendText(this.taskTarget(msg), this.t.actionCardAdminOnly(card.title))
          .catch(() => undefined);
        continue;
      }
      const plan = actionCardPlan(card, decisions[card.cardId]);
      if (plan === undefined) {
        void this.adapter
          .sendText(this.taskTarget(msg), this.t.actionCardWebOnly(card.title, card.brief))
          .catch(() => undefined);
        continue;
      }
      void this.askActionCard(agent, msg, card, plan).catch((error) => {
        this.log(`connect: action card ${card.cardId} failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }

  /**
   * Ask for the one safe action chat can offer. This runs detached from the
   * turn drain: waiting for a tap must not block the next message in the queue.
   */
  private async askActionCard(
    agent: Agent,
    msg: InboundMessage,
    card: ActionCardProposal,
    plan: ActionCardPlan,
  ): Promise<void> {
    const service = this.actionCardsService();
    if (service === undefined) return;
    const options = [{ id: "action:run", label: this.actionCardVerbLabel(plan.label) }];
    if (plan.canDismiss) options.push({ id: "action:dismiss", label: this.t.actionCardDismiss });
    const target = this.taskTarget(msg);
    const prompt = {
      title: card.title,
      description: card.brief,
      options,
      ownerKey: msg.senderKey,
      columnsPerRow: 2,
      footer: this.t.actionCardFooter,
    };
    let picked: { choice: string | undefined; messageId?: string };
    let messageId: string | undefined;
    for (;;) {
      try {
        picked = await this.adapter.promptChoice(
          target,
          prompt,
          messageId,
          undefined,
          undefined,
          { id: `action-card:${card.cardId}`, senderKey: msg.senderKey },
        );
      } catch (error) {
        this.log(`connect: action card prompt failed: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (picked.choice === "revive") {
        // Feishu expiry settles promptChoice with the explicit revive request.
        // It asks to redraw the same card; it is not an answer or dismissal.
        if (picked.messageId !== undefined && picked.messageId !== "") messageId = picked.messageId;
        continue;
      }
      break;
    }
    if (picked.choice === undefined) return;
    let result: ActionCardResult;
    try {
      if (picked.choice === "action:run") {
        result = await service.act(agent, card.cardId, plan.verb, plan.payload);
      } else if (picked.choice === "action:dismiss") {
        result = await service.act(agent, card.cardId, "dismiss");
      } else {
        // Unknown adapter choice strings must never fall through to dismiss.
        this.log(`connect: unexpected action-card choice ${JSON.stringify(picked.choice)}`);
        return;
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await this.adapter.sendText(this.taskTarget(msg), this.t.actionCardFailed(card.title, truncate(detail))).catch(() => undefined);
      return;
    }
    await this.adapter.sendText(this.taskTarget(msg), this.actionCardResultText(card.title, result)).catch(() => undefined);
  }

  /**
   * `/broadcast <text>` — admins push a message to every bound chat.
   * Admin gating lives in the connect service (allowUsers).
   */
  private async handleBroadcast(text: string, target: OutboundTarget, msg: InboundMessage): Promise<void> {
    const service = this.ctx.get("connect") as
      | { broadcast?(senderKey: string, markdown: string, channel?: string): Promise<{ ok: boolean; reason?: "disabled" | "not-admin"; count?: number }> }
      | undefined;
    if (service?.broadcast === undefined) {
      await this.adapter.sendText(target, this.t.broadcastUnsupported);
      return;
    }
    const result = await service.broadcast(msg.senderKey, text, this.channel);
    if (!result.ok) {
      await this.adapter.sendText(target, result.reason === "disabled" ? this.t.broadcastDisabled : this.t.broadcastNotAdmin);
      return;
    }
    await this.adapter.sendText(target, this.t.broadcastSent(result.count ?? 0));
  }

  /** Configured static admins for this channel — the owners in team mode. */
  private staticOwnerKeys(): string[] {
    return this.config.channelAccess[this.channel]?.allowUsers ?? this.config.allowUsers;
  }

  /** `owner` is configured, `admin` / `member` come from the invite store. */
  private effectiveTeamRole(senderKey: string): "owner" | TeamRole | undefined {
    if (!this.config.teamMode) return undefined;
    if (this.staticOwnerKeys().includes(senderKey)) return "owner";
    return this.team?.member(this.channel, senderKey)?.role;
  }

  private isTeamAdmin(senderKey: string): boolean {
    const role = this.effectiveTeamRole(senderKey);
    return role === "owner" || role === "admin";
  }

  private teamRoleLabel(role: "owner" | TeamRole): string {
    return role === "owner" ? this.t.teamRoleOwner : role === "admin" ? this.t.teamRoleAdmin : this.t.teamRoleMember;
  }

  private teamTokenText(tokens: number): string {
    return fmtTokens(tokens);
  }

  /** `/invite [minutes]` / `/invite-admin [minutes]` — issue a single-use code. */
  private async handleInvite(admin: boolean, minutes: number | undefined, target: OutboundTarget, msg: InboundMessage, invalid = false): Promise<void> {
    if (invalid || (minutes !== undefined && (!Number.isSafeInteger(minutes) || minutes <= 0))) {
      await this.adapter.sendText(target, this.t.teamInviteUsage);
      return;
    }
    if (!this.config.teamMode) {
      await this.adapter.sendText(target, this.t.teamDisabled);
      return;
    }
    if (this.team === undefined) {
      await this.adapter.sendText(target, this.t.teamUnavailable);
      return;
    }
    const role = this.effectiveTeamRole(msg.senderKey);
    if (admin ? role !== "owner" : role !== "owner" && role !== "admin") {
      await this.adapter.sendText(target, admin ? this.t.teamOwnerOnly : this.t.teamAdminOnly);
      return;
    }
    const ttlMin = Math.min(7 * 24 * 60, Math.max(1, Math.round(minutes ?? 30)));
    const created = this.team.createInvite({
      channel: this.channel,
      role: admin ? "admin" : "member",
      createdBy: msg.senderKey,
      ttlMs: ttlMin * 60_000,
    });
    if (created === undefined) {
      await this.adapter.sendText(target, this.t.teamInviteFailed);
      return;
    }
    await this.adapter.sendText(
      target,
      this.t.teamInviteCreated(created.code, ttlMin, this.teamRoleLabel(created.role))
        + (created.persisted ? "" : `\n${this.t.teamNotPersisted}`),
    );
  }

  /**
   * `/members` — configured owners plus invited admins and members. Only team
   * admins see token usage; an ordinary member gets the roster and roles.
   */
  private async handleMembers(target: OutboundTarget, msg: InboundMessage): Promise<void> {
    if (!this.config.teamMode || this.team === undefined) {
      await this.adapter.sendText(target, this.config.teamMode ? this.t.teamUnavailable : this.t.teamDisabled);
      return;
    }
    const owners = [...new Set(this.staticOwnerKeys())].filter((user) => user !== "");
    const dynamic = this.team.membersFor(this.channel).filter((member) => !owners.includes(member.userKey));
    const admin = this.isTeamAdmin(msg.senderKey);
    const lines: string[] = [];
    for (const user of owners) {
      if (!admin) {
        lines.push(this.t.teamMemberLineRoster(this.t.teamRoleOwner, user));
        continue;
      }
      const totals = this.team.usageFor(this.channel, user);
      lines.push(
        this.t.teamMemberLine(
          this.t.teamRoleOwner,
          user,
          this.teamTokenText(totals.inputTokens + totals.outputTokens),
          totals.turns,
          totals.dailyTokenLimit === undefined ? undefined : this.teamTokenText(totals.dailyTokenLimit),
        ),
      );
    }
    for (const member of dynamic) {
      if (!admin) {
        lines.push(this.t.teamMemberLineRoster(this.teamRoleLabel(member.role), member.userKey));
        continue;
      }
      const totals = this.team.usageFor(this.channel, member.userKey);
      lines.push(
        this.t.teamMemberLine(
          this.teamRoleLabel(member.role),
          member.userKey,
          this.teamTokenText(totals.inputTokens + totals.outputTokens),
          totals.turns,
          member.dailyTokenLimit === undefined ? undefined : this.teamTokenText(member.dailyTokenLimit),
        ),
      );
    }
    await this.adapter.sendText(
      target,
      lines.length === 0 ? this.t.teamMembersEmpty : `${this.t.teamMembersHeader(owners.length + dynamic.length)}\n${lines.join("\n")}`,
    );
  }

  /** `/kick <user>` — remove an invited member. Configured owners stay. */
  private async handleKick(userKeyRaw: string, target: OutboundTarget, msg: InboundMessage): Promise<void> {
    if (!this.config.teamMode || this.team === undefined) {
      await this.adapter.sendText(target, this.config.teamMode ? this.t.teamUnavailable : this.t.teamDisabled);
      return;
    }
    if (this.effectiveTeamRole(msg.senderKey) !== "owner") {
      await this.adapter.sendText(target, this.t.teamOwnerOnly);
      return;
    }
    const userKey = userKeyRaw.trim();
    if (userKey === "") {
      await this.adapter.sendText(target, this.t.teamKickUsage);
      return;
    }
    if (this.staticOwnerKeys().includes(userKey)) {
      await this.adapter.sendText(target, this.t.teamConfigOwned(userKey));
      return;
    }
    const removed = this.team.removeMember(this.channel, userKey);
    if (!removed.ok) {
      await this.adapter.sendText(target, this.t.teamNotMember(userKey));
      return;
    }
    await this.adapter.sendText(target, this.t.teamKicked(userKey) + (removed.persisted ? "" : `\n${this.t.teamNotPersisted}`));
  }

  /** `/role <user> admin|member` — invite-store roles only; owners are configured. */
  private async handleRole(userKeyRaw: string, roleRaw: string, target: OutboundTarget, msg: InboundMessage): Promise<void> {
    if (!this.config.teamMode || this.team === undefined) {
      await this.adapter.sendText(target, this.config.teamMode ? this.t.teamUnavailable : this.t.teamDisabled);
      return;
    }
    if (this.effectiveTeamRole(msg.senderKey) !== "owner") {
      await this.adapter.sendText(target, this.t.teamOwnerOnly);
      return;
    }
    const userKey = userKeyRaw.trim();
    const role = roleRaw.trim().toLowerCase();
    if (userKey === "" || (role !== "admin" && role !== "member")) {
      await this.adapter.sendText(target, this.t.teamRoleUsage);
      return;
    }
    if (this.staticOwnerKeys().includes(userKey)) {
      await this.adapter.sendText(target, this.t.teamConfigOwned(userKey));
      return;
    }
    const changed = this.team.setRole(this.channel, userKey, role);
    if (!changed.ok) {
      await this.adapter.sendText(target, this.t.teamNotMember(userKey));
      return;
    }
    await this.adapter.sendText(
      target,
      this.t.teamRoleChanged(userKey, this.teamRoleLabel(role)) + (changed.persisted ? "" : `\n${this.t.teamNotPersisted}`),
    );
  }

  /** `/usage [days]` — admins see the whole channel; members see only themselves. */
  private async handleUsage(daysArg: number | undefined, target: OutboundTarget, msg: InboundMessage, invalid = false): Promise<void> {
    if (invalid || (daysArg !== undefined && (!Number.isSafeInteger(daysArg) || daysArg < 1 || daysArg > 90))) {
      await this.adapter.sendText(target, this.t.teamUsageUsage);
      return;
    }
    if (!this.config.teamMode || this.team === undefined) {
      await this.adapter.sendText(target, this.config.teamMode ? this.t.teamUnavailable : this.t.teamDisabled);
      return;
    }
    const days = daysArg ?? 1;
    const admin = this.isTeamAdmin(msg.senderKey);
    const rows = this.team.usageSummary(this.channel, days, admin ? undefined : msg.senderKey);
    if (rows.length === 0) {
      await this.adapter.sendText(target, this.t.teamUsageEmpty(days));
      return;
    }
    const lines = rows.map((row) =>
      this.t.teamUsageLine(
        row.userKey,
        this.teamTokenText(row.inputTokens + row.outputTokens),
        row.turns,
        row.dailyTokenLimit === undefined ? undefined : this.teamTokenText(row.dailyTokenLimit),
      ),
    );
    await this.adapter.sendText(target, `${this.t.teamUsageHeader(days, rows.length)}\n${lines.join("\n")}`);
  }

  /**
   * `/quota` — show own quota; `/quota <user>` shows one; `/quota <user> <n|off>`
   * sets a daily token limit (admins/owners only).
   */
  private async handleQuota(arg: string, target: OutboundTarget, msg: InboundMessage): Promise<void> {
    if (!this.config.teamMode || this.team === undefined) {
      await this.adapter.sendText(target, this.config.teamMode ? this.t.teamUnavailable : this.t.teamDisabled);
      return;
    }
    const parts = arg.trim().split(/\s+/).filter((part) => part !== "");
    const describe = (userKey: string): string => {
      const totals = this.team!.usageFor(this.channel, userKey);
      return this.t.teamQuotaLine(
        userKey,
        this.teamTokenText(totals.inputTokens + totals.outputTokens),
        totals.turns,
        totals.dailyTokenLimit === undefined ? undefined : this.teamTokenText(totals.dailyTokenLimit),
      );
    };
    if (parts.length === 0) {
      await this.adapter.sendText(target, describe(msg.senderKey));
      return;
    }
    if (parts.length === 1) {
      if (parts[0] !== msg.senderKey && !this.isTeamAdmin(msg.senderKey)) {
        await this.adapter.sendText(target, this.t.teamAdminOnly);
        return;
      }
      await this.adapter.sendText(target, describe(parts[0]));
      return;
    }
    if (parts.length !== 2) {
      await this.adapter.sendText(target, this.t.teamQuotaUsage);
      return;
    }
    if (!this.isTeamAdmin(msg.senderKey)) {
      await this.adapter.sendText(target, this.t.teamAdminOnly);
      return;
    }
    const [userKey, rawLimit] = parts;
    let limit: number | undefined;
    if (rawLimit.toLowerCase() === "off" || rawLimit === "0") {
      limit = undefined;
    } else if (/^\d+$/.test(rawLimit) && Number.isSafeInteger(Number(rawLimit)) && Number(rawLimit) > 0) {
      limit = Number(rawLimit);
    } else {
      await this.adapter.sendText(target, this.t.teamQuotaUsage);
      return;
    }
    if (this.staticOwnerKeys().includes(userKey)) {
      await this.adapter.sendText(target, this.t.teamOwnerNoQuota(userKey));
      return;
    }
    const limited = this.team.setDailyTokenLimit(this.channel, userKey, limit);
    if (!limited.ok) {
      await this.adapter.sendText(target, this.t.teamNotMember(userKey));
      return;
    }
    await this.adapter.sendText(
      target,
      (limit === undefined ? this.t.teamQuotaCleared(userKey) : this.t.teamQuotaSet(userKey, this.teamTokenText(limit)))
        + (limited.persisted ? "" : `\n${this.t.teamNotPersisted}`),
    );
  }

  /** `/doctor` — run the same checks the settings pane's connect health button uses. */
  private async handleDoctor(target: OutboundTarget): Promise<void> {
    const service = this.ctx.get("connect") as { doctor?: (workDir?: string) => Promise<import("./doctor.js").DoctorReport> } | undefined;
    if (typeof service?.doctor !== "function") {
      await this.adapter.sendText(target, this.t.doctorUnavailable);
      return;
    }
    try {
      // Check this chat's actual working directory (which `/dir` can change),
      // not an unrelated global default workspace.
      const report = await service.doctor(this.workDir);
      const lines = [this.t.doctorHeader, ...report.checks.map((check) => this.t.doctorLine(check))];
      const failed = report.checks.filter((check) => check.status === "fail").length;
      lines.push(failed === 0 ? this.t.doctorSummaryOk : this.t.doctorSummaryProblems(failed));
      await this.adapter.sendText(target, lines.join("\n"));
    } catch (error) {
      await this.adapter.sendText(target, this.t.doctorUnavailable);
    }
  }

  private recordSession(sessionId: string, title: string, ownerKey: string): void {
    const binding = this.bindings.get(this.channel, this.chatKey);
    const others = (binding?.sessions ?? []).filter((s) => s.sessionId !== sessionId);
    const sessions: ChatSessionRecord[] = [
      { sessionId, title, createdAt: Date.now(), lastActiveAt: Date.now(), workDir: this.workDir },
      ...others,
    ].slice(0, 50);
    // Spread the existing binding so per-chat settings (language, notify
    // level, progress interval, welcomedAt…) survive the first session record.
    this.bindings.put({
      ...(binding ?? { channel: this.channel, chatKey: this.chatKey, chatType: this.chatType }),
      sessionId,
      ownerKey,
      createdAt: binding?.createdAt ?? Date.now(),
      lastActiveAt: Date.now(),
      sessions,
    });
  }

  /**
   * Automatically create a Web mirror for the session.
   * This enables DSH Web GUI to view and interact with the conversation
   * without requiring manual `/mirror` command.
   */
  private autoCreateWebMirror(sessionId: string, ownerKey: string): void {
    // Check if auto-mirror is enabled in config
    if (!this.config.autoMirror) return;
    
    // Only auto-create for Feishu channel (not for Web itself)
    if (this.channel !== "feishu") return;
    
    const binding = this.bindings.get(this.channel, this.chatKey);
    if (binding === undefined) return;
    
    // Check if mirror already exists
    if (binding.webMirrorSessionId !== undefined) {
      return; // Mirror already configured
    }
    
    // Auto-create mirror with default settings
    const defaultTimeoutMs = 5 * 60 * 1000; // 5 minutes
    
    this.bindings.put({
      ...binding,
      webMirrorSessionId: sessionId,
      lockOwner: "feishu", // Feishu owns the lock initially
      lockAcquiredAt: Date.now(),
      lockTimeoutMs: defaultTimeoutMs,
      lastActiveAt: Date.now(),
    });
    
    this.log(`connect: auto-created Web mirror for session ${sessionId}`);
  }

  /** Rebind only if a slow teardown did not race a newer owner/session/settings. */
  private bindingStillAt(binding: ChatBinding | undefined): boolean {
    const latest = this.bindings.get(this.channel, this.chatKey);
    return latest === binding || (binding !== undefined && latest !== undefined
      && latest.ownerKey === binding.ownerKey && latest.sessionId === binding.sessionId);
  }

  async newChat(msg: InboundMessage): Promise<void> {
    const initial = this.bindings.get(this.channel, this.chatKey);
    await this.disposeAgent();
    // Check the actual replacement, not the snapshot captured before teardown.
    const latest = this.bindings.get(this.channel, this.chatKey);
    if (initial !== undefined && (latest !== initial || (latest.createdAt !== initial.createdAt
      || latest.sessionId !== initial.sessionId || latest.ownerKey !== initial.ownerKey))) return;
    if (latest !== undefined && latest.createdAt === initial?.createdAt) {
      this.bindings.put({
        ...latest,
        sessionId: "",
        webMirrorSessionId: undefined,
        lockOwner: undefined,
        lockAcquiredAt: undefined,
        queuedMessages: [],
        ownerKey: msg.senderKey,
        lastActiveAt: Date.now(),
      });
    }
  }

  private async clearChat(msg: InboundMessage): Promise<void> {
    const binding = this.bindings.get(this.channel, this.chatKey);
    const current = binding?.sessionId;
    await this.disposeAgent();
    const latest = this.bindings.get(this.channel, this.chatKey);
    if (latest === undefined || current === undefined || current === "") return;
    if (!this.bindingStillAt(binding)) return;
    const sessions = latest.sessions.filter((s) => s.sessionId !== current);
    this.bindings.put({
      ...latest,
      sessionId: "",
      sessions,
      webMirrorSessionId: undefined,
      lockOwner: undefined,
      lockAcquiredAt: undefined,
      queuedMessages: [],
      ownerKey: msg.senderKey,
      lastActiveAt: Date.now(),
    });
  }

  async switchTo(sessionId: string, ownerKey: string): Promise<boolean> {
    const binding = this.bindings.get(this.channel, this.chatKey);
    if (binding === undefined) return false;
    const ownHistory = binding.sessionId === sessionId || (binding.sessions ?? []).some((s) => s.sessionId === sessionId);
    if (!ownHistory) {
      // A forged/stale menu selection must not hand a member a session outside
      // its own chat scope, nor let a legacy owner resume an unknown id.
      if (this.sessionsAreScoped(ownerKey) || !(await this.workspaceSessionIds(this.workDir)).includes(sessionId)) return false;
    }
    await this.disposeAgent();
    const latest = this.bindings.get(this.channel, this.chatKey);
    if (!this.bindingStillAt(binding)) return false;
    if (latest === undefined) return false;
    const sessions = latest.sessions.map((s) => (s.sessionId === sessionId ? { ...s, lastActiveAt: Date.now() } : s));
    // The mirror follows the active session: clear the stale mapping and let
    // `autoCreateWebMirror` re-create it for the newly selected session.
    this.bindings.put({
      ...latest,
      sessionId,
      sessions,
      webMirrorSessionId: undefined,
      lockOwner: undefined,
      lockAcquiredAt: undefined,
      queuedMessages: [],
      ownerKey,
      lastActiveAt: Date.now(),
    });
    return true;
  }

  listWorkspaces(): { path: string; title: string }[] {
    return listWorkspaces({
      registry: this.ctx.get("workspaceRegistry") as WorkspaceRegistryLike | undefined,
      workDir: this.workDir,
      currentDirLabel: this.t.currentDir,
      workspaces: this.config.workspaces,
    });
  }



  async showStatus(target: OutboundTarget): Promise<void> {
    const agent = this.agent;
    if (agent === undefined) {
      // `this.agent` only exists once THIS runner has driven a turn. A session can still be
      // bound and live — most often when the previous turn was driven from the desktop GUI, or
      // after a host restart — and reporting that as 「无活动会话」 is simply false. Reported
      // against a session that had been written seconds earlier.
      //
      // So say what is actually known: which session is bound, and that this process is not
      // the one holding it. That also explains why nothing arrives here.
      const bound = this.bindings.get(this.channel, this.chatKey)?.sessionId;
      if (bound !== undefined && bound !== "") {
        await this.adapter.sendText(target, this.t.statusBoundElsewhere(bound, this.workDir));
        return;
      }
      await this.adapter.sendText(target, this.t.statusNoSession(this.workDir));
      return;
    }

    // Determine detailed execution state.
    //
    // `agent.status === "running"` alone is not proof that *we* are running a
    // task: after a host restart the resumed session still holds a turn that was
    // cut off mid-flight (no `turn/end` was ever recorded), so the agent reads
    // "running" forever while nothing is driving it — and, because the watchdog
    // lives inside `driveAgent`, no progress notice will ever come either. That
    // combination is what makes a dead task look like a live one. Only report
    // 正在处理任务 when this process actually owns the turn; otherwise say the
    // previous task was interrupted, which is the truth and is actionable.
    let statusLabel: string;
    if (agent.status === "running" && (this.running || this.turn !== undefined)) {
      statusLabel = this.t.statusExecuting;
    } else if (agent.status === "running") {
      statusLabel = this.t.statusOrphaned;
    } else if (this.queue.length > 0) {
      statusLabel = this.t.statusWaiting;
    } else {
      statusLabel = this.t.statusIdle;
    }

    const model = `${agent.options.provider ?? "-"}/${agent.options.model ?? "-"}`;
    const lines = [
      this.t.statusField(statusLabel),
      this.t.modelField(model),
      this.t.workdirField(this.workDir),
    ];

    // Queue status with detail
    if (this.queue.length === 0) {
      lines.push(`${this.t.queuedField(0)} ${this.t.queueEmpty}`);
    } else {
      lines.push(`${this.t.queuedField(this.queue.length)} ${this.t.queueDetail(this.queue.length)}`);
    }

    // Last turn completion info
    const lastTurn = this.getLastTurnInfo(await agent.session.readEvents());
    if (lastTurn !== undefined) {
      lines.push(this.t.lastTurnReason(this.reasonLabel(lastTurn.reason)));
      lines.push(this.t.lastTurnTime(lastTurn.completedAt));
    } else {
      lines.push(this.t.noTurnHistory);
    }

    lines.push(this.t.sessionField(agent.id));

    const tokenMeter = this.ctx.get("tokenMeter") as
      | { measure?: (s: unknown) => { totalTokens: number; surfaceTokens: number } }
      | undefined;
    try {
      const m = tokenMeter?.measure?.(agent.session);
      if (m !== undefined) lines.push(this.t.contextField(m.totalTokens, m.surfaceTokens));
    } catch {
      // Token meter unavailable: skip.
    }
    lines.push(this.t.progressSetting(this.progressTimeoutMs === 0 ? this.t.progressOff : this.t.progressMinutes(Math.round(this.progressTimeoutMs / 60_000))));
    await this.adapter.sendText(target, lines.join("\n"));
  }

  /** Extract the most recent turn's completion info from session events. */
  private getLastTurnInfo(events: readonly SessionEvent[]): { reason: TurnReason; completedAt: string } | undefined {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (event.type === "turn/end") {
        const reason = mapReason(event.data.reason.kind);
        // The event's OWN timestamp, never `new Date()`. Reading the clock here
        // made every /status report "completed at <now>" — so a task that had
        // been running for half an hour, or one that never finished at all,
        // was reported as freshly completed the moment the user asked. That is
        // worse than no timestamp: it is a fabricated one, and it sent a real
        // investigation after the wrong event. `turn/end` always carries
        // `time`; the fallback is only for an event shape that lacks it, and
        // says so rather than inventing a plausible-looking hour.
        const at = typeof event.time === "number" ? new Date(event.time) : undefined;
        const completedAt = at === undefined
          ? "—"
          : at.toLocaleTimeString(this.language === "en" ? "en-US" : "zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        return { reason, completedAt };
      }
    }
    return undefined;
  }

  async showTasks(target: OutboundTarget): Promise<void> {
    const agent = this.agent;
    const todos = agent === undefined ? [] : AgentRunner.readTodos(await agent.session.readEvents());
    if (todos.length === 0) {
      await this.adapter.sendText(target, this.t.noTodos);
      return;
    }
    const lines = todos.map((todo) => {
      const mark = todo.status === "completed" ? "✅" : todo.status === "in_progress" ? "🔄" : "⬜";
      return `${mark} ${todo.content}`;
    });
    await this.adapter.sendText(target, this.t.currentTodos(todos.length, lines.join("\n")));
  }

  async showSettings(target: OutboundTarget): Promise<void> {
    const binding = this.bindings.get(this.channel, this.chatKey);
    const agent = this.agent;
    const model = agent ? `${agent.options.provider ?? "-"}/${agent.options.model ?? "-"}` : "-";
    const sel = this.defaultSelection();
    const lines = [
      this.t.settingsHeader,
      this.t.modelSetting(model),
      this.t.reasoningSetting(sel.reasoningEffort ?? this.t.effortDefault),
      this.t.agentPresetSetting(this.config.agentPreset ?? this.t.defaultLabel),
      this.t.workdirSetting(this.workDir),
      this.t.workspacesSetting + (this.config.workspaces.length === 0 ? this.t.notConfigured : ""),
    ];
    for (const w of this.config.workspaces) lines.push(`  - ${w}`);
    lines.push(this.t.chatCountField(binding?.sessions.length ?? 0));
    lines.push(this.t.progressSetting(this.progressTimeoutMs === 0 ? this.t.progressOff : this.t.progressMinutes(Math.round(this.progressTimeoutMs / 60_000))));
    lines.push(this.t.allowUsersField(this.config.allowUsers.length, this.config.allowUsers.length === 0));
    lines.push(this.t.allowChatsField(this.config.allowChats.length, this.config.allowChats.length === 0));
    // Show the directory the stores actually resolve to (config → env → default),
    // not the raw config value, so the status card can't disagree with disk.
    lines.push(this.t.stateDirField(resolveStateDir(this.config)));
    await this.adapter.sendText(target, lines.join("\n"));
  }



  async setModel(provider: string, model: string, msg: InboundMessage): Promise<void> {
    const svc = this.ctx.get("agentDefaultModel") as
      | { saveSelection?: (s: ModelSelection) => Promise<void> }
      | undefined;
    const cur = this.defaultSelection();
    await svc?.saveSelection?.({
      provider,
      model,
      ...(cur.reasoningEffort === undefined ? {} : { reasoningEffort: cur.reasoningEffort }),
    });
    await this.newChat(msg);
  }


  async setReasoning(effort: string | undefined, msg: InboundMessage): Promise<void> {
    const svc = this.ctx.get("agentDefaultModel") as
      | { saveSelection?: (s: ModelSelection) => Promise<void> }
      | undefined;
    const cur = this.defaultSelection();
    await svc?.saveSelection?.({
      provider: cur.provider,
      model: cur.model,
      ...(effort === undefined ? {} : { reasoningEffort: ReasoningEffortId(effort) }),
    });
    await this.newChat(msg);
  }

  /** Switch the user-facing language for this chat, persisted in its binding. */
  async setLanguage(lang: Language, target: OutboundTarget, msg: InboundMessage): Promise<void> {
    const changed = lang !== this.language;
    if (changed) {
      this.language = lang;
      this.t = messages(lang);
    }
    // Persist into the chat's binding (create one if the chat has no session yet).
    // Persisting again for the already-active language is harmless and keeps the
    // button press answer visible either way.
    const binding = this.bindings.get(this.channel, this.chatKey);
    if (binding !== undefined) {
      this.bindings.put({ ...binding, language: lang, lastActiveAt: Date.now() });
    } else {
      this.bindings.put({
        channel: this.channel,
        chatKey: this.chatKey,
        chatType: this.chatType,
        sessionId: "",
        ownerKey: msg.senderKey,
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
        language: lang,
        sessions: [],
      });
    }
    const label = lang === "zh" ? this.t.languageZh : this.t.languageEn;
    await this.adapter.sendText(target, changed ? this.t.languageSet(label) : this.t.languageAlready(label));
  }

  /**
   * Switch the notification level for this chat (persisted in its binding and
   * effective immediately for the next streaming reply).
   */
  async setNotifyLevel(level: NotifyLevel, target: OutboundTarget, msg: InboundMessage): Promise<void> {
    this.notifyLevel = level;
    const binding = this.bindings.get(this.channel, this.chatKey);
    if (binding !== undefined) {
      this.bindings.put({ ...binding, notifyLevel: level, lastActiveAt: Date.now() });
    } else {
      this.bindings.put({
        channel: this.channel,
        chatKey: this.chatKey,
        chatType: this.chatType,
        sessionId: "",
        ownerKey: msg.senderKey,
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
        notifyLevel: level,
        sessions: [],
      });
    }
    const label = level === "full" ? this.t.notifyFull : level === "important" ? this.t.notifyImportant : this.t.notifyResult;
    const desc = level === "full" ? this.t.notifyFullDesc : level === "important" ? this.t.notifyImportantDesc : this.t.notifyResultDesc;
    await this.adapter.sendText(target, this.t.notifySet(label, desc));
  }

  /**
   * `/autocompact [on|off|<1-99>]` — turn automatic context compaction on or
   * off for this chat, and set the threshold. A bare invocation reports the
   * current state instead of guessing, since the switch is a safety behaviour
   * and a typo silently disabling it would be the wrong default.
   */
  private async handleAutocompact(arg: string | undefined, target: OutboundTarget): Promise<void> {
    const raw = (arg ?? "").trim().toLowerCase();
    if (raw === "") {
      await this.adapter.sendText(
        target,
        this.t.autocompactStatus(this.autoCompact, `${this.autoCompactThresholdPct}`),
      );
      return;
    }
    if (raw === "on" || raw === "off") {
      await this.setAutoCompact(raw === "on", target);
      return;
    }
    const pct = Number(raw.replace(/%$/, ""));
    if (!Number.isFinite(pct) || pct < 1 || pct > 99) {
      await this.adapter.sendText(target, this.t.autocompactUsage);
      return;
    }
    await this.setAutoCompact(this.autoCompact, target, Math.round(pct));
  }

  /**
   * Persist the per-chat auto-compaction switch and/or threshold. Passing no
   * `pct` leaves the threshold alone, so `/autocompact on` does not silently
   * reset a threshold the user set earlier.
   */
  async setAutoCompact(on: boolean, target: OutboundTarget, pct?: number): Promise<void> {
    this.autoCompact = on;
    if (pct !== undefined) this.autoCompactThresholdPct = pct;
    const binding = this.bindings.get(this.channel, this.chatKey);
    const patch = {
      autoCompact: on,
      autoCompactThresholdPct: this.autoCompactThresholdPct,
      lastActiveAt: Date.now(),
    };
    if (binding !== undefined) {
      this.bindings.put({ ...binding, ...patch });
    } else {
      // Same shape `setNotifyLevel` uses: a chat that has never been bound
      // still records the preference, so it survives until a session exists.
      this.bindings.put({
        channel: this.channel,
        chatKey: this.chatKey,
        chatType: this.chatType,
        sessionId: "",
        ownerKey: "",
        createdAt: Date.now(),
        ...patch,
        sessions: [],
      });
    }
    if (pct !== undefined) {
      await this.adapter.sendText(target, this.t.autocompactThresholdSet(`${this.autoCompactThresholdPct}`));
    } else {
      await this.adapter.sendText(
        target,
        on ? this.t.autocompactOn(`${this.autoCompactThresholdPct}`) : this.t.autocompactOff,
      );
    }
  }

  /** Show the three-level notification picker (used by the `/notify` command). */
  private async openNotifyPicker(target: OutboundTarget, msg: InboundMessage): Promise<void> {
    const options: ChoiceOption[] = [
      { id: "notify:full", label: this.t.notifyFull },
      { id: "notify:important", label: this.t.notifyImportant },
      { id: "notify:result", label: this.t.notifyResult },
    ];
    const { choice } = await this.adapter.promptChoice(target, { title: this.t.menuNotify, options });
    if (choice === undefined) return;
    const level = choice.startsWith("notify:") ? (choice.slice("notify:".length) as NotifyLevel) : undefined;
    if (level !== "full" && level !== "important" && level !== "result") return;
    await this.setNotifyLevel(level, target, msg);
  }

  /**
   * Switch the proactive progress-notice interval for this chat (persisted in
   * its binding and effective for the next turn; 0 disables the watchdog).
   */
  async setProgressTimeout(ms: number, target: OutboundTarget, msg: InboundMessage): Promise<void> {
    this.progressTimeoutMs = ms;
    const binding = this.bindings.get(this.channel, this.chatKey);
    if (binding !== undefined) {
      this.bindings.put({ ...binding, progressTimeoutMs: ms, lastActiveAt: Date.now() });
    } else {
      this.bindings.put({
        channel: this.channel,
        chatKey: this.chatKey,
        chatType: this.chatType,
        sessionId: "",
        ownerKey: msg.senderKey,
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
        progressTimeoutMs: ms,
        sessions: [],
      });
    }
    const label = ms === 0 ? this.t.progressOff : this.t.progressMinutes(Math.round(ms / 60_000));
    await this.adapter.sendText(target, this.t.progressSet(label));
  }

  /** Show the progress-interval picker (used by the `/progress` command). */
  private async openProgressPicker(target: OutboundTarget, msg: InboundMessage): Promise<void> {
    const options: ChoiceOption[] = PROGRESS_PRESET_MS.map((ms) => ({
      id: `progress:${ms}`,
      label: ms === 0 ? this.t.progressOff : this.t.progressMinutes(ms / 60_000),
    }));
    const { choice } = await this.adapter.promptChoice(target, { title: this.t.progressMenuTitle, options });
    if (choice === undefined || !choice.startsWith("progress:")) return;
    const ms = Number(choice.slice("progress:".length));
    if (!Number.isInteger(ms) || ms < 0) return;
    await this.setProgressTimeout(ms, target, msg);
  }

  async showPlugins(target: OutboundTarget): Promise<void> {
    const loader = this.ctx.get("loader") as
      | { entries?: () => Iterable<{ id: string; options: { name?: string }; disabled: boolean }> }
      | undefined;
    const all = [...(loader?.entries?.() ?? [])];
    if (all.length === 0) {
      await this.adapter.sendText(target, this.t.noPlugins);
      return;
    }
    const shown = all.slice(0, 50);
    const lines = shown.map((e) => {
      const status = e.disabled ? this.t.pluginDisabled : this.t.pluginEnabled;
      return `${status}  ${e.id}${e.options.name ? `  (${e.options.name})` : ""}`;
    });
    if (all.length > shown.length) lines.push(this.t.pluginsTruncated(all.length, shown.length));
    await this.adapter.sendText(target, this.t.pluginsCount(all.length) + lines.join("\n"));
  }

  private async createWorkspace(path: string, target: OutboundTarget): Promise<void> {
    if (!isAbsolute(path)) {
      await this.adapter.sendText(target, this.t.workspaceUsage);
      return;
    }
    try {
      if (!existsSync(path) || !statSync(path).isDirectory()) {
        await this.adapter.sendText(target, this.t.dirNotExistsHint(path));
        return;
      }
    } catch {
      await this.adapter.sendText(target, this.t.dirUnreadable(path));
      return;
    }
    const registry = this.ctx.get("workspaceRegistry") as
      | (WorkspaceRegistryLike & { create?: (path: string, title?: string) => Promise<WorkspaceLike> })
      | undefined;
    if (registry?.create === undefined) {
      await this.adapter.sendText(target, this.t.workspaceServiceUnavailable);
      return;
    }
    try {
      const ws = await registry.create(path);
      await this.adapter.sendText(target, this.t.workspaceCreated(ws.title ?? path, workspaceDirectory(registry, ws)));
    } catch (error) {
      await this.adapter.sendText(target, this.t.createFailed(error instanceof Error ? error.message : String(error)));
    }
  }

  /**
   * Compact the session automatically when context usage has reached
   * `autoCompactThresholdPct`, if the user turned `autoCompact` on.
   *
   * Deliberately silent on the happy path. Compaction is maintenance the user
   * asked to happen on its own, and a chat message every time it fires would be
   * exactly the kind of chatter the `important` level exists to suppress —
   * the chosen notification level governs this notice too. The turn-end stats
   * card reports the resulting usage either way, so the effect is visible
   * without an extra bubble; a *failure* is still reported, because silently
   * not compacting would leave the user believing they are protected.
   *
   * @param agent - the agent whose session may be compacted (must be idle).
   * @param msg - the inbound message, used to resolve the reply target.
   */
  private async maybeAutoCompact(agent: Agent, msg: InboundMessage): Promise<void> {
    if (!this.autoCompact) return;
    // Never infer an agent's context pressure from another session's usage.
    if (this.lastContextAgentId !== agent.id) {
      this.lastContextSize = undefined;
      this.lastContextWindow = undefined;
      this.lastContextAgentId = agent.id;
      return;
    }
    const size = this.lastContextSize;
    const window = this.lastContextWindow;
    // No measurement, no decision: a threshold test against an unknown window
    // would either fire on every turn or never, and both are worse than
    // waiting for a turn that does report one.
    if (size === undefined || window === undefined || window <= 0) return;
    const pct = (size / window) * 100;
    if (pct < this.autoCompactThresholdPct) return;
    if (agent.status !== "idle") return;
    try {
      const result = await this.runCompaction(agent);
      if (result === "compacted") {
        this.log(
          `connect: auto-compacted at ${Math.round(pct)}% (threshold ${this.autoCompactThresholdPct}%)`,
        );
        // The measured usage is now stale — it describes the pre-compaction
        // session, and leaving it would make the next turn's report claim the
        // window is still full.
        this.lastContextSize = undefined;
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.log(`connect: auto-compaction failed: ${detail}`);
      await this.adapter
        .sendText(this.target(msg), this.t.compactFailed(truncate(detail)))
        .catch(() => undefined);
    }
  }

  /**
   * Run DSH's compaction service against an idle agent.
   * @returns `compacted`, `nothing` (nothing to compact), or `unavailable`.
   */
  private activeCompaction?: AbortController;

  private async runCompaction(agent: Agent, signal?: AbortSignal): Promise<"compacted" | "nothing" | "unavailable"> {
    const presets = this.ctx.get("agentPresets") as
      | {
          serviceFor?: (
            agent: { ctx: unknown },
            name: string,
          ) => { compactNow?: (a: unknown, signal: AbortSignal) => Promise<unknown> } | undefined;
        }
      | undefined;
    const compaction = presets?.serviceFor?.(agent, "compaction");
    if (compaction?.compactNow === undefined) return "unavailable";
    const result = await compaction.compactNow(agent, signal ?? new AbortController().signal);
    if (signal?.aborted) return "nothing";
    return result === null ? "nothing" : "compacted";
  }

  /**
   * When the current stretch of work began, kept on the runner rather than only on
   * the turn object.
   *
   * The turn is discarded when `driveAgent` returns, but the agent can still be
   * busy — and the progress reminder needs an elapsed time it can trust even then.
   * Without this the fallback could only guess, and a reminder that reports the
   * wrong duration is worse than one that admits it has none.
   */
  /**
   * The subtask list message for the current decomposition, so later writes edit it
   * instead of posting again. Cleared when the edit fails, which means the card is gone.
   */
  private subtasksMessageId?: string;
  /** Identity of the rendered subtask list, so an unchanged plan costs no API call. */
  private lastSubtasksKey?: string;
  /** The most recent todo list the agent reported, for the end-of-turn refresh. */
  private lastTodos?: readonly TodoItem[];
  /** True while the initial post is in flight, so concurrent writes cannot post again. */
  private subtasksPosting = false;
  /**
   * The message currently carrying the progress reminder, so the next one rewrites it
   * instead of appending. Cleared when an edit fails, which means the message is gone.
   */
  private progressNoticeId?: string;
  /** The newest state seen while that post was in flight, replayed when it lands. */
  private subtasksPending?: { key: string; todos: TodoItem[] };
  private workStartedAt?: number;
  /** Latest milestone, mirrored off the turn so a reminder can report it after turn state is gone. */
  private lastMilestone?: string;
  /** Latest observed context usage, kept across turns so auto-compaction has a measurement. */
  private lastContextSize?: number;
  /** Latest observed context window, kept across turns so auto-compaction has a measurement. */
  private lastContextWindow?: number;
  private lastContextAgentId?: string;

  async compact(target: OutboundTarget, msg?: InboundMessage): Promise<void> {
    if (msg !== undefined && this.config.teamMode && this.effectiveTeamRole(msg.senderKey) !== "owner") {
      const quota = this.team?.checkQuota(this.channel, msg.senderKey);
      if (quota?.exceeded && quota.limit !== undefined) {
        await this.adapter.sendText(target, this.t.teamQuotaExceeded(this.teamTokenText(quota.used), this.teamTokenText(quota.limit))).catch(() => undefined);
        return;
      }
    }
    const agent = this.agent;
    if (agent === undefined) {
      await this.adapter.sendText(target, this.t.noActiveSessionCompact);
      return;
    }
    if (agent.status !== "idle" || this.activeCompaction !== undefined) {
      await this.adapter.sendText(target, this.t.sessionRunning);
      return;
    }
    const controller = new AbortController();
    this.activeCompaction = controller;
    const usageBefore = msg !== undefined && this.config.teamMode ? agent.session.seq : undefined;
    let sentFinal = false;
    try {
      // Compaction can take a while — tell the user it started, then report the outcome.
      await this.adapter.sendText(target, this.t.compactStarted);
      if (this.disposed || controller.signal.aborted || this.agent !== agent) return;
      // Shares the service lookup with auto-compaction, so the manual and
      // automatic paths can never disagree about whether compaction exists.
      const outcome = await this.runCompaction(agent, controller.signal);
      if (this.disposed || controller.signal.aborted || this.agent !== agent) return;
      if (outcome === "unavailable") {
        sentFinal = true;
        await this.adapter.sendText(target, this.t.compactionUnavailable);
      } else if (outcome === "nothing") {
        sentFinal = true;
        await this.adapter.sendText(target, this.t.nothingToCompact);
      } else {
        // The measurement describes the pre-compaction session; drop it so the
        // next stats card does not report a window that was just freed.
        if (this.lastContextAgentId === agent.id) this.lastContextSize = undefined;
        sentFinal = true;
        await this.adapter.sendText(target, this.t.compactDone);
      }
    } catch (error) {
      if (this.disposed || controller.signal.aborted || this.agent !== agent) return;
      const msg = error instanceof Error ? error.message : String(error);
      if (!sentFinal) await this.adapter.sendText(target, this.t.compactFailed(truncate(msg)));
    } finally {
      if (this.activeCompaction === controller) this.activeCompaction = undefined;
      if (usageBefore !== undefined && msg !== undefined) {
        try {
          // Compaction is model-assisted maintenance, not an ordinary user turn:
          // count its tokens against the daily budget without adding a turn.
          const spent = summarizeTurn(await agent.session.readEvents(), usageBefore);
          this.team?.recordUsage(this.channel, msg.senderKey, {
            inputTokens: spent.inputTokens,
            outputTokens: spent.outputTokens,
            cacheReadTokens: spent.cacheReadTokens,
            countTurn: false,
          });
        } catch (error) {
          this.log(`connect: could not record compaction usage: ${String(error)}`);
        }
      }
    }
  }

  async showHistory(target: OutboundTarget, limit: number, senderKey?: string): Promise<void> {
    const agent = this.agent;
    if (agent === undefined) {
      // No live agent: there may still be historical sessions for the current
      // work directory. List them instead of a bare "no active session".
      const sessions = await this.collectWorkdirSessions(senderKey);
      if (sessions.length === 0) {
        await this.adapter.sendText(target, this.t.noSessionsInWorkdir(this.workDir));
        return;
      }
      const lines = sessions.slice(0, limit).map((s, i) => `${i + 1}. ${s.title || s.sessionId}`);
      await this.adapter.sendText(target, this.t.historySessions(sessions.length, lines.join("\n")));
      return;
    }
    const events = await agent.session.readEvents();
    const rows: string[] = [];
    for (let i = events.length - 1; i >= 0 && rows.length < limit; i--) {
      const e = events[i];
      if (e.type === "user/message") {
        const text = textOf(e.data);
        if (text !== "") rows.push(`👤 ${truncate(text, 100)}`);
      } else if (e.type === "assistant/message") {
        const text = textOf(e.data.message);
        if (text !== "") rows.push(`🤖 ${truncate(text, 100)}`);
      }
    }
    if (rows.length === 0) {
      await this.adapter.sendText(target, this.t.noMessagesYet);
      return;
    }
    await this.adapter.sendText(target, this.t.recentMessages(rows.length, rows.reverse().join("\n\n")));
  }

  async showGoals(target: OutboundTarget): Promise<void> {
    const agent = this.agent;
    if (agent === undefined) {
      await this.adapter.sendText(target, this.t.noActiveSession);
      return;
    }
    const goals = this.ctx.get("goals") as
      | {
          get?: (a: unknown) => {
            objective: string;
            phase: string;
            maxGoalRounds: number;
            roundsStarted: number;
            activation: string;
            blockedReason?: { code: string; message: string };
          } | undefined;
        }
      | undefined;
    const view = goals?.get?.(agent);
    if (view === undefined) {
      await this.adapter.sendText(target, this.t.noActiveGoals);
      return;
    }
    const lines = [
      this.t.goalObjective(view.objective),
      this.t.goalStatus(this.goalPhaseLabel(view.phase)),
      this.t.goalRounds(view.roundsStarted, view.maxGoalRounds),
      this.t.goalAutoRun(view.activation === "armed"),
    ];
    if (view.blockedReason !== undefined) lines.push(this.t.goalBlockedReason(view.blockedReason.message));
    await this.adapter.sendText(target, lines.join("\n"));
  }

  private goalPhaseLabel(phase: string): string {
    return goalPhaseLabel(phase, this.t);
  }

  async showSchedule(target: OutboundTarget): Promise<void> {
    // Agent-level reminders (session `schedule` tool) + persistent chat-level
    // reminders (`/remind`), merged into one list.
    const agent = this.agent;
    const agentReminders = agent === undefined ? [] : foldReminders(await agent.session.readEvents());
    const persisted = this.reminders?.listFor(this.channel, this.chatKey) ?? [];
    const now = Date.now();
    const locale = this.language === "en" ? "en-US" : "zh-CN";
    const agentLines = agentReminders.map((r) => {
      const due = Date.parse(r.scheduledAt) <= now;
      const state = due ? this.t.reminderDue : this.t.reminderClock;
      const kind = r.kind === "every" ? this.t.reminderEvery(Math.round((r.everySeconds ?? 0) / 60)) : this.t.reminderOnce;
      const when = new Date(Date.parse(r.scheduledAt)).toLocaleString(locale);
      return this.t.reminderLine(state, r.id, r.prompt, kind, when);
    });
    const persistedLines = persisted.map((r) => {
      const due = r.dueAt <= now;
      const state = due ? this.t.reminderDue : this.t.reminderClock;
      const when = new Date(r.dueAt).toLocaleString(locale);
      return this.t.reminderLine(state, r.id, r.text, this.t.reminderOnce, when);
    });
    const total = agentLines.length + persistedLines.length;
    if (total === 0) {
      await this.adapter.sendText(target, this.t.noReminders);
      return;
    }
    const parts: string[] = [];
    if (agentLines.length > 0) parts.push(...agentLines);
    if (persistedLines.length > 0) {
      parts.push(this.t.reminderPersistedHeader);
      parts.push(...persistedLines);
    }
    await this.adapter.sendText(target, this.t.remindersCount(total, parts.join("\n")));
  }

  private async showAllWorkspaces(target: OutboundTarget): Promise<void> {
    const registry = this.ctx.get("workspaceRegistry") as WorkspaceRegistryLike | undefined;
    const all = workspaceRows(registry);
    if (all.length === 0) {
      await this.adapter.sendText(target, this.t.noWorkspaces);
      return;
    }
    const lines = all.map((w, i) => {
      const sess = w.sessionIds !== undefined ? this.t.workspaceSessions(w.sessionIds.length) : "";
      return `${i + 1}. ${w.title}${w.title !== w.path ? `  (${w.path})` : ""}${sess}`;
    });
    await this.adapter.sendText(target, this.t.workspacesCount(all.length, lines.join("\n")));
  }

  /**
   * Create or show Web mirror session for this chat.
   * The mirror shares the same DSH session but enforces mutual exclusion:
   * when Feishu is executing a task, Web is read-only, and vice versa.
   */
  private async handleMirror(target: OutboundTarget, msg: InboundMessage): Promise<void> {
    const binding = this.bindings.get(this.channel, this.chatKey);
    
    // Check timeout before showing status
    this.checkAndReleaseTimeoutLock();
    
    // Reload binding after potential timeout release
    const updatedBinding = this.bindings.get(this.channel, this.chatKey);
    
    // Check if mirror already exists
    if (updatedBinding?.webMirrorSessionId !== undefined) {
      const queuedCount = updatedBinding.queuedMessages?.length ?? 0;
      const timeoutMin = updatedBinding.lockTimeoutMs ? Math.round(updatedBinding.lockTimeoutMs / 60000) : undefined;
      await this.adapter.sendText(
        target, 
        this.t.mirrorStatus(updatedBinding.webMirrorSessionId, updatedBinding.lockOwner, timeoutMin, queuedCount)
      );
      return;
    }

    // Create new mirror session (reuse current session)
    const agent = this.agent;
    if (agent === undefined) {
      await this.adapter.sendText(target, this.t.mirrorNotConfigured);
      return;
    }

    // The mirror uses the same session ID - it's a shared view
    const mirrorSessionId = agent.id;
    
    // Use custom timeout if provided, otherwise default to 5 minutes
    const command = parseCommand(msg.text);
    const customTimeoutMin = command.kind === "mirror" ? command.timeoutMin : undefined;
    const defaultTimeoutMs = (customTimeoutMin ?? 5) * 60 * 1000;
    
    // Update binding with mirror info and set initial lock to feishu
    const newBinding: ChatBinding = updatedBinding !== undefined
      ? { 
          ...updatedBinding, 
          webMirrorSessionId: mirrorSessionId, 
          lockOwner: "feishu",
          lockAcquiredAt: Date.now(),
          lockTimeoutMs: defaultTimeoutMs,
        }
      : {
          channel: this.channel,
          chatKey: this.chatKey,
          chatType: this.chatType,
          sessionId: mirrorSessionId,
          ownerKey: msg.senderKey,
          createdAt: Date.now(),
          lastActiveAt: Date.now(),
          webMirrorSessionId: mirrorSessionId,
          lockOwner: "feishu",
          lockAcquiredAt: Date.now(),
          lockTimeoutMs: defaultTimeoutMs,
          sessions: [],
        };
    
    this.bindings.put(newBinding);
    
    const timeoutMsg = customTimeoutMin !== undefined ? `（超时时间：${customTimeoutMin} 分钟）` : "";
    await this.adapter.sendText(target, this.t.mirrorCreated(mirrorSessionId) + timeoutMsg);
  }

  /**
   * Manually release session lock.
   */
  private async handleUnlock(target: OutboundTarget): Promise<void> {
    // Check timeout first
    this.checkAndReleaseTimeoutLock();
    
    const binding = this.bindings.get(this.channel, this.chatKey);
    if (binding?.lockOwner === undefined) {
      await this.adapter.sendText(target, this.t.unlockNoLock);
      return;
    }
    
    // Process any queued messages before releasing
    const queuedCount = binding.queuedMessages?.length ?? 0;
    
    await this.releaseLock();
    
    let message = this.t.unlockSuccess;
    if (queuedCount > 0) {
      message += `\n${this.t.queueProcessed(queuedCount)}`;
    }
    
    await this.adapter.sendText(target, message);
  }

  /**
   * Renew the current session lock timeout.
   * Extends the lock by another full timeout period from now.
   */
  private async handleRenewLock(target: OutboundTarget): Promise<void> {
    const binding = this.bindings.get(this.channel, this.chatKey);
    if (binding?.lockOwner === undefined) {
      await this.adapter.sendText(target, this.t.unlockNoLock);
      return;
    }
    
    const currentChannel: "feishu" | "web" = this.channel === "feishu" ? "feishu" : "web";
    if (binding.lockOwner !== currentChannel) {
      await this.adapter.sendText(target, this.t.sessionLockedBy(binding.lockOwner));
      return;
    }
    
    // Renew the lock by resetting the acquisition time
    const timeoutMs = binding.lockTimeoutMs ?? 5 * 60 * 1000;
    this.bindings.put({ 
      ...binding, 
      lockAcquiredAt: Date.now(),
      lastActiveAt: Date.now() 
    });
    
    const timeoutMin = Math.round(timeoutMs / 60000);
    await this.adapter.sendText(target, this.t.lockRenewed(timeoutMin));
  }

  /**
   * Export conversation history as Markdown (a future PDF pipeline can be
   * added here; `/export pdf` currently falls back to Markdown).
   */
  private async handleExport(target: OutboundTarget, format?: "markdown"): Promise<void> {
    const agent = this.agent;
    if (agent === undefined) {
      await this.adapter.sendText(target, this.t.exportNoSession);
      return;
    }

    try {
      const markdown = this.generateMarkdown(agent, await agent.session.readEvents());
      const fileName = `conversation-${agent.id}-${Date.now()}.md`;
      const filePath = join(this.workDir, fileName);
      
      // Write to file
      writeFileSync(filePath, markdown, "utf8");
      
      await this.adapter.sendText(target, this.t.exportMarkdown(filePath));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await this.adapter.sendText(target, this.t.exportFailed(truncate(detail)));
    }
  }

  /**
   * Generate Markdown representation of the conversation history.
   */
  private generateMarkdown(agent: Agent, events: readonly SessionEvent[]): string {
    const lines: string[] = [];
    
    // Header
    lines.push(`# Conversation History`);
    lines.push(``);
    lines.push(`- **Session ID**: ${agent.id}`);
    lines.push(`- **Exported At**: ${new Date().toISOString()}`);
    lines.push(`- **Total Events**: ${events.length}`);
    lines.push(``);
    lines.push(`---`);
    lines.push(``);
    
    // Messages
    for (const event of events) {
      if (event.type === "user/message") {
        const text = textOf(event.data);
        if (text) {
          lines.push(`**👤 User**:`);
          lines.push(``);
          lines.push(text);
          lines.push(``);
        }
      } else if (event.type === "assistant/message") {
        const text = textOf(event.data.message);
        if (text) {
          lines.push(`**🤖 Assistant**:`);
          lines.push(``);
          lines.push(text);
          lines.push(``);
        }
      } else if (event.type === "turn/start") {
        lines.push(`*Turn started at ${new Date().toLocaleTimeString()}*`);
        lines.push(``);
      } else if (event.type === "turn/end") {
        const reason = mapReason(event.data.reason.kind);
        lines.push(`*Turn ended: ${this.reasonLabel(reason)}*`);
        lines.push(``);
        lines.push(`---`);
        lines.push(``);
      }
    }
    
    return lines.join("\n");
  }

  /**
   * Check if the current channel has write access to the session.
   * Returns true if allowed to send messages, false if read-only.
   */
  private canWrite(channel: "feishu" | "web"): boolean {
    const binding = this.bindings.get(this.channel, this.chatKey);
    if (binding === undefined) return true; // No binding, free access
    if (lockCanWrite(binding, channel)) {
      // A timed-out lock counts as free; release it so the next acquire sees a clean state.
      if (lockIsTimedOut(binding)) this.releaseTimeoutLock(binding);
      return true;
    }
    return false;
  }

  /**
   * Acquire session lock for the given channel.
   * Returns true if lock acquired, false if already locked by another channel.
   */
  private acquireLock(channel: "feishu" | "web"): boolean {
    let binding = this.bindings.get(this.channel, this.chatKey);
    if (binding === undefined) return true;

    // A timed-out lock is treated as free: release it (with the user notice)
    // before acquiring so the next state is clean.
    if (lockIsTimedOut(binding)) {
      this.releaseTimeoutLock(binding);
      binding = this.bindings.get(this.channel, this.chatKey) ?? binding;
    }

    const next = lockAcquire(binding, channel);
    if (next === undefined) return false; // Locked by another channel
    this.bindings.put({ ...next, lastActiveAt: Date.now() });
    return true;
  }

  /**
   * Queue a message for later execution when lock is released.
   * Returns the position in queue.
   */
  private queueMessage(msg: InboundMessage): number {
    const binding = this.bindings.get(this.channel, this.chatKey);
    if (binding === undefined) return -1;
    
    const queued: QueuedMessage[] = binding.queuedMessages ?? [];
    queued.push({ 
      text: msg.text, 
      senderKey: msg.senderKey, 
      timestamp: Date.now(),
      replyRef: msg.replyRef,
      images: msg.images,
      files: msg.files,
      // Keep the true source channel so replay routes to the right runner.
      channel: msg.channel,
    });
    
    this.bindings.put({ ...binding, queuedMessages: queued });
    return queued.length;
  }

  /**
   * Process all queued messages after lock release.
   * Re-enqueues them into the runner's message queue for actual execution.
   */
  private async processQueuedMessages(): Promise<void> {
    const binding = this.bindings.get(this.channel, this.chatKey);
    if (binding === undefined || !binding.queuedMessages || binding.queuedMessages.length === 0) {
      return;
    }
    
    const messages = [...binding.queuedMessages];
    const count = messages.length;
    
    // Clear queue immediately to prevent duplicate processing
    this.bindings.put({ ...binding, queuedMessages: [] });
    
    // Notify about queued messages being processed.
    await this.adapter
      .sendText(
        { chatKey: this.chatKey, chatType: this.chatType },
        this.t.queueProcessed(count),
      )
      .catch(() => undefined);

    // Replay each queued message through the service routing so it lands in
    // the runner of its own channel (a web message goes to the web runner,
    // never the releasing feishu runner). Without a router we fall back to
    // the local queue so behavior stays functional in isolation.
    for (const queued of messages) {
      const inboundMsg: InboundMessage = {
        channel: queued.channel ?? "web",
        chatKey: this.chatKey,
        chatType: this.chatType,
        senderKey: queued.senderKey,
        text: queued.text,
        replyRef: queued.replyRef,
        images: queued.images,
        files: queued.files,
      };
      if (this.requeue !== undefined) {
        this.requeue(inboundMsg);
      } else {
        this.queue.push(inboundMsg);
      }
    }
    if (this.requeue === undefined) void this.drain();
  }

  /**
   * Release session lock. Awaits the queued-message drain, then clears the
   * lock from a FRESH read: the drain's queue-clearing put must not be
   * overwritten by a stale binding object (which would resurrect the queue
   * and cause duplicate processing on the next release).
   */
  private async releaseLock(): Promise<void> {
    const binding = this.bindings.get(this.channel, this.chatKey);
    if (binding === undefined || binding.lockOwner === undefined) return;

    await this.processQueuedMessages();

    const fresh = this.bindings.get(this.channel, this.chatKey) ?? binding;
    this.bindings.put(lockRelease(fresh));
  }

  /** Check and release timed-out locks (delegates to the pure lock module). */
  private checkAndReleaseTimeoutLock(): void {
    const binding = this.bindings.get(this.channel, this.chatKey);
    if (binding !== undefined && lockIsTimedOut(binding)) {
      this.releaseTimeoutLock(binding);
    }
  }

  /** Release a timed-out lock and notify. */
  private releaseTimeoutLock(binding: ChatBinding): void {
    const timeoutMin = Math.round((binding.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS) / 60000);
    const lockedBy = binding.lockOwner;

    this.bindings.put(lockRelease(binding));

    // Notify users about timeout release
    const adapter = this.adapters?.get(this.channel);
    if (adapter !== undefined && lockedBy !== undefined) {
      void adapter.sendText(
        { chatKey: this.chatKey, chatType: this.chatType },
        this.t.lockTimeoutReleased(timeoutMin),
      ).catch(() => undefined);
    }
  }
}
