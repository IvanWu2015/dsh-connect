/**
 * Durable team membership, invitations and token usage for `dsh-connect`.
 *
 * The plugin's original access model was a static allowlist: adding one person
 * meant editing a YAML file and restarting the host. This store adds the
 * missing dynamic half without replacing the static one — configured
 * `allowUsers` entries remain the owners, and invitations can bring in members
 * (or additional admins) at runtime.
 *
 * Everything here is local state, persisted atomically under `stateDir`.
 * Identifier values are channel-scoped: a Feishu `ou_…` is not a Telegram id.
 * @module dsh-connect/team
 */
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { resolveStateDir } from "./state-dir.js";
import { backupFor, readState, replaceFile } from "./state-write.js";

export type TeamRole = "admin" | "member";

export interface TeamMember {
  channel: string;
  userKey: string;
  role: TeamRole;
  addedBy: string;
  addedAt: number;
  lastActiveAt: number;
  /** Daily token budget (input + output). `undefined` = unlimited. */
  dailyTokenLimit?: number;
}

export interface TeamInvite {
  code: string;
  channel: string;
  role: TeamRole;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  usedBy?: string;
  usedAt?: number;
}

export interface UsageDay {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  turns: number;
}

export interface UsageRecord {
  channel: string;
  userKey: string;
  /** Local calendar day (`YYYY-MM-DD`) → counters. */
  days: Record<string, UsageDay>;
  lastActiveAt: number;
}

export interface UsageTotals {
  userKey: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  turns: number;
  dailyTokenLimit?: number;
}

interface TeamFile {
  version: 1;
  members: TeamMember[];
  invites: TeamInvite[];
  usage: UsageRecord[];
}

export interface InviteCreated {
  code: string;
  expiresAt: number;
  role: TeamRole;
  persisted: boolean;
}

export type RedeemResult =
  | { ok: true; role: TeamRole; persisted: boolean }
  | { ok: false; reason: "invalid" | "unavailable" };

export interface RecordUsageInput {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  turns?: number;
  /** Set false for model-assisted maintenance (e.g. compaction) that is not a user turn. */
  countTurn?: boolean;
}

/** Result of a membership mutation; `persisted: false` means memory-only. */
export type TeamMutationResult =
  | { ok: true; persisted: boolean }
  | { ok: false; reason: "not-member" };

const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** Keep usage bounded; 60 local days is plenty for "this week/month" reports. */
const USAGE_RETENTION_DAYS = 60;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function keyOf(channel: string, userKey: string): string {
  return `${channel}\u0000${userKey}`;
}

/** Local calendar day, because a team's "daily" budget resets at its own midnight. */
export function dayKey(now = Date.now()): string {
  const d = new Date(now);
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${month}-${day}`;
}

/** A human-typeable, single-use invite code (`XXXX-XXXX`). */
export function generateInviteCode(): string {
  const bytes = randomBytes(8);
  let raw = "";
  for (const byte of bytes) raw += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/** Accept the code the way a human might paste it (case, spaces, dashes). */
export function normalizeInviteCode(input: string): string {
  const cleaned = input.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  return cleaned.length === 8 ? `${cleaned.slice(0, 4)}-${cleaned.slice(4)}` : cleaned;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function restoreTeamFile(input: unknown): TeamFile | undefined {
  if (!isRecord(input) || !Array.isArray(input.members) || !Array.isArray(input.invites) || !Array.isArray(input.usage)) {
    return undefined;
  }
  const members: TeamMember[] = [];
  const seenMembers = new Set<string>();
  for (const raw of input.members) {
    if (!isRecord(raw) || typeof raw.channel !== "string" || typeof raw.userKey !== "string") continue;
    if (raw.role !== "admin" && raw.role !== "member") continue;
    const id = keyOf(raw.channel, raw.userKey);
    if (seenMembers.has(id)) continue;
    seenMembers.add(id);
    const dailyTokenLimit = finiteCount(raw.dailyTokenLimit);
    members.push({
      channel: raw.channel,
      userKey: raw.userKey,
      role: raw.role,
      addedBy: typeof raw.addedBy === "string" ? raw.addedBy : "",
      addedAt: typeof raw.addedAt === "number" ? raw.addedAt : 0,
      lastActiveAt: typeof raw.lastActiveAt === "number" ? raw.lastActiveAt : 0,
      ...(dailyTokenLimit > 0 ? { dailyTokenLimit } : {}),
    });
  }
  const invites: TeamInvite[] = [];
  for (const raw of input.invites) {
    if (!isRecord(raw) || typeof raw.code !== "string" || typeof raw.channel !== "string") continue;
    if (raw.role !== "admin" && raw.role !== "member") continue;
    if (typeof raw.createdBy !== "string" || typeof raw.createdAt !== "number" || typeof raw.expiresAt !== "number") continue;
    invites.push({
      code: normalizeInviteCode(raw.code),
      channel: raw.channel,
      role: raw.role,
      createdBy: raw.createdBy,
      createdAt: raw.createdAt,
      expiresAt: raw.expiresAt,
      ...(typeof raw.usedBy === "string" ? { usedBy: raw.usedBy } : {}),
      ...(typeof raw.usedAt === "number" ? { usedAt: raw.usedAt } : {}),
    });
  }
  const usage: UsageRecord[] = [];
  const seenUsage = new Set<string>();
  for (const raw of input.usage) {
    if (!isRecord(raw) || typeof raw.channel !== "string" || typeof raw.userKey !== "string") continue;
    const id = keyOf(raw.channel, raw.userKey);
    if (seenUsage.has(id)) continue;
    seenUsage.add(id);
    const days: Record<string, UsageDay> = {};
    if (isRecord(raw.days)) {
      for (const [day, counters] of Object.entries(raw.days)) {
        if (!isRecord(counters)) continue;
        days[day] = {
          inputTokens: finiteCount(counters.inputTokens),
          outputTokens: finiteCount(counters.outputTokens),
          cacheReadTokens: finiteCount(counters.cacheReadTokens),
          turns: finiteCount(counters.turns),
        };
      }
    }
    usage.push({
      channel: raw.channel,
      userKey: raw.userKey,
      days,
      lastActiveAt: typeof raw.lastActiveAt === "number" ? raw.lastActiveAt : 0,
    });
  }
  return { version: 1, members, invites, usage };
}

export class TeamStore {
  private readonly file: string;
  private readonly logger?: { warn?: (...args: unknown[]) => void };
  private members = new Map<string, TeamMember>();
  private invites: TeamInvite[] = [];
  private usage = new Map<string, UsageRecord>();
  /**
   * False when the state file was unreadable (or only a backup was readable).
   * Membership mutations then refuse instead of silently replacing evidence
   * that still exists on disk. Usage can still be kept in memory.
   */
  private writeReady = true;
  private writeFailed = false;

  constructor(stateDir?: string, logger?: { warn?: (...args: unknown[]) => void }) {
    this.file = resolve(resolveStateDir({ stateDir }), "team.json");
    this.logger = logger;
    this.load();
  }

  private load(): void {
    const loaded = readState(this.file, restoreTeamFile);
    if (loaded.error !== undefined) {
      const code = (loaded.error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        this.writeReady = false;
        this.logger?.warn?.(`connect: unreadable team state at ${this.file}; membership changes are blocked until it is repaired: ${String(loaded.error)}`);
      }
      return;
    }
    if (loaded.recovered) {
      this.writeReady = false;
      this.logger?.warn?.(`connect: team state primary unreadable, backup restored read-only: ${backupFor(this.file)}`);
    }
    const value = loaded.value;
    if (value === undefined) return;
    for (const member of value.members) this.members.set(keyOf(member.channel, member.userKey), member);
    this.invites = value.invites.filter((invite) => invite.usedBy === undefined && invite.expiresAt > Date.now());
    for (const record of value.usage) this.usage.set(keyOf(record.channel, record.userKey), record);
  }

  private save(): boolean {
    if (!this.writeReady) return false;
    const payload: TeamFile = {
      version: 1,
      members: [...this.members.values()],
      invites: this.invites,
      usage: [...this.usage.values()],
    };
    const ok = replaceFile(this.file, JSON.stringify(payload, null, 2));
    if (ok) {
      if (this.writeFailed) this.logger?.warn?.(`connect: team state writes to ${this.file} are working again`);
      this.writeFailed = false;
    } else {
      if (!this.writeFailed) this.logger?.warn?.(`connect: cannot persist team state to ${this.file}; changes live in memory only`);
      this.writeFailed = true;
    }
    return ok;
  }

  member(channel: string, userKey: string): TeamMember | undefined {
    return this.members.get(keyOf(channel, userKey));
  }

  membersFor(channel: string): TeamMember[] {
    return [...this.members.values()].filter((m) => m.channel === channel);
  }

  isMember(channel: string, userKey: string): boolean {
    return this.members.has(keyOf(channel, userKey));
  }

  /**
   * Configured owners are represented by allowUsers, never by an invite-store
   * row. Drop stale rows for them so removing an owner from allowUsers really
   * revokes access and so a previously set member quota cannot linger.
   */
  reconcileOwners(isOwner: (channel: string, userKey: string) => boolean, isActiveAdmin?: (channel: string, userKey: string) => boolean): void {
    let changed = false;
    for (const member of [...this.members.values()]) {
      if (isOwner(member.channel, member.userKey)) {
        this.members.delete(keyOf(member.channel, member.userKey));
        changed = true;
      }
    }
    if (isActiveAdmin !== undefined) {
      // An invitation delegates authority from its issuer for a short time. If
      // that issuer was a promoted owner who is no longer owner/admin, revoke
      // the still-unused codes too; a config removal has no dynamic row left
      // to purge on a later boot, so this check must run on every reconcile.
      const before = this.invites.length;
      this.invites = this.invites.filter((invite) => invite.usedBy !== undefined
        || isOwner(invite.channel, invite.createdBy)
        || isActiveAdmin(invite.channel, invite.createdBy));
      if (this.invites.length !== before) changed = true;
    }
    if (changed) this.save();
  }

  /** Create a single-use invite. Expired/used invites are pruned opportunistically. */
  createInvite(input: {
    channel: string;
    role: TeamRole;
    createdBy: string;
    ttlMs: number;
    now?: number;
  }): InviteCreated | undefined {
    if (!this.writeReady) return undefined;
    if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) return undefined;
    const now = input.now ?? Date.now();
    this.invites = this.invites.filter((invite) => invite.usedBy === undefined && invite.expiresAt > now);
    let code = generateInviteCode();
    for (let attempts = 0; attempts < 5 && this.invites.some((invite) => invite.code === code); attempts += 1) {
      code = generateInviteCode();
    }
    if (this.invites.some((invite) => invite.code === code)) return undefined;
    const invite: TeamInvite = {
      code,
      channel: input.channel,
      role: input.role,
      createdBy: input.createdBy,
      createdAt: now,
      expiresAt: now + Math.max(1, input.ttlMs),
    };
    this.invites.push(invite);
    const persisted = this.save();
    return { code: invite.code, expiresAt: invite.expiresAt, role: invite.role, persisted };
  }

  /** Redeem an invite. Unknown, expired, used and other-channel codes look the same. */
  redeemInvite(channel: string, userKey: string, rawCode: string, now = Date.now(), configuredOwner = false): RedeemResult {
    if (!this.writeReady) return { ok: false, reason: "unavailable" };
    const code = normalizeInviteCode(rawCode);
    const invite = this.invites.find((candidate) => candidate.code === code && candidate.channel === channel);
    if (invite === undefined || invite.usedBy !== undefined || invite.expiresAt <= now) {
      // Drop an expired match now; leaving it helps nobody and keeps state small.
      this.invites = this.invites.filter((candidate) => !(candidate.code === code && candidate.channel === channel && candidate.expiresAt <= now));
      return { ok: false, reason: "invalid" };
    }
    const existing = this.members.get(keyOf(channel, userKey));
    invite.usedBy = userKey;
    invite.usedAt = now;
    if (configuredOwner) {
      // Consume the code, but configured owners never retain an invite-store
      // membership row: that stale row would survive their removal from
      // allowUsers and silently keep granting access.
      this.members.delete(keyOf(channel, userKey));
    } else if (existing === undefined) {
      this.members.set(keyOf(channel, userKey), {
        channel,
        userKey,
        role: invite.role,
        addedBy: invite.createdBy,
        addedAt: now,
        lastActiveAt: now,
      });
    } else {
      existing.lastActiveAt = now;
      // An admin invite is an explicit promotion. A member invite must never
      // demote an existing admin who happened to redeem it.
      if (invite.role === "admin") existing.role = "admin";
    }
    const role = configuredOwner ? invite.role : existing?.role ?? invite.role;
    const persisted = this.save();
    return { ok: true, role, persisted };
  }

  touchMember(channel: string, userKey: string, now = Date.now()): void {
    const member = this.members.get(keyOf(channel, userKey));
    if (member === undefined) return;
    if (now - member.lastActiveAt < 60_000) return;
    member.lastActiveAt = now;
    this.save();
  }

  setRole(channel: string, userKey: string, role: TeamRole): TeamMutationResult {
    const member = this.members.get(keyOf(channel, userKey));
    if (member === undefined) return { ok: false, reason: "not-member" };
    if (member.role === role) return { ok: true, persisted: true };
    const wasAdmin = member.role === "admin";
    member.role = role;
    if (wasAdmin && role === "member") {
      // A demoted admin's unused member invites must not retain delegated access.
      this.invites = this.invites.filter((invite) => invite.channel !== channel || invite.createdBy !== userKey || invite.usedBy !== undefined);
    }
    return { ok: true, persisted: this.save() };
  }

  removeMember(channel: string, userKey: string): TeamMutationResult {
    const key = keyOf(channel, userKey);
    if (!this.members.has(key)) return { ok: false, reason: "not-member" };
    this.members.delete(key);
    // Revocation also withdraws codes issued by the removed admin/member.
    this.invites = this.invites.filter((invite) => invite.channel !== channel || invite.createdBy !== userKey || invite.usedBy !== undefined);
    return { ok: true, persisted: this.save() };
  }

  setDailyTokenLimit(channel: string, userKey: string, limit: number | undefined): TeamMutationResult {
    const member = this.members.get(keyOf(channel, userKey));
    if (member === undefined) return { ok: false, reason: "not-member" };
    const previous = member.dailyTokenLimit;
    if (limit === undefined || !Number.isFinite(limit) || limit <= 0) delete member.dailyTokenLimit;
    else member.dailyTokenLimit = Math.floor(limit);
    if (previous === member.dailyTokenLimit) return { ok: true, persisted: true };
    return { ok: true, persisted: this.save() };
  }

  /** Add one turn's token counters to the sender's usage ledger. */
  recordUsage(channel: string, userKey: string, input: RecordUsageInput, now = Date.now()): void {
    const key = keyOf(channel, userKey);
    let record = this.usage.get(key);
    if (record === undefined) {
      record = { channel, userKey, days: {}, lastActiveAt: now };
      this.usage.set(key, record);
    }
    const day = dayKey(now);
    const counters = record.days[day] ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, turns: 0 };
    counters.inputTokens += finiteCount(input.inputTokens);
    counters.outputTokens += finiteCount(input.outputTokens);
    counters.cacheReadTokens += finiteCount(input.cacheReadTokens);
    counters.turns += input.countTurn === false ? 0 : Math.max(1, finiteCount(input.turns));
    record.days[day] = counters;
    record.lastActiveAt = now;
    this.pruneUsage(now);
    const member = this.members.get(key);
    if (member !== undefined) member.lastActiveAt = now;
    this.save();
  }

  private pruneUsage(now: number): void {
    const cutoff = dayKey(now - USAGE_RETENTION_DAYS * MS_PER_DAY);
    for (const record of this.usage.values()) {
      for (const day of Object.keys(record.days)) {
        if (day < cutoff) delete record.days[day];
      }
    }
  }

  private totalsFor(record: UsageRecord, sinceDay: string): UsageTotals {
    const totals: UsageTotals = {
      userKey: record.userKey,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      turns: 0,
    };
    for (const [day, counters] of Object.entries(record.days)) {
      if (day < sinceDay) continue;
      totals.inputTokens += counters.inputTokens;
      totals.outputTokens += counters.outputTokens;
      totals.cacheReadTokens += counters.cacheReadTokens;
      totals.turns += counters.turns;
    }
    const limit = this.members.get(keyOf(record.channel, record.userKey))?.dailyTokenLimit;
    if (limit !== undefined) totals.dailyTokenLimit = limit;
    return totals;
  }

  /**
   * Usage over the last `days` local calendar days (today inclusive), sorted by
   * descending total tokens. `userKey` narrows the result to one sender.
   */
  usageSummary(channel: string, days = 1, userKey?: string, now = Date.now()): UsageTotals[] {
    const span = Math.max(1, Math.min(90, Math.floor(days)));
    const sinceDay = dayKey(now - (span - 1) * MS_PER_DAY);
    const out: UsageTotals[] = [];
    for (const record of this.usage.values()) {
      if (record.channel !== channel) continue;
      if (userKey !== undefined && record.userKey !== userKey) continue;
      const totals = this.totalsFor(record, sinceDay);
      // A record with no counters inside the window would render as a line of
      // zeroes and make "today" look like it has activity when it does not.
      if (totals.turns === 0 && totals.inputTokens === 0 && totals.outputTokens === 0) continue;
      out.push(totals);
    }
    return out.sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens) || a.userKey.localeCompare(b.userKey));
  }

  usageFor(channel: string, userKey: string, now = Date.now()): UsageTotals {
    const record = this.usage.get(keyOf(channel, userKey));
    const empty: UsageTotals = { userKey, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, turns: 0 };
    const limit = this.members.get(keyOf(channel, userKey))?.dailyTokenLimit;
    if (record === undefined) return limit === undefined ? empty : { ...empty, dailyTokenLimit: limit };
    const totals = this.totalsFor(record, dayKey(now));
    if (limit !== undefined) totals.dailyTokenLimit = limit;
    return totals;
  }

  /**
   * Whether the sender has already used their daily allowance. A turn that
   * pushes usage over the limit completes; the NEXT turn is refused. Token
   * usage is only knowable after the turn, so there is nothing more accurate to
   * enforce without guessing.
   */
  checkQuota(channel: string, userKey: string, now = Date.now()): { exceeded: boolean; used: number; limit?: number } {
    const totals = this.usageFor(channel, userKey, now);
    const used = totals.inputTokens + totals.outputTokens;
    const limit = totals.dailyTokenLimit;
    return limit === undefined ? { exceeded: false, used } : { exceeded: used >= limit, used, limit };
  }
}
