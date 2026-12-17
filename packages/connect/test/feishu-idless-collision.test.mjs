import test from 'node:test';
import assert from 'node:assert/strict';
import os, { tmpdir } from 'node:os';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { FeishuAdapter } from '../lib/channels/feishu/index.js';
import { FeishuAdapter as OriginalFeishuAdapter } from '../lib/channels/feishu/adapter.js';

test('same resource identity on two messages without native IDs must not overwrite a delivered attachment', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-feishu-idless-'));
  const originalTemp = process.env.TMPDIR, previousTemp = process.env.TEMP, previousTmp = process.env.TMP;
  const originalTmpdir = os.tmpdir;
  process.env.TMPDIR = directory;
  if (process.platform === 'win32') { process.env.TEMP = directory; process.env.TMP = directory; }
  os.tmpdir = () => directory;
  let adapter;
  t.after(async () => {
    await adapter?.stop().catch(() => undefined);
    for (const [key, value] of [['TMPDIR', originalTemp], ['TEMP', previousTemp], ['TMP', previousTmp]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    os.tmpdir = originalTmpdir;
    rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
  });
  const downloads = ['first', 'second', 'redelivered second'];
  assert.equal(FeishuAdapter, OriginalFeishuAdapter);
  const handlers = {}, received = [], errors = [];
  const logger = { error(message) { errors.push(String(message)); } };
  adapter = new FeishuAdapter({ appId: 'fixture', appSecret: 'fixture', transport: 'websocket' }, logger, (_channel, chat, sender) => chat === 'oc_fixture' && sender === 'ou_owner');
  adapter.channel = {
    on(name, handler) { handlers[name] = handler; },
    async connect() {}, async disconnect() {}, async updateCard() {}, async recallMessage() {},
    rawClient: { im: { v1: { messageResource: { async get() { return { getReadableStream: () => Readable.from([downloads.shift()]) }; } } } } },
  };
  const retained = [];
  adapter.onInbound(message => {
    const filesAtReceipt = message.files?.map(path => {
      const contents = existsSync(path) ? readFileSync(path, 'utf8') : null;
      if (contents !== null) retained.push({ readContents: () => existsSync(path) ? readFileSync(path, 'utf8') : null });
      return [path, contents];
    }) ?? [];
    received.push({ message, filesAtReceipt });
  });
  await adapter.start();
  const messages = [{ messageId: '', fileName: 'same.bin', fileKey: 'shared-key' },
    { messageId: 'om_fixture_1', fileName: 'same.bin', fileKey: 'shared-key' },
    { messageId: 'om_fixture_1', fileName: 'same.bin', fileKey: 'shared-key' }];
  for (const { fileName, ...message } of messages) {
    await handlers.message({ ...message, chatId: 'oc_fixture', chatType: 'group', senderId: 'ou_owner', content: '', msgType: 'file',
      resources: [{ type: 'file', fileKey: message.fileKey, fileName }], messageTime: Date.now() });
  }
  assert.equal(received.length, 3, `the adapter did not deliver all resource messages (${received.length} returned); file errors: ${JSON.stringify(received.map(({message}) => message.fileError))}; adapter errors: ${JSON.stringify(errors)}`);
  assert.deepEqual(received.flatMap(item => item.filesAtReceipt).map(([, contents]) => contents).sort(), ['first', 'redelivered second', 'second'], 'not all attachments had arrived yet');
  assert.deepEqual(retained.map(({readContents}) => readContents()).sort(), ['first', 'redelivered second', 'second'], 'a delivered attachment changed when another message or replay reused its message/resource id');
  // The last two events have the same native message ID: stable identity is
  // essential for dedup. The no-ID event must not collide with either.
  assert.equal(new Set(received.map(({message}) => message.replyRef)).size, 2, 'the adapter did not assign a fresh delivery identity to the no-ID event');
  assert.equal(received[1].message.replyRef, received[2].message.replyRef, 'same native message must keep its redelivery identity.');
  const identity = received[0].message.replyRef;
  assert.ok(typeof identity === 'string' && identity !== '1048576' && identity !== messages[0].messageId, 'the delivery identity must distinguish a no-ID message from the bot-error code 1048576');
});
