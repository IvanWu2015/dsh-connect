import type { ChoiceOption, ChoiceResult } from "../../types.js";

export interface PendingMenu {
  conversationId: string;
  /** Logical conversation scope; per-user group members share the physical id. */
  scopeKey?: string;
  senderKey?: string;
  allowed?: (channel: string, chatKey: string, senderKey: string) => boolean;
  options: readonly ChoiceOption[];
  resolve: (choice: string) => void;
  timer: NodeJS.Timeout;
}

/** A numbered answer belongs to the member who received the question. Each
 * presentation has its own cancellation and teardown handle. */
export class DingtalkChoices {
  private next = 0;
  private stopped = false;
  private readonly active = new Map<string, { finish: (result: ChoiceResult) => void; signal?: AbortSignal; abort: () => void; displays: boolean; owner?: string }>();
  private readonly pendingMenus = new Map<string, PendingMenu>();
  /** Text answers can also be edited; service-level persistence uses this read view. */
  get pending(): ReadonlyMap<string, PendingMenu> { return this.pendingMenus; }
  constructor(private readonly timeoutMs = 60_000) {}

  resolve(conversationId: string, senderKey: string, text: string): boolean {
    const number = text.trim();
    if (!/^[1-9]\d*$/.test(number)) return false;
    const index = Number(number);
    for (const menu of [...this.pendingMenus.values()]) {
      if (menu.conversationId !== conversationId) continue;
      if (menu.senderKey !== undefined && menu.senderKey !== senderKey) continue;
      // Recheck on each answer, not only when the menu was presented.
      if (menu.allowed !== undefined && !menu.allowed("dingtalk", conversationId, senderKey)) continue;
      const option = menu.options[index - 1];
      if (option === undefined) return false;
      menu.resolve(option.id);
      return true;
    }
    return false;
  }

  prompt(
    owner: string | undefined,
    conversationId: string,
    options: readonly ChoiceOption[],
    signal: AbortSignal | undefined,
    send: () => Promise<unknown>,
    onPresented?: (messageId: string) => void,
    allowed?: (channel: string, chatKey: string, senderKey: string) => boolean,
    scopeKey = conversationId,
  ): Promise<ChoiceResult> {
    const key = `${conversationId}:${++this.next}`;
    if (this.stopped) return Promise.resolve({choice: undefined, messageId: ""});
    if (signal?.aborted) return Promise.resolve({choice: undefined, messageId: ""});
    return new Promise<ChoiceResult>(resolve => {
      const finish = (value: ChoiceResult): void => {
        if (this.active.get(key)?.finish !== finish) return;
        this.active.delete(key);
        const menu = this.pendingMenus.get(key);
        if (menu !== undefined) clearTimeout(menu.timer);
        this.pendingMenus.delete(key);
        signal?.removeEventListener("abort", abort);
        resolve(value);
      };
      const abort = (): void => finish({choice: undefined, messageId: ""});
      // The recipient is fixed when the prompt is created, not when an
      // asynchronous send returns and the shared adapter is serving another turn.
      const entry = { finish, signal, abort, displays: true, owner };
      // A queued send waits until it is the conversation's newest question.
      for (const activeEntry of [...this.active.values()]) {
        if (activeEntry !== entry && activeEntry.displays && activeEntry.owner === owner) activeEntry.displays = false;
      }
      this.active.set(key, entry);
      signal?.addEventListener("abort", abort, {once: true});
      void Promise.resolve().then(send).then(() => {
        const current = this.active.get(key);
        if (current?.finish !== finish || !current.displays || signal?.aborted) { abort(); return; }
        if (this.stopped) { abort(); return; }
        if (this.active.get(key) !== current || this.pendingMenus.has(key)) { abort(); return; }
        for (const previous of [...this.pendingMenus.values()]) {
          // Only supersede a menu in the same logical conversation. A per-user
          // group shares the physical conversation id between independent
          // members: one member's new prompt must not cancel the other's.
          if (previous.conversationId === conversationId && (previous.scopeKey ?? previous.conversationId) === scopeKey) previous.resolve("");
        }
        const menu: PendingMenu = {
          conversationId, scopeKey, senderKey: current.owner, allowed, options: [...options],
          resolve: choice => finish({choice, messageId: key}),
          timer: setTimeout(() => finish({choice: undefined, messageId: key}), this.timeoutMs),
        };
        menu.timer.unref?.();
        try {
          if (this.active.get(key) !== current || this.pendingMenus.has(key)) { clearTimeout(menu.timer); finish({choice: undefined, messageId: key}); return; }
          this.pendingMenus.set(key, menu);
          onPresented?.(key);
        } catch (error) { finish({choice: undefined, messageId: ""}); }
      }).catch(() => finish({choice: undefined, messageId: ""}));
    });
  }

  close(): void {
    this.stopped = true;
    for (const entry of [...this.active.values()]) {
      entry.signal?.removeEventListener("abort", entry.abort);
      entry.abort();
    }
    this.active.clear();
  }
}
