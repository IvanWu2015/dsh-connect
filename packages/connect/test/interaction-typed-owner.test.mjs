import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InteractionBridge, BindingStore, resolveConnectConfig } from '../lib/index.js';

const wait = () => new Promise(resolve => setTimeout(resolve, 0));
async function interaction(t) {
  const listeners = new Map(), disposers = [];
  const ctx = { get() {}, effect(fn) { const d = fn(); disposers.push(d); return d; }, on(name, fn) { listeners.set(name, fn); return () => {}; } };
  if (t) t.after(() => { for (const d of disposers.splice(0)) d?.(); });
  const bindings = new BindingStore(mkdtempSync(join(tmpdir(), 'dsh-typed-owner-')));
  bindings.put({ channel:'telegram', chatKey:'42', chatType:'group', sessionId:'session', ownerKey:'ou_original', createdAt:1, lastActiveAt:2, sessions:[] });
  const adapter = {
    id:'telegram', async start() {}, async stop() {}, onInbound() {}, async sendText() {}, async sendCard() {}, async streamText() {},
    taps: [],
    stop() { for (const tap of this.taps.splice(0)) tap({ choice: undefined, messageId: 'card-1' }); },
    async closeMenu() {}, promptChoice(target, prompt, update, signal, onPresented, context) {
      onPresented?.('card-1');
      if (context?.senderKey) adapter.owners.push(context.senderKey);
      return new Promise(resolve => {
        const finish = result => resolve(result);
        adapter.taps.push(finish);
        signal.addEventListener('abort', () => finish({ choice: undefined, messageId: 'card-1' }));
      });
    }, owners: [],
  };
  const bridge = new InteractionBridge(ctx, new Map([[adapter.id, adapter]]), bindings, resolveConnectConfig({}), () => true, () => 'session');
  const request = { agent: { id: 'session' }, questions: [{ id:'q', question:'Choose', options:[{label:'A'},{label:'B'}] }] };
  const pending = listeners.get('user-questions/request')(request, () => Promise.resolve('fallback'));
  await wait();
  return { bridge, adapter, pending, request, bindings, ctx, listeners };
}

test('another chat member cannot answer a question only its original owner was admitted for', async t => {
  const { bridge, pending } = await interaction(t);
  assert.equal(bridge.pendingFor('42'), true);
  assert.equal(bridge.answerText('42', 'A', 'session', 'someone_else'), false, 'a different authorized group sender recorded the answer');
  assert.equal(bridge.answerText('42', 'A', 'session', 'ou_original'), true, 'the scoped recipient could not answer');
  const result = await pending;
  assert.deepEqual(result.answers, [{ id:'q', selected:['A'] }]);
});

test('a later chat owner cannot replace the owner captured when the question was shown', async t => {
  const { bridge, bindings, pending } = await interaction(t);
  const current = bindings.get('telegram', '42');
  bindings.put({ ...current, ownerKey:'ou_later' });
  assert.equal(bindings.get('telegram', '42').sessionId, 'session', 'precondition: the same session now shows a different chat owner');
  assert.equal(bridge.answerText('42', 'B', 'session', 'ou_later'), false, 'a new chat session owner overwrote the original answer');
  assert.equal(bridge.answerText('42', 'A', 'session', 'ou_original'), true);
  assert.deepEqual((await pending).answers, [{ id:'q', selected:['A'] }]);
});

test('an approval keeps the owner chosen when it is presented even after subsequent chat activity', async t => {
  const { adapter, bindings, ctx, listeners } = await interaction(t);
  const requested = listeners.get('approval/request')({ agent: { id: 'session' }, toolName: 'tool' }, () => Promise.resolve('fallback'));
  await wait();
  assert.equal(adapter.owners.at(-1), 'ou_original');
  bindings.put({ ...bindings.get('telegram', '42'), ownerKey: 'ou_later' });
  const second = adapter.taps.shift();
  if (second === undefined) { adapter.stop(); return; }
  second({ choice: 'approval:allow', messageId: 'card-new' });
  const outcome = await Promise.race([requested, wait().then(() => 'pending')]);
  adapter.stop();
  if (outcome === 'allowed-once') assert.fail('approval was granted following a new session owner, not the originally addressed one');
});
