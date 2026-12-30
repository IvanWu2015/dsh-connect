import {test} from 'node:test';
import assert from 'node:assert/strict';
import {FeishuAdapter} from '../lib/channels/feishu/adapter.js';

test('Feishu rechecks the current channel allowlist before accepting a live card tap', async () => {
  const allowed = new Set(['ou_owner']);
  const adapter = new FeishuAdapter({appId:'test',appSecret:'test',transport:'websocket'}, undefined,
    (_channel, _chat, sender) => allowed.has(sender));
  const handlers = {};
  adapter.channel = {
    on(kind, fn) { handlers[kind] = fn; },
    async connect() {}, async disconnect() {}, async updateCard() {},
    async send() { return {messageId:'om_live'}; },
  };
  await adapter.start();
  try {
    const choice = adapter.promptChoice({chatKey:'oc_chat',chatType:'group',senderKey:'ou_owner'},
      {title:'Approve',options:[{id:'approval:allow',label:'Allow'},{id:'approval:reject',label:'Reject'}]},
      undefined,undefined,undefined,{senderKey:'ou_owner'});
    await new Promise(resolve => setImmediate(resolve));
    // The member is kicked while the card is still visible and owned.
    allowed.delete('ou_owner');
    handlers.cardAction({chatId:'oc_chat',messageId:'om_live',operator:{openId:'ou_owner'},action:{tag:'button',value:{choice:'approval:allow'}}});
    let settled = false;
    void choice.then(() => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled,false,'a revoked member resolved a live approval card');
    assert.equal(adapter.pendingChoices.size,1);
  } finally {
    await adapter.stop();
    for (const timer of adapter['staleTimers']) clearTimeout(timer);
  }
});

test('Feishu prompt stays live through a foreign or operator-less button callback', async () => {
  const adapter = new FeishuAdapter({appId:'test',appSecret:'test',transport:'websocket'});
  const handlers = {}, sent = [];
  adapter.channel = {
    on(kind, fn) { handlers[kind] = fn; },
    async connect() {}, async disconnect() {}, async updateCard() {},
    async send(chat, payload) { sent.push({chat,payload}); return {messageId:'om_owned'}; },
  };
  await adapter.start();
  try {
    const choice = adapter.promptChoice({chatKey:'oc_chat',chatType:'p2p'},
      {title:'Approve',options:[{id:'approval:allow',label:'Allow'},{id:'approval:reject',label:'Reject'}]},
      undefined,undefined,undefined,{senderKey:'ou_owner'});
    await new Promise(resolve => setImmediate(resolve));
    const card = 'om_owned';
    handlers.cardAction({chatId:'oc_chat',messageId:card,operator:{openId:'ou_intruder'},action:{tag:'button',value:{choice:'approval:allow'}}});
    handlers.cardAction({chatId:'oc_chat',messageId:card,action:{tag:'button',value:{choice:'approval:allow'}}});
    let settled = false;
    void choice.then(() => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled,false,'a colleague and an unidentified operator must not decide a scoped approval');
    assert.equal(adapter.pendingChoices.size,1,'rejected callbacks must not remove the active entry');
    handlers.cardAction({chatId:'oc_chat',messageId:card,operator:{openId:'ou_owner'},action:{tag:'button',value:{choice:'approval:reject'}}});
    assert.deepEqual(await choice,{choice:'approval:reject',messageId:card});
  } finally {
    // This test intentionally leaves the prompt unresolved; no network/server
    // connection is started by the test channel.
    await adapter.stop();
    for (const timer of adapter['staleTimers']) clearTimeout(timer);
  }
});
