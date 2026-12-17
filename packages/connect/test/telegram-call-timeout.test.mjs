import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramClient } from '../lib/channels/telegram/client.js';

for (const external of [false, true]) test(`a stalled Telegram API response ${external ? 'honours external cancellation' : 'honours the client timeout'}`, async t => {
  const originalFetch = globalThis.fetch, nativeTimer = globalThis.setTimeout;
  const controller = new AbortController();
  t.after(() => { globalThis.fetch = originalFetch; globalThis.setTimeout = nativeTimer; controller.abort(); });
  const later = (fn, ms) => new Promise((resolve, reject) => nativeTimer(() => Promise.resolve().then(fn).catch(reject), ms));
  let requestSignal;
  globalThis.fetch = async (_url, init) => { requestSignal = init.signal; return new Promise(() => {}); };
  const client = new TelegramClient({ botToken: 'fixture', timeoutMs: 5000 });
  if (external) {
    // Trigger cancellation immediately after the HTTP call starts. The call's
    // own abort listener should reject independently of fetch's implementation.
    const call = client.pollUpdates(controller.signal);
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await assert.rejects(Promise.race([call, later(() => {throw new Error('external abort did not settle');}, 300)]), /cancelled/);
    assert.equal(requestSignal.aborted, true);
  } else {
    // The custom transport only schedules the configured client timeout. This
    // explicitly models a fetch which ignores signal.abort on a stalled server.
    globalThis.setTimeout = (fn, ms, ...args) => nativeTimer(fn, ms === 5000 ? 25 : ms, ...args);
    await assert.rejects(Promise.race([client.sendMessage('42', 'hello'), later(() => {throw new Error('client timeout did not settle');}, 500)]), /timed out/);
    assert.equal(requestSignal.aborted, true);
  }
});
