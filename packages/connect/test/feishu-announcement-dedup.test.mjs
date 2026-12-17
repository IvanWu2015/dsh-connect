import test from 'node:test';
import assert from 'node:assert/strict';
import { InboundDedup } from '../lib/dedup.js';

test('Feishu announcement keeps its native message id across redelivery', {timeout:4500}, async t=>{
  const {FeishuAdapter}=await import('../lib/channels/feishu/adapter.js');
  const adapter=new FeishuAdapter({appId:'fixture',appSecret:'fixture',transport:'websocket',requireMention:false});
  const handlers={},incoming=[];let sends=0;
  adapter.channel={on(kind,handler){handlers[kind]=handler;},async connect(){},async disconnect(){},async send(){sends++;return{messageId:'om_bot'};},async stream(){sends++;return{messageId:'om_stream'};},async updateCard(){}};
  const dedup=new InboundDedup();
  // This is the exact handler wiring used by ConnectService.registerAdapter.
  adapter.onInbound(msg=>{if(!dedup.isDuplicate(msg.channel,msg.chatKey,msg.replyRef))incoming.push(msg);});
  await adapter.start(); t.after(()=>adapter.stop());
  const event=messageId=>({messageId,chatId:'oc_group',chatType:'group',senderId:'ou_sender',content:'announcement',messageType:'text'});
  handlers.message(event('om_announcement'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(incoming.length,1);
  const deliveredRef=incoming[0].replyRef;
  assert.notEqual(deliveredRef,undefined,'the replay had no key for the core duplicate guard');
  assert.equal(sends,0,'message fixture should not trigger outbound requests');
  handlers.message(event('om_announcement'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(incoming.length,1,'a re-delivered message with the same native id was queued twice');
  handlers.message(event('om_next'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(incoming.length,2,'a new distinct message must not be collapsed into the prior one');
  assert.equal(incoming[1].replyRef!==deliveredRef,true,'the second event must use its own identity');
});
