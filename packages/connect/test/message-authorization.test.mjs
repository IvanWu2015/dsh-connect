import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TelegramAdapter } from '../lib/channels/telegram/index.js';

let nextUpdateId = 1;
async function feed(adapter, update) { return adapter.handleUpdate({ update_id: nextUpdateId++, ...update }); }
function tap(data, from, messageId = 701, chat = 42) {
  return { callback_query: { id: `cb-${from}-${data}`, from: { id: from }, data, message: { chat: { id: chat, type: 'private' }, message_id: messageId } } };
}
const deadline = (promise) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('prompt did not settle')), 500).unref())]);

test('Telegram callbacks cannot choose another user or settle a retired interaction', { timeout: 4000 }, async t => {
  const adapter = new TelegramAdapter({ botToken: 'test-only',isAllowed: (_channel, _chat, sender) => sender === '7' });
  const calls = [];
  adapter.client.call = async (method, body) => {
    calls.push({ method, body });
    if (method === 'sendMessage') return { message_id: 701 };
    return true;
  };
  t.after(()=>adapter.stop());
  const first = adapter.promptChoice({ chatKey: '42', chatType: 'p2p', senderKey: '7' }, { title: 'confirm', options: [{ id: 'allow', label: 'allow' }, { id: 'deny', label: 'deny' }] });
  await new Promise(resolve => setImmediate(resolve));
  const buttons = calls[0].body.reply_markup.inline_keyboard.flat();
  const allow = buttons.find(b => b.text === 'allow').callback_data;
  const deny = buttons.find(b => b.text === 'deny').callback_data;
  const p=first;
  await feed(adapter, tap(allow, 999));
  const initialSize=adapter.pendingChoices.size;
  assert.equal(initialSize,2,'one slot for each option');
  await feed(adapter, tap(allow, 999));
  assert.equal(adapter.pendingChoices.size,initialSize,'unauthorized callback must not retire the prompt');
  await feed(adapter, tap(deny, 7));
  assert.equal((await deadline(p)).choice, 'deny');
  const retired = adapter.promptChoice({ chatKey: '42', chatType: 'p2p', senderKey: '7' }, { title: 'second', options: [{ id: 'a', label: 'allow' }] }, '42:701');
  await new Promise(resolve => setImmediate(resolve));
  const next = calls.at(-1).body.reply_markup.inline_keyboard.flat()[0].callback_data;
  assert.notEqual(next,allow,'this step must be a changed keyboard');
  const oldAnswer=adapter.client.answerCallbackQuery;
  const acknowledgements=[];adapter.client.answerCallbackQuery=async(...args)=>{acknowledgements.push(args);return oldAnswer(...args);};
  await feed(adapter, tap(allow, 7));
  assert.equal(acknowledgements.at(-1)[1],adapter.t.choiceExpired,'the previous prompt’s active token is expired');
  assert.equal(adapter.pendingChoices.size,1,'the untouched second choice must not retire on an old prompt');
  await feed(adapter, tap(next, 7));
  assert.equal((await deadline(retired)).choice, 'a');
});

test('Telegram attachment authorization precedes file download', { timeout: 4000 }, async t => {
  const adapter = new TelegramAdapter({ botToken: 'test-only', requireMention: false, isAllowed: (_channel, _chat, user) => user === '7' });
  t.after(()=>adapter.stop());
  const downloads = [];
  adapter.client.downloadFileToTemp = async (id) => { downloads.push(id); return { path: '/tmp/fake', kind: 'file' }; };
  const updates = [];
  adapter.onInbound(msg => updates.push(msg));
  await feed(adapter, { message: { message_id: 1, chat: { id: -22, type: 'group' }, from: { id: 99 }, caption: 'look', photo: [{ file_id: 'forbidden', file_unique_id: '1' }] } });
  assert.deepEqual(downloads, []);
  assert.deepEqual(updates, []);
  await feed(adapter, { message: { message_id: 2, chat: { id: -22, type: 'group' }, from: { id: 7 }, caption: 'look', photo: [{ file_id: 'allowed', file_unique_id: '2' }] } });
  assert.deepEqual(downloads, ['allowed']);
  assert.equal(updates.length, 1);
});

test('Telegram explicit confirmation callbacks are not discarded and closing removes the keyboard', { timeout: 4000 }, async t => {
  const adapter = new TelegramAdapter({ botToken: 'test-only',isAllowed: (_channel, _chat, sender) => sender === '7' });
  t.after(()=>adapter.stop());
  const calls = [];
  let nextId = 10;
  adapter.client.call = async (method, body) => {
    calls.push({ method, body });
    if (method === 'sendMessage') return { message_id: nextId++ };
    return true;
  };
  const confirm = adapter.promptChoice({ chatKey: '42', chatType: 'p2p', senderKey: '7' }, { title: 'confirm', options: [{ id: 'confirm:yes', label: 'Yes' }, { id: 'confirm:no', label: 'No' }] }, undefined, undefined, undefined, { id: 'workflow-unique' });
  await new Promise(resolve => setImmediate(resolve));
  const buttons = calls[0].body.reply_markup.inline_keyboard.flat();
  const encoded = buttons.find(b => b.text === 'Yes').callback_data;
  assert.equal(encoded, 'choice:confirm:yes');
  await feed(adapter,tap(encoded, 7, 10));
  assert.equal((await deadline(confirm)).choice, 'confirm:yes');
  await adapter.closeMenu('42:10', 'closed');
  const edit = calls.find(x => x.method === 'editMessageText');
  assert.deepEqual(edit.body.reply_markup?.inline_keyboard ?? [], []);
});

test('Telegram callback token fits API budget and a fresh card cannot be confirmed with a retired token', { timeout: 4000 }, async t => {
  const adapter = new TelegramAdapter({ botToken: 'test-only',isAllowed: (_channel, _chat, sender) => sender === '7' });
  t.after(()=>adapter.stop());
  const sent = [];
  adapter.client.call = async (method, body) => {
    sent.push({ method, body });
    if (method === 'sendMessage') return { message_id: 1 };
    if (method === 'editMessageText' && sent.length === 1) throw new Error('not modified');
    return true;
  };
  const choice = adapter.promptChoice({ chatKey: '42', chatType: 'p2p', senderKey: '7' }, { title: 'first', options: [{ id: `q-${'x'.repeat(80)}`, label: 'continue' }] });
  await new Promise(resolve => setImmediate(resolve));
  const data = sent.filter(x => x.method === 'sendMessage').at(-1).body.reply_markup.inline_keyboard.flat()[0].callback_data;
  assert.ok(Buffer.byteLength(`choice:${data}`, 'utf8') <= 64);
  await feed(adapter, tap(data, 7, 1));
  assert.equal((await deadline(choice)).choice, `q-${'x'.repeat(80)}`);
  const resent = adapter.promptChoice({ chatKey: '42', chatType: 'p2p', senderKey: '7' }, { title: 'second', options: [{ id: 'allow', label: 'allow' }] }, '42:1');
  await new Promise(resolve => setImmediate(resolve));
  const fresh = sent.filter(x => x.method === 'editMessageText').at(-1).body.reply_markup.inline_keyboard.flat()[0].callback_data;
  const answer=adapter.client.answerCallbackQuery;let lastAnswer;
  adapter.client.answerCallbackQuery=async(...args)=>{lastAnswer=args;return answer(...args);};
  await feed(adapter, tap(data, 7, 1));
  assert.equal(lastAnswer[1],adapter.t.choiceExpired,'the token from the prior menu cannot be reused here');
  assert.equal(adapter.pendingChoices.size,1,'the old button does not settle or retire the active notice');
  // An equally retargeted fresh button succeeds without rejecting the live choice.
  assert.equal(await feed(adapter, tap(fresh, 7, 1)),undefined);
  assert.equal((await deadline(resent)).choice, 'allow');
  assert.equal((await deadline(resent)).choice, 'allow');
});
