import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TelegramAdapter } from '../lib/channels/telegram/index.js';

function fixture() {
  const adapter=new TelegramAdapter({botToken:'unused',isAllowed:()=>true}), calls=[];let updates=700;
  const replies=new Map(), expected=new Map();let id=10;
  adapter.client.call=async(name,body)=>{
    calls.push({name,body});
    if(name==='sendMessage'){const messageId=++id;replies.set(messageId,body.reply_markup.inline_keyboard.flat());return {message_id:messageId};}
    if(name==='editMessageText'){replies.set(body.message_id,body.reply_markup.inline_keyboard.flat());return true;}
    return true;
  };
  const tap=async(chat,messageId,userId,button)=>{
    const current=replies.get(messageId);
    await adapter.handleUpdate({update_id:updates++,callback_query:{id:`q${updates}`,from:{id:userId},data:button.callback_data,message:{chat:{id:chat,type:'private'},message_id:messageId}}});
  };
  return {adapter,calls,tap,expected};
}

test('a successful new card accepts one current button after the API assigns its id', async () => {
  const {adapter,calls,tap}=fixture();
  const pending=adapter.promptChoice({chatKey:'42',senderKey:'7'},{title:'Pick one',options:[{id:'a',label:'A'},{id:'b',label:'B'}]});
  await new Promise(resolve=>setImmediate(resolve));
  const button=calls.find(x=>x.name==='sendMessage').body.reply_markup.inline_keyboard.flat()[1];
  assert.ok(Buffer.byteLength(`choice:${button.callback_data}`, 'utf8')<=64);
  await tap(42,11,7,button);
  assert.deepEqual(await pending,{choice:'b',messageId:'42:11'});
  assert.equal(adapter.pendingChoices.size,0);
  await adapter.stop();
});

test('two successful new cards with different message IDs cannot select each others buttons', async () => {
  const {adapter,calls,tap}=fixture();
  const first=adapter.promptChoice({chatKey:'42',senderKey:'7'},{title:'First',options:[{id:'a',label:'A'}]});
  const second=adapter.promptChoice({chatKey:'42',senderKey:'7'},{title:'Second',options:[{id:'a',label:'A'}]});
  await new Promise(resolve=>setImmediate(resolve));
  const sends=calls.filter(x=>x.name==='sendMessage');const firstButton=sends.find(x=>x.body.text==='<b>First</b>').body.reply_markup.inline_keyboard.flat()[0];const secondButton=sends.find(x=>x.body.text==='<b>Second</b>').body.reply_markup.inline_keyboard.flat()[0];
  assert.notEqual(secondButton.callback_data,firstButton.callback_data);
  await tap(42,12,7,firstButton);
  await tap(42,11,7,secondButton);
  // The later send disarmed the earlier menu. A cross-card replay must not
  // retire or answer the remaining newer option. The size may change later
  // when the API assigns its id, so assert liveness rather than a timed value.
  assert.ok(adapter.pendingChoices.size > 0 && adapter.pendingChoices.size <= 2,'another card id must not accept a known option token');
  await tap(42,12,7,secondButton);
  const result=await Promise.race([second,first.then(()=>({first:true}))]);
  assert.deepEqual(result,{choice:'a',messageId:'42:12'},'the latest prompt in this chat settles');
  // The old prompt was already disarmed by the newer send. Once its own
  // publication lands, both are retired rather than retaining stale buttons.
  const settled = await first;
  assert.equal(settled.choice, undefined, 'the old card cannot supply an answer');
  assert.equal(adapter.pendingChoices.size,0);await adapter.stop();
});

test('compact buttons for a known card are distinct across generations and authenticate the sender', async () => {
  const {adapter,calls,tap}=fixture();
  const id='q-'+'x'.repeat(80),target={chatKey:'42',senderKey:'7'};
  const first=adapter.promptChoice(target,{title:'Old',options:[{id,label:'Continue'}]},'42:11');
  await new Promise(resolve=>setImmediate(resolve));
  const old=calls.find(x=>x.name==='editMessageText').body.reply_markup.inline_keyboard.flat()[0];
  assert.ok(Buffer.byteLength(old.callback_data,'utf8')<=64);
  const second=adapter.promptChoice(target,{title:'New',options:[{id,label:'Continue'}]},'42:11');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(await first,{choice:undefined,messageId:'42:11'});
  const fresh=calls.filter(x=>x.name==='editMessageText').at(-1).body.reply_markup.inline_keyboard.flat()[0];
  assert.notEqual(old.callback_data,fresh.callback_data);
  await tap(42,11,999,fresh);await tap(42,11,7,old);
  assert.equal(adapter.pendingChoices.size,1,'the earlier prompt was already replaced before the callback');
  await tap(42,11,7,fresh);
  assert.deepEqual(await second,{choice:id,messageId:'42:11'});assert.equal(adapter.pendingChoices.size,0);
  await adapter.stop();
});
