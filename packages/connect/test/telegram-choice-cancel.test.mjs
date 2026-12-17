import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramAdapter } from '../lib/channels/telegram/index.js';

async function setup(t) {
  const adapter = new TelegramAdapter({ botToken: 'fixture', isAllowed: () => true });
  const controller = new AbortController(), presented = [], calls = [];
  const original = adapter.client.call.bind(adapter.client);
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  let release;
  const edited = new Promise(resolve => { release = resolve; });
  t.after(async () => { controller.abort(); await adapter.stop().catch(() => undefined); });
  adapter.client.call = async (method, body, opts) => {
    calls.push(method);
    if (method === 'editMessageText') { entered(); return edited; }
    if (method === 'sendMessage' || method === 'answerCallbackQuery') return true;
    return original(method, body, opts);
  };
  const pending = adapter.promptChoice({ chatKey:'42', chatType:'p2p', senderKey:'7' }, { title:'Choose', options:[{id:'a',label:'A'},{id:'b',label:'B'}] }, '42:9', controller.signal, id => { presented.push(id); });
  await started;
  return { adapter, controller, presented, calls, pending, release };
}

test('an interrupted Telegram edit settles without waiting for its network response', async t => {
  const { adapter, controller, presented, calls, pending, release } = await setup(t);
  controller.abort();
  let timer;
  const outcome = await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve('pending'), 280); })]);
  clearTimeout(timer);
  await adapter.stop();
  assert.notEqual(outcome, 'pending', 'the interrupted edit remains waiting on the remote response');
  assert.equal(outcome.choice, undefined);
  assert.deepEqual(calls, ['editMessageText']);
  assert.deepEqual(presented, []);
  // A late remote success must not attach listeners or present a retired card.
  release(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adapter.pendingChoices.size, 0);
});

test('a late failed Telegram edit after cancellation does not become an unhandled rejection', async t => {
  const { controller, pending, release } = await setup(t);
  let unhandled = 0;
  const listener = () => { unhandled++; };
  process.on('unhandledRejection', listener);
  t.after(() => { process.off('unhandledRejection', listener); });
  controller.abort();
  assert.equal((await pending).choice, undefined);
  release(Promise.reject(new Error('remote update failed after cancel')));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(unhandled, 0);
});
