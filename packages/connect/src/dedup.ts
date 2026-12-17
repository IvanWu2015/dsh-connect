/**
 * Time-window duplicate guard for inbound messages. Channel SDKs may replay an
 * event after reconnect. Keys include channel, chat and stable event id.
 */
export class InboundDedup {
  /** First-seen timestamp per key. A replay must not extend this window. */
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly windowMs = 5 * 60_000,
    private readonly maxEntries = 1024,
  ) {}

  isDuplicate(channel: string, chatKey: string, messageId: string | undefined, now = Date.now()): boolean {
    if (messageId === undefined || messageId === "") return false;
    const key = JSON.stringify([channel, chatKey, messageId]);
    const previous = this.seen.get(key);
    if (previous !== undefined && now - previous < this.windowMs) return true;
    if (previous !== undefined) this.seen.delete(key);
    this.seen.set(key, now);
    for (const [id, firstSeen] of this.seen) {
      if (firstSeen < now - this.windowMs) this.seen.delete(id);
    }
    while (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next();
      if (oldest.done) break;
      this.seen.delete(oldest.value);
    }
    return false;
  }
}
