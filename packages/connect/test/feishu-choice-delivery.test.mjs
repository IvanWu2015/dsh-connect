import test from 'node:test';
import assert from 'node:assert/strict';
import { FeishuAdapter } from '../lib/channels/feishu/index.js';

const chat = { chatKey: 'oc_identity', chatType: 'group' };
const prompt = { title: 'Approve access', options: [{ id: 'approve', label: 'Approve' }] };
const waited = promise => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve('pending'), 75))]);
function fixture(t, send) {
  const adapter = new FeishuAdapter({ appId: 'fixture', appSecret: 'fixture', transport: 'websocket' });
  adapter.channel = { on() {}, async connect() {}, async disconnect() {}, async updateCard() {}, async recallMessage() {}, async editMessage() {}, send };
  t.after(() => { for (const pending of adapter['pendingChoices'].values()) clearTimeout(pending.timer); adapter['pendingChoices'].clear(); });
  return adapter;
}

test('a new prompt on the same card does not retire the earlier prompt when its reply is only being acknowledged', async t => {
  const adapter = fixture(t, async () => ({ messageId: 'om_shared' }));
  const firstController = new AbortController();
  const first = adapter.promptChoice(chat, prompt, undefined, firstController.signal);
  await new Promise(resolve => setImmediate(resolve));
  firstController.abort();
  assert.equal((await waited(first)).choice, undefined);
  const successor = adapter.promptChoice(chat, { ...prompt, title: 'Second question', options: [{ id: 'continue', label: 'Continue' }] });
  assert.equal(await waited(successor), 'pending');
  // Outliving a full TTL would turn stale choices into expiry callbacks which
  // invoke the old bound callback, after which this assertion finally runs.
  assert.ok(adapter['pendingChoices'].has('om_shared'), 'the first cancelled run cleared the newer prompt');
});

test('a late failure from the earlier card request does not attach it to the newer prompt', async t => {
  let failSend;
  const adapter = fixture(t, () => new Promise((_resolve, reject) => { failSend = reject; }));
  const controller = new AbortController();
  const first = adapter.promptChoice(chat, prompt, undefined, controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  assert.equal((await waited(first)).choice, undefined);
  assert.ok(failSend !== undefined);
  adapter.channel.send = async () => ({ messageId: 'om_shared' });
  const second = adapter.promptChoice(chat, prompt);
  await new Promise(resolve => setImmediate(resolve));
  const current = adapter['pendingChoices'].get('om_shared');
  assert.ok(current !== undefined);
  failSend(new Error('old attempt rejected'));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adapter['pendingChoices'].get('om_shared'), current, 'the old failed send rebound the card');
  assert.equal(await waited(second), 'pending');
});

test('a stopped or cancelled in-place update cannot replace a live scoped prompt', async t => {
  let resolveRead, resolveUpdate;
  let stopped;
  const adapter = fixture(t, async () => ({ messageId: 'om_other' }));
  adapter.channel.updateCard = () => new Promise(resolve => { resolveUpdate = resolve; });
  adapter.readCard = async () => {
    if (resolveUpdate !== undefined) return await new Promise(resolve => { resolveRead = resolve; });
    return { title: 'Different card', labels: [] };
  };
  const first = adapter.promptChoice(chat, prompt, 'om_expired', new AbortController().signal);
  await new Promise(resolve => setImmediate(resolve));
  await resolveUpdate();
  await new Promise(resolve => setImmediate(resolve));
  const second = adapter.promptChoice(chat, prompt, 'om_expired', new AbortController().signal);
  await new Promise(resolve => setImmediate(resolve));
  if (resolveRead === undefined) { resolveRead = () => assert.fail('read missing'); }
  stopped = adapter.stop();
  resolveRead({ title: prompt.title, labels: ['Approve'] });
  await stopped;
  const secondResult = await waited(second);
  if (secondResult !== 'pending') assert.fail('stopped in-place redraw accepted the older prompt');
});
