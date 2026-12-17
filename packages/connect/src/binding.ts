/**
 * Durable chatKey → session routing, kept separately from DSH's own session
 * persistence. DSH persists each session transcript; this file persists which
 * sessions belong to which chat and which one is active, so a restarted process
 * can list and resume the right agents.
 * @module dsh-connect/binding
 */
import { resolve } from "node:path";
import { backupFor, readState, replaceFile } from "./state-write.js";
import { readFileSync } from "node:fs";

import { resolveStateDir } from "./state-dir.js";

/** One historical conversation for a chat. */
export interface ChatSessionRecord {
  sessionId: string;
  /** Short human label (usually the first prompt). */
  title: string;
  createdAt: number;
  lastActiveAt: number;
  workDir: string;
}

export interface ChatBinding {
  channel: string;
  chatKey: string;
  chatType: "p2p" | "group";
  /** The active session id for this chat. */
  sessionId: string;
  ownerKey: string;
  createdAt: number;
  lastActiveAt: number;
  /** Per-chat UI language override (`zh` / `en`); falls back to the plugin config. */
  language?: "zh" | "en";
  /** Per-chat notification level for streaming replies; falls back to the plugin config. */
  notifyLevel?: "full" | "important" | "result";
  /** Per-chat proactive progress-notice interval ms (0 disables); falls back to the plugin config. */
  progressTimeoutMs?: number;
  /** Per-chat auto-compaction switch; falls back to the plugin config. */
  autoCompact?: boolean;
  /** Per-chat auto-compaction threshold percentage; falls back to the plugin config. */
  autoCompactThresholdPct?: number;
  /** Timestamp when the first-time welcome card was sent (undefined = not yet welcomed). */
  welcomedAt?: number;
  /** Web mirror session id (shared with DSH Web for viewing). */
  webMirrorSessionId?: string;
  /** Session lock status: which channel currently owns write access. */
  lockOwner?: "feishu" | "web";
  /** Timestamp when the lock was acquired (for timeout detection). */
  lockAcquiredAt?: number;
  /** Lock timeout in milliseconds (default 5 minutes). */
  lockTimeoutMs?: number;
  /** Queued messages waiting for lock release (Web → Feishu bridge). */
  queuedMessages?: Array<{ 
    text: string; 
    senderKey: string; 
    timestamp: number;
    replyRef?: string;
    images?: readonly string[];
    files?: readonly string[];
    /** Source channel of the message; preserved so replay routes to the right runner. */
    channel?: string;
  }>;
  /** Every conversation ever opened in this chat, oldest last. */
  sessions: ChatSessionRecord[];
}

function keyOf(channel: string, chatKey: string): string {
  return `${channel}\u0000${chatKey}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeSessions(value: unknown): ChatSessionRecord[] {
  if (!Array.isArray(value)) return [];
  const out: ChatSessionRecord[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.sessionId !== "string") continue;
    out.push({
      sessionId: item.sessionId,
      title: typeof item.title === "string" ? item.title : item.sessionId,
      createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
      lastActiveAt: typeof item.lastActiveAt === "number" ? item.lastActiveAt : Date.now(),
      workDir: typeof item.workDir === "string" ? item.workDir : "",
    });
  }
  return out;
}

/** Callback type for binding change events. */
export type BindingChangeCallback = (binding: ChatBinding, changeType: "add" | "update" | "delete") => void;

export class BindingStore {
  private readonly map = new Map<string, ChatBinding>();
  private readonly file: string;
  private initialState: readonly Record<string, unknown>[] = [];
  private readonly changeListeners = new Set<BindingChangeCallback>();
  private readonly logger?: { warn?: (...args: unknown[]) => void };
  /** Whether the last write attempt failed — see {@link save}. */
  private writeFailed = false;
  /** Unreadable state is never reset by writing an empty array. */
  private writeReady = true;

  constructor(stateDir?: string, logger?: { warn?: (...args: unknown[]) => void }) {
    this.file = resolve(resolveStateDir({ stateDir }), "bindings.json");
    this.logger = logger;
    this.load();
  }

  /**
   * Register a listener for binding changes.
   * @param callback - Function called when any binding is added, updated, or deleted
   * @returns Unsubscribe function
   */
  onChange(callback: BindingChangeCallback): () => void {
    this.changeListeners.add(callback);
    return () => {
      this.changeListeners.delete(callback);
    };
  }

  /**
   * Emit a change event to all registered listeners.
   */
  private emitChange(binding: ChatBinding, changeType: "add" | "update" | "delete"): void {
    for (const listener of this.changeListeners) {
      try {
        listener(binding, changeType);
      } catch {
        // Listener errors should not break the store
      }
    }
  }

  /**
   * Iterate over all bindings in the store.
   * @returns Iterator of all ChatBinding entries
   */
  entries(): IterableIterator<ChatBinding> {
    return this.map.values();
  }

  /**
   * Get all bindings as an array.
   */
  list(): ChatBinding[] {
    return [...this.map.values()];
  }

  /**
   * Find bindings by webMirrorSessionId.
   * @param sessionId - The session ID to search for
   * @returns Array of bindings that have this sessionId as their webMirrorSessionId
   */
  findByWebMirror(sessionId: string): ChatBinding[] {
    const results: ChatBinding[] = [];
    for (const binding of this.map.values()) {
      if (binding.webMirrorSessionId === sessionId) {
        results.push(binding);
      }
    }
    return results;
  }

  get(channel: string, chatKey: string): ChatBinding | undefined {
    return this.map.get(keyOf(channel, chatKey));
  }

  put(binding: ChatBinding): void {
    const key = keyOf(binding.channel, binding.chatKey);
    const existed = this.map.has(key);
    this.map.set(key, binding);
    this.save();
    this.emitChange(binding, existed ? "update" : "add");
  }

  delete(channel: string, chatKey: string): void {
    const key = keyOf(channel, chatKey);
    const binding = this.map.get(key);
    if (binding !== undefined) {
      this.map.delete(key);
      this.save();
      this.emitChange(binding, "delete");
    }
  }

  private load(): void {
    const loaded = readState(this.file, input => Array.isArray(input) && input.every(isRecord) ? input : undefined);
    if (loaded.error !== undefined) {
      const code = (loaded.error as NodeJS.ErrnoException).code;
      // ENOTDIR means a parent component is a file, so no state file exists to
      // preserve here (Windows reports ENOENT for the same layout). Leave writes
      // enabled so put() reports the unwritable destination and can recover once
      // the path is repaired. Treating this as corruption on POSIX made the same
      // filesystem state behave differently across platforms.
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        this.writeReady = false;
        this.logger?.warn?.(`connect: unreadable bindings at ${this.file}; keeping state immutable until recovered: ${String(loaded.error)}`);
      }
      return;
    }
    if (loaded.recovered) {
      this.initialState = structuredClone(loaded.value ?? []);
      this.writeReady = false;
      this.logger?.warn?.(`connect: bindings primary unreadable, recovered earlier generation; use saveRecoveryCopy to keep it`);
    }
    for (const b of loaded.value ?? []) {
        if (typeof b.channel !== "string" || typeof b.chatKey !== "string" || typeof b.sessionId !== "string") continue;
        this.map.set(keyOf(b.channel, b.chatKey), {
          channel: b.channel,
          chatKey: b.chatKey,
          chatType: b.chatType === "group" ? "group" : "p2p",
          sessionId: b.sessionId,
          ownerKey: typeof b.ownerKey === "string" ? b.ownerKey : "",
          createdAt: typeof b.createdAt === "number" ? b.createdAt : Date.now(),
          lastActiveAt: typeof b.lastActiveAt === "number" ? b.lastActiveAt : Date.now(),
          ...(b.language === "zh" || b.language === "en" ? { language: b.language } : {}),
          ...(b.notifyLevel === "full" || b.notifyLevel === "important" || b.notifyLevel === "result" ? { notifyLevel: b.notifyLevel } : {}),
          ...(typeof b.progressTimeoutMs === "number" && b.progressTimeoutMs >= 0 ? { progressTimeoutMs: b.progressTimeoutMs } : {}),
          ...(typeof b.autoCompact === "boolean" ? { autoCompact: b.autoCompact } : {}),
          ...(typeof b.autoCompactThresholdPct === "number" && b.autoCompactThresholdPct > 0 && b.autoCompactThresholdPct < 100
            ? { autoCompactThresholdPct: Math.round(b.autoCompactThresholdPct) }
            : {}),
          ...(typeof b.welcomedAt === "number" ? { welcomedAt: b.welcomedAt } : {}),
          ...(typeof b.webMirrorSessionId === "string" ? { webMirrorSessionId: b.webMirrorSessionId } : {}),
          ...(b.lockOwner === "feishu" || b.lockOwner === "web" ? { lockOwner: b.lockOwner } : {}),
          ...(typeof b.lockAcquiredAt === "number" ? { lockAcquiredAt: b.lockAcquiredAt } : {}),
          ...(typeof b.lockTimeoutMs === "number" ? { lockTimeoutMs: b.lockTimeoutMs } : {}),
          ...(Array.isArray(b.queuedMessages) ? { queuedMessages: b.queuedMessages.filter((m): m is { text: string; senderKey: string; timestamp: number; channel?: string } => 
            typeof m === "object" && m !== null && typeof (m as any).text === "string" && typeof (m as any).senderKey === "string"
          ).map((m) => (typeof (m as any).channel === "string" ? { ...m, channel: (m as any).channel } : m)) } : {}),
          sessions: normalizeSessions(b.sessions),
        });
    }
  }

  /**
   * Persist the map. Never throws — every live binding already works in memory,
   * and `put` is called on the hot path of each message, so a failure must not
   * take the message down with it.
   *
   * What it must not do is be *silent* about it. This file is the only record of
   * which session a chat is talking to, so a failed write means the next boot
   * cannot resume any of these conversations: the user sends a message into a
   * chat that looks fine and gets a brand-new session with no history. Nothing
   * observable goes wrong until then, which is why the one report available — a
   * log line naming the unwritable path — has to happen here.
   *
   * Reported on the *transition* rather than per call: the state dir is either
   * writable or it is not, so a per-call warning would emit one line per message
   * and bury itself.
   */
  private save(): void {
    if (!this.writeReady) return;
    if (replaceFile(this.file, JSON.stringify([...this.map.values()], null, 2))) {
      if (this.writeFailed) {
        this.writeFailed = false;
        this.logger?.warn?.(`connect: binding store writes to ${this.file} are working again`);
      }
    } else if (!this.writeFailed) {
      this.writeFailed = true;
      this.logger?.warn?.(`connect: cannot persist bindings to ${this.file}; in-memory bindings were kept`);
    }
  }

  /** Save only a newly submitted field, against the store's latest record. */
  update(channel: string, chatKey: string, mutate: (current: ChatBinding | undefined) => ChatBinding | undefined): ChatBinding | undefined {
    if (!this.writeReady) throw new Error(`Binding store requires recovery before writing: ${this.file}`);
    const key = `${channel}\u0000${chatKey}`;
    const before = this.map.get(key);
    const next = mutate(before);
    if (next === before) return next;
    if (next === undefined) this.map.delete(key); else this.map.set(key, next);
    this.save();
    return next;
  }

  /** Recover from an unreadable file without writing to it blindly. */
  saveRecoveryCopy(now = Date.now()): boolean {
    if (this.writeReady) return replaceFile(`${this.file}.pending-recovery-${now}`, JSON.stringify([...this.map.values()], null, 2));
    // Snapshot the source generation, not changes kept only in memory. A
    // successful write would overwrite that source generation with the live map.
    let bytes: string | undefined;
    try { bytes = readFileSync(backupFor(this.file), "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    const content = bytes === undefined ? JSON.stringify(this.initialState.length === 0 ? [...this.map.values()] : this.initialState, null, 2) : bytes;
    return replaceFile(`${this.file}.pending-recovery-${now}`, content);
  }
}
