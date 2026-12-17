import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramClient } from '../lib/channels/telegram/client.js';

for (const method of ['sendPhoto', 'sendDocument']) test(`${method} must expire if the upload response never arrives`, async t => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  const deadline = new Promise(resolve => setTimeout(() => resolve('pending'), 550));
  t.after(() => { globalThis.fetch = original; controller.abort(); });
  let aborted = 0;
  globalThis.fetch = async (_url, init) => {
    init.signal.addEventListener('abort', () => { aborted++; }, { once: true });
    return new Promise(() => {});
  };
  const client = new TelegramClient({ botToken: 'fixture', timeoutMs: 35 });
  const call = client[method]('42', Buffer.from('fixture'), 'sample.png');
  const result = await Promise.race([call.then(v => ['completed', v], e => ['rejected', e]), deadline]);
  assert.notEqual(result, 'pending', 'upload request held indefinitely after its client timeout');
  assert.equal(result[0], 'rejected');
  assert.ok(globalThis.fetch !== original, 'probe must have attempted the upload');
  assert.ok(aborted > 0, 'request did not receive an abort signal');
});
