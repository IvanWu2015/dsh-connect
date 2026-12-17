import { AsyncLocalStorage } from "node:async_hooks";

/** Keep the originating chat user on core calls made from an asynchronous
 * handler. Multiple users share one adapter, so the latest message is not
 * the owner of another member's pending interaction. */
export class SenderContext {
  private readonly scopes = new AsyncLocalStorage<string>();
  async run<T>(senderKey: string, work: () => Promise<T>): Promise<T> {
    return this.scopes.run(senderKey, work);
  }
  current(): string | undefined { return this.scopes.getStore(); }
}
