import { telegramRichPages } from "./rich-stream.js";

/** Exact rendered HTML pages, without a repeated final page. */
export function telegramStreamPages(fullText: string, render: (source: string) => string, budget = 3900): string[] {
  const pages = telegramRichPages(fullText, render, budget);
  return pages.length > 1 && pages.at(-1) === pages.at(-2) ? pages.slice(0, -1) : pages;
}

interface DeliverySlot { id?: number; html: string; }

/** Edit existing messages independently. After a create failure do not create
 * another page during that flush: its outcome may be unknown to the caller. */
export class TelegramPageDelivery {
  private readonly slots: DeliverySlot[];
  private readonly send: (html: string) => Promise<number>;
  private readonly edit: (id: number, html: string) => Promise<void>;
  private readonly warn: (error: unknown) => void;
  private readonly render: () => string[];
  constructor(render: () => string[], send: (html: string) => Promise<number>, edit: (id: number, html: string) => Promise<void>, warn: (error: unknown) => void) {
    this.slots = [];
    this.send = send;
    this.edit = edit;
    this.warn = warn;
    this.render = render;
  }
  async flush(): Promise<void> {
    let failed = false;
    const pages = this.render();
    for (let index = 0; index < pages.length; index++) {
      if (failed) return;
      const html = pages[index];
      const slot = this.slots[index] ?? { html: "" };
      this.slots[index] = slot;
      if (slot.html === html) continue;
      try {
        if (slot.id === undefined) {
          const id = await this.send(html);
          if (!Number.isFinite(id)) { this.warn(new Error("Telegram message id missing")); break; }
          slot.id = id;
          slot.html = html;
        } else {
          await this.edit(slot.id, html);
          slot.html = html;
        }
      } catch (error) {
        this.warn(error);
        if (slot.id === undefined) {
          failed = true;
        } else {
          // An edit acknowledgement can be lost after Telegram applied it.
          // Restore the last confirmed rendering before attempting a newer
          // page, so a rejected/uncertain update never leaves a mixture of
          // two revisions on screen. Later flushes still deliver new content.
          try { await this.edit(slot.id, slot.html); }
          catch (restoreError) { this.warn(restoreError); }
        }
      }
    }
  }
}
