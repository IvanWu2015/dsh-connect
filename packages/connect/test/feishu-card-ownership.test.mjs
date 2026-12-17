import test from 'node:test';
import assert from 'node:assert/strict';
import { FeishuAdapter } from '../lib/channels/feishu/index.js';

function fixture() {
  const adapter = new FeishuAdapter({ appId: 'fixture', appSecret: 'fixture', transport: 'websocket' }, undefined, (_, chat, sender) => chat === 'oc_owner' && sender === 'ou_owner');
  const handlers = {}, sent = [];
  adapter.channel = {
    on(name, handler) {handlers[name] = handler;}, async connect() {}, async disconnect() {}, async updateCard() {},
    async send(chat, payload) { sent.push(chat); return { messageId: 'om_card' }; },
  };
  return { adapter, handlers, sent };
}
const prompt = { title: 'Approve', options: [{ id: 'approval:allow', label: 'Allow' }] };
const tap = (handlers, chatId, openId, choice = 'approval:allow') => handlers.cardAction({ chatId, messageId: 'om_card', operator: { openId }, action: { tag: 'button', value: { choice } } });

test('a foreign chat cannot revive an owned prompt or close it with a stale notice', async t => {
  const { adapter, handlers, sent } = fixture();
  const controller = new AbortController();
  await adapter.start();
  const choice = adapter.promptChoice({ chatKey: 'oc_owner', chatType: 'p2p' }, prompt, undefined, controller.signal, undefined, { senderKey: 'ou_owner' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1);
  let reviveCalls = 0;
  adapter.representForChat = () => { reviveCalls++; return true; };
  tap(handlers, 'oc_attacker', 'ou_owner', 'revive');
  tap(handlers, 'oc_attacker', 'ou_owner', 'unknown');
  assert.equal(reviveCalls, 0, 'another chat must not ask owned chat to repaint');
  assert.equal(sent.length, 1, 'another chat must not receive an unsolicited bot notice');
  assert.ok(adapter['pendingChoices'].has('om_card'));
  await adapter.stop();
  assert.deepEqual(await choice, { choice: undefined, messageId: 'om_card' }, 'shutdown retires the pending prompt');
  adapter.representForChat = () => false;
  sent.length = 0;
  tap(handlers, 'oc_attacker', 'ou_owner', 'revive');
  tap(handlers, 'oc_attacker', 'ou_owner', 'unknown');
  assert.equal(sent.length, 0, 'inactive or forgotten scoped card cannot trigger chat notices from a foreign chat');
});
