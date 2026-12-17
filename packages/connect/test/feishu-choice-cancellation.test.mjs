import test from 'node:test';
import assert from 'node:assert/strict';
import { FeishuAdapter } from '../lib/channels/feishu/index.js';

const target = { chatKey: 'oc_fixture', chatType: 'p2p' };
const prompt = (title) => ({ title, options: [{ id: 'choice', label: 'Continue' }] });

/** Real adapter card lifecycle; only the SDK network needs to be supplied. */
function fixture() {
  let nextSend;
  const adapter = new FeishuAdapter({ appId: 'fixture', appSecret: 'fixture', transport: 'websocket' });
  const channel = {
    on() {}, async connect() {}, async disconnect() {}, getConnectionStatus() {},
    send() { return new Promise(resolve => { nextSend = resolve; }); },
    async updateCard() {}, async recallMessage() {},
  };
  adapter.channel = channel;
  return { adapter, channel, send: (messageId) => nextSend({ messageId }) };
}

test('abort releases a choice while the original card request is pending', async t => {
  const { adapter, channel, send } = fixture();
  t.after(() => {
    for(const entry of adapter['pendingChoices'].values()) clearTimeout(entry.timer);
    for(const timer of adapter['staleTimers'] ?? []) clearTimeout(timer);
    adapter['pendingChoices'].clear();
  });
  const controller = new AbortController();
  const first = adapter.promptChoice(target, prompt('First'), undefined, controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  assert.deepEqual(await Promise.race([first, new Promise(resolve => setTimeout(() => resolve('send still holds abort'), 50))]), { choice: undefined, messageId: '' });
  assert.equal(adapter['pendingChoices'].size, 0);
  send('om_late');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adapter['pendingChoices'].size, 0, 'a late send must not install choices after abort');
  assert.equal(channel.send !== undefined, true);
});

test('the old choice listener cannot release the next prompt on the same card', async t => {
  const { adapter, channel, send } = fixture();
  let fresh = new AbortController();
  t.after(() => {
    for(const entry of adapter['pendingChoices'].values()) clearTimeout(entry.timer);
    for(const timer of adapter['staleTimers'] ?? []) clearTimeout(timer);
    adapter['pendingChoices'].clear();
  });
  const first = adapter.promptChoice(target, prompt('First'), undefined, fresh.signal);
  await new Promise(resolve => setImmediate(resolve));
  send('om_reused');
  await new Promise(resolve => setImmediate(resolve));
  const old = adapter['pendingChoices'].get('om_reused');
  assert.ok(old !== undefined);
  fresh.abort();
  await Promise.race([first, new Promise(resolve => setTimeout(resolve, 30))]);
  channel.send = async () => ({ messageId: 'om_reused' });
  const next = adapter.promptChoice(target, prompt('Second'), undefined, new AbortController().signal);
  await new Promise(resolve => setImmediate(resolve));
  const latest = adapter['pendingChoices'].get('om_reused');
  assert.ok(latest !== undefined);
  assert.notEqual(latest.resolve, old.resolve);
  old.resolve('prior');
  assert.equal(adapter['pendingChoices'].get('om_reused'), latest, 'late old callback bypassed this prompt');
});
