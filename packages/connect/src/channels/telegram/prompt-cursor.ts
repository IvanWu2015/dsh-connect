/** Record a fresh opaque generation per keyboard. Generation values are server
 * state; untrusted callback_data can select a token but cannot mint one. */
export class PromptCursor {
  private readonly cards = new Map<string, number>();
  private readonly issued = new Set<number>();
  private seq = 1;
  rotate(card: string): number {
    const previous = this.cards.get(card);
    if (previous !== undefined) this.issued.delete(previous);
    if (this.cards.size >= 2048) {
      const oldest = this.cards.keys().next().value;
      if (oldest !== undefined) { const prior = this.cards.get(oldest); if (prior !== undefined) this.issued.delete(prior); this.cards.delete(oldest); }
    }
    while (this.issued.has(this.seq)) this.seq++;
    const generation = this.seq++; this.cards.set(card, generation); this.issued.add(generation);
    return generation;
  }
  accepts(card: string, generation: number): boolean { return this.cards.get(card) === generation && this.issued.has(generation); }
  /** Publish the sent message's ID for the generation already issued before
   * the send. A second result cannot reuse that generation on another card. */
  publish(card: string, generation: number): boolean {
    if (!this.issued.has(generation) || this.cards.has(card)) return false;
    this.cards.set(card, generation);
    return true;
  }
}
