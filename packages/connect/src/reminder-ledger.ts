import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { readState, replaceFile } from "./state-write.js";
import { resolveStateDir } from "./state-dir.js";

/** One reminder event. Channel row ids are reusable; a previously uncommitted
 * attempt on the same identity must never be mistaken for a new reminder. */
export interface ReminderDeliveryRow { id: string; channel: string; chatKey: string; text: string; }
interface Reservation { key: string; row: ReminderDeliveryRow; }
interface LedgerState { version: 1; outstanding: Record<string, Reservation>; }
function keyOf(row: ReminderDeliveryRow): string {
  return createHash("sha256").update(JSON.stringify([row.channel, row.chatKey, row.id])).digest("hex");
}

/** Durable write-ahead reservation for one reminder delivery. Release happens
 * only after its fired marker commits, or the exact channel row was confirmed
 * removed/replaced. Unknown delivery/save outcomes stop delivery for the
 * affected reservation rather than sending a second copy. */
export class ReminderLedger {
  private readonly file: string;
  private byId: Map<string, Reservation>;
  private blocked: boolean;
  constructor(stateDir?: string) {
    this.file = resolve(resolveStateDir({ stateDir }), "reminder-deliveries.json");
    const loaded = readState(this.file, value => this.parse(value));
    this.byId = new Map(loaded.value ?? []);
    this.blocked = loaded.value === undefined
      ? (loaded.error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT"
      : loaded.recovered;
  }
  private parse(value: unknown): Map<string, Reservation> | undefined {
    const state = value as Partial<LedgerState> | null;
    const map = state?.outstanding;
    if (state === null || typeof state !== "object" || state.version !== 1 || map === null || typeof map !== "object" || Array.isArray(map)) return undefined;
    const out = new Map<string, Reservation>();
    for(const [id, reservation] of Object.entries(map)) {
      const r = reservation?.row;
      if (r === undefined || r.id !== id || typeof r.channel !== "string" || typeof r.chatKey !== "string" || typeof r.text !== "string" ||
        reservation.key !== keyOf(r) || out.has(id)) return undefined;
      out.set(id, reservation);
    }
    return out;
  }
  /** Reserve the exact pending row before sending. False means either this
   * attempt is already outstanding or no durable reservation can be written. */
  claim(row: ReminderDeliveryRow): boolean {
    if (this.blocked) return false;
    const pending = this.byId.get(row.id);
    if (pending !== undefined) return false;
    const reservation: Reservation = { key: keyOf(row), row: { ...row } };
    const next = new Map(this.byId); next.set(row.id, reservation);
    return this.save(next);
  }
  /** Release if its channel row disappeared or was replaced with a new one.
   * A different row reusing the id MUST NOT retire an old pending delivery. */
  releaseRemoved(row: ReminderDeliveryRow): boolean {
    if (this.blocked) return false;
    const pending = this.byId.get(row.id);
    if (pending === undefined) return true;
    if (pending.key !== keyOf(row) || pending.row.text !== row.text) return false;
    return this.save(new Map([...this.byId].filter(([id]) => id !== row.id)));
  }
  /** Called only after MessageStore persisted its fired marker. */
  complete(row: ReminderDeliveryRow): boolean {
    if (this.blocked) return false;
    const pending = this.byId.get(row.id);
    if (pending === undefined) return false;
    if (pending.key !== keyOf(row) || pending.row.text !== row.text) return false;
    return this.save(new Map([...this.byId].filter(([id]) => id !== row.id)));
  }
  private save(next: Map<string, Reservation>): boolean {
    if (this.blocked) return false;
    const prior = readState(this.file, value => this.parse(value));
    if (prior.error !== undefined && (prior.error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    if ((prior.value?.size ?? 0) !== this.byId.size) return false;
    for (const [id, r] of this.byId) {
      if (prior.value?.get(id)?.key !== r.key) return false;
    }
    if (!replaceFile(this.file, JSON.stringify({ version: 1, outstanding: Object.fromEntries(next) }, null, 2) + "\n")) return false;
    this.byId = next;
    return true;
  }
}
