import test from 'node:test';
import assert from 'node:assert/strict';
import { DingtalkStreamAdapter } from '../lib/channels/dingtalk/adapter.js';

const group = (arrival, senderStaffId = 'employee_1') => ({ conversationId: 'oc_demo', conversationType: '2', isInAtList: true, senderStaffId, msgType: 'text', text: { content: arrival } });
const choose = () => ({ title: 'Choose', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] });
async function fixture(t) {
  const adapter = new DingtalkStreamAdapter({ clientId: 'fixture', clientSecret: 'fixture' });
  const delivered = [], replies = [], sent = [];
  adapter.client.onInbound = () => {};
  adapter.client.sendReply = async (_target, body) => { sent.push(body); };
  adapter.onInbound(msg => {
    delivered.push(msg);
    if (msg.text === 'ask') replies.push(adapter.promptChoice({ chatKey: msg.chatKey, chatType: msg.chatType, replyRef: 'om_question' }, choose()));
  });
  t.after(async () => { await adapter.stop(); });
  return { adapter, delivered, replies, sent };
}
test('an owner menu still accepts a numeric answer from its owner', async t => {
  const { adapter, delivered, replies, sent } = await fixture(t);
  await adapter.dispatch(group('ask', 'employee_1'));
  assert.ok(sent.length === 1, 'the endpoint command sent no question');
  const received = sent.join(' ');
  assert.ok(received.includes('Yes') && received.includes('No'), 'the numbered options were not delivered');
  await adapter.dispatch(group('1', 'employee_1'));
  const result = await Promise.race([replies[0].then(answer => ({answer})), new Promise(resolve => setTimeout(() => resolve({answer:{choice:'still waiting'}}), 120))]);
  assert.equal(result.answer.choice, 'yes', 'the owner answer was not returned');
  assert.deepEqual(delivered.map(msg => msg.senderKey), ['employee_1']);
});
test('a different group member number must not silently answer the owner question', async t => {
  const { adapter, delivered, replies, sent } = await fixture(t);
  await adapter.dispatch(group('ask', 'employee_1'));
  assert.ok(sent.length === 1, 'an endpoint question never reached the text client');
  assert.equal(adapter.menus.pendingMenus.size, 1, 'the question is not waiting for an answer');
  await adapter.dispatch(group('1', 'employee_2'));
  assert.equal(adapter.menus.pendingMenus.size, 1, 'an outsider consumed the owner menu');
  const result = await Promise.race([replies[0].then(answer => ({answer})), new Promise(resolve => setTimeout(() => resolve({answer:{choice:'still waiting'}}), 100))]);
  assert.equal(result.answer.choice, 'still waiting', 'an outsider selected an answer');
  assert.deepEqual(delivered.map(msg => msg.senderKey), ['employee_1', 'employee_2']);
});
