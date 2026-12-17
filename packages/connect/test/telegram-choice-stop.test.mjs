import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramAdapter } from '../lib/channels/telegram/adapter.js';

test('Telegram stop settles a presented choice and ignores a later tap', async () => {
  const adapter = new TelegramAdapter({botToken:'test-only'});
  const calls=[], presented=[];
  adapter.client.call=async method=>{
    calls.push(method);
    if(method==='sendMessage')return{message_id:61};
    if(method==='answerCallbackQuery'||method==='editMessageText')return true;
    throw new Error('unexpected API call '+method);
  };
  const pending=adapter.promptChoice({chatKey:'42',chatType:'p2p',senderKey:'7'},{title:'Continue?',options:[{id:'go',label:'Go'},{id:'cancel',label:'Cancel'}]},undefined,undefined,id=>presented.push(id));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(presented,['42:61'],'precondition: choice buttons were sent');
  assert.equal(adapter.pendingChoices.size,2,'precondition: options waited for a tap');
  for(const entry of adapter.pendingChoices.values()){
    clearTimeout(entry.timer);
    const expiry=setTimeout(()=>{},60_000);
    expiry.unref?.();
    entry.timer=expiry;
  }
  await adapter.stop();
  const settled = await Promise.race([pending, new Promise(resolve => setImmediate(() => resolve('pending')))]);
  assert.deepEqual(settled,{choice:undefined,messageId:'42:61'},
    'stop must settle an outstanding choice without waiting for its expiry timer');
  assert.equal(adapter.pendingChoices.size,0,'stop must retire every outstanding option');
  assert.deepEqual(calls,['sendMessage'],'cancelling locally must not generate UI mutations');
  adapter.client.call=async method=>{calls.push(method);return method==='answerCallbackQuery'?true:{message_id:62};};
  await adapter.handleCallbackQuery({id:'late-button',data:'choice:go',from:{id:7},message:{message_id:61,chat:{id:42,type:'private'}}});
  assert.deepEqual(calls,['sendMessage','answerCallbackQuery'],'late tap must only acknowledge expiry, not create a menu');
  assert.equal(adapter.pendingChoices.size,0);
});
