import test from 'node:test';
import assert from 'node:assert/strict';
import {DingtalkStreamAdapter} from '../lib/channels/dingtalk/adapter.js';

const incoming = sender => ({ conversationId: 'cid-1', conversationType: '1', senderStaffId: sender, msgId: 'msg-1', msgType: 'text', text: { content: '1' } });
async function fixture(t, isChatAllowed) {
  const adapter = new DingtalkStreamAdapter({ clientId: 'fixture', clientSecret: 'fixture', isChatAllowed });
  const listeners = [], delivered = [], questions = [];
  let sent = 0;
  const noSocket = async () => {};
  adapter.client.onInbound = listener => { listeners.push(listener); };
  adapter.client.connect = noSocket;
  adapter.client.close = noSocket;
  adapter.client.sendReply = async () => { sent += 1; };
  adapter.onInbound(msg => {
    delivered.push(msg.senderKey);
    if (msg.text === 'ask') questions.push(adapter.promptChoice(
      { chatKey: msg.chatKey, chatType: msg.chatType, replyRef: 'msg-1' },
      { title: 'Continue?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] },
    ));
  });
  await adapter.start();
  assert.ok(listeners.length > 0, 'start did not register the SDK inbound callback');
  t.after(() => adapter.stop());
  const emit = (sender, content) => Promise.all(listeners.map(listener => listener({ ...incoming(sender), text: { content } })));
  return { adapter, emit, sent: () => sent, delivered, questions };
}
async function settleMenu(adapter, question) {
  for (let i = 0; i < 20 && adapter.menus.pendingMenus.size === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(adapter.menus.pendingMenus.size, 1, 'menu should be waiting after outbound send');
  let selected;
  void question.then(value => { selected = value; });
  return () => selected;
}

test('DingTalk stream rejects prohibited messages before they reach its handler', async t => {
  const { adapter, emit, sent, delivered } = await fixture(t, (channel, chat, sender) => channel === 'dingtalk' && chat === 'cid-1' && sender === 'owner');
  await emit('guest', 'hello');
  assert.deepEqual(delivered, [], 'a sender outside the configured allowlist reached the channel');
  await emit('owner', 'hello');
  assert.deepEqual(delivered, ['owner'], 'the allowlisted sender cannot start a turn');
  assert.equal(sent(), 0, 'a plain message must not be transmitted as a numbered menu');
  assert.equal(adapter.menus.pendingMenus.size, 0);
});

test('DingTalk stream rechecks the allowlist before consuming a pending owner menu', async t => {
  let allowed = 'owner';
  const { adapter, emit, sent, delivered, questions } = await fixture(t, (_channel, chat, sender) => chat === 'cid-1' && sender === allowed);
  await emit('owner', 'ask');
  assert.equal(sent(), 1, 'the question should be presented to the owner exactly once');
  const result = await settleMenu(adapter, questions[0]);
  allowed = undefined;
  await emit('owner', '1');
  assert.equal(result(), undefined, 'revoked owner answered the menu');
  assert.deepEqual(delivered, ['owner'], 'revoked owner started a new turn through the menu path');
  allowed = 'guest';
  await emit('guest', '1');
  assert.equal(result(), undefined, 'another allowed member answered the owner menu');
  assert.deepEqual(delivered, ['owner', 'guest'], 'allowing a sender for other chat activity must not transfer ownership');
  allowed = 'owner';
  await emit('owner', '1');
  assert.deepEqual(await questions[0], { choice: 'yes', messageId: 'cid-1:1' }, 'owner selection was lost after a denied attempt');
  assert.deepEqual(delivered, ['owner', 'guest'], 'choosing a menu answer must not trigger a new turn');
  assert.equal(sent(), 1, 'answering a text menu must not transmit it again');
});
