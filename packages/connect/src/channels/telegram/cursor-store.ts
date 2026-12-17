import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { resolveStateDir } from "../../state-dir.js";
import { readState, replaceFile } from "../../state-write.js";

/** Telegram's next-offset watermark per bot. Persist a number only after the
 * batch handler has accepted it, not on an accidental reset. */
export class TelegramCursorStore {
  readonly file: string;
  private value = 0;
  private blocked = false;
  constructor(private readonly botId: number, stateDir?: string) {
    if (!Number.isSafeInteger(botId) || botId < 1) throw new RangeError("Telegram bot id must be a positive safe integer");
    this.file = resolve(resolveStateDir({ stateDir }), "telegram-cursors.json");
    const state = this.readRecord();
    if (state.error === undefined && state.value !== undefined) {
      this.value = state.get(this.botId);
      // Wait for an operator to repair a quarantined primary rather than overwrite it.
      this.blocked = state.recovered;
    } else if (state.error !== undefined && (state.error as NodeJS.ErrnoException).code !== "ENOENT") this.blocked = true;
  }
  private readRecord() {
    const state = readState(this.file, this.parse);
    return { ...state, get: (botId: number): number => state.value?.[String(botId)] ?? 0 };
  }
  private readonly parse = (input: unknown): Record<string, number> | undefined => {
    const root = input as { version?: unknown; bots?: Record<string, unknown> } | null;
    return root?.version === 1 && root.bots !== null && typeof root.bots === "object" && !Array.isArray(root.bots)
      ? Object.fromEntries(Object.entries(root.bots).filter(([, n]) => Number.isSafeInteger(n) && Number(n) >= 0)) as Record<string, number>
      : undefined;
  };
  get(): number { return this.value; }
  get writable(): boolean { return !this.blocked; }
  advance(offset: number): boolean {
    if (this.blocked || !Number.isSafeInteger(offset) || offset <= this.value) return false;
    const latest = this.readRecord();
    if (latest.recovered || (latest.error !== undefined && (latest.error as NodeJS.ErrnoException).code !== "ENOENT")) {
      this.blocked = true; return false;
    }
    const key = String(this.botId);
    const already = latest.get(this.botId);
    if (already >= offset) { this.value = already; return false; }
    // Merge the latest full bot map; another adapter can write this same file.
    const next = { ...(latest.value ?? {}), [key]: offset };
    if (!replaceFile(this.file, JSON.stringify({ version: 1, bots: next }, null, 2))) return false;
    this.value = offset;
    return true;
  }
}
