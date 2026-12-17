import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TelegramClient } from '../lib/channels/telegram/client.js';

const withDeadline = (promise, ms) => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve('pending'), ms))]);
function transport(t, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tg-media-timeout-'));
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; fs.rmSync(root, { recursive: true, force: true }); });
  globalThis.fetch = async (url) => String(url).includes('getFile')
    ? { ok: true, json: async () => ({ ok: true, result: { file_path: 'photos/sample.jpg' } }) }
    : { ok: true, status: 200, headers: { get: () => null }, body };
  return { root, client: new TelegramClient({ botToken: 'fixture', timeoutMs: 45 }) };
}

test('a media download must expire while Telegram stalls after response headers', async t => {
  let reader, aborted = 0;
  const content = new Uint8Array([1, 2, 3]);
  const body = {
    getReader() {
      if (reader) throw new Error('multiple readers');
      reader = { done: false, async read() { return { done: false, value: content }; }, cancel() { aborted++; return Promise.resolve(); }, releaseLock() {} };
      return reader;
    }, async cancel() { aborted++; },
    async *[Symbol.asyncIterator]() { const r = body.getReader(); try { for (;;) { const part = await r.read(); if (part.done) return; yield part.value; } } finally { r.releaseLock(); } },
  };
  const { root, client } = transport(t, body);
  const result = await withDeadline(client.downloadFile('fixture', root, 'snapshot.jpg'), 450);
  assert.notEqual(result, 'pending', 'download did not settle when the response stream stopped producing data');
  assert.match(result.error ?? '', /timed out/);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(fs.readdirSync(root), [], 'the partial temporary file must be removed after timeout');
  assert.ok(aborted > 0, `the stalled response reader must be cancelled: ${aborted}`);
});

test('a media response without a body is rejected and freed', async t => {
  const { root, client } = transport(t, null);
  const result = await withDeadline(client.downloadFile('fixture', root, 'empty.jpg'), 300);
  assert.notEqual(result, 'pending');
  assert.match(result.error ?? '', /no body/);
  assert.deepEqual(fs.readdirSync(root), []);
});
