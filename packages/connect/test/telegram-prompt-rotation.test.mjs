import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TelegramAdapter } from '../lib/channels/telegram/index.js';

test('a re-emitted card rejects old buttons while allowing the new prompt to settle', async () => {
  const adapter=new TelegramAdapter({botToken:'unused',isAllowed:(_,_chat,user)=>user==='7'});
  const calls=[];let update=700;
  adapter.client.call=async (name,body)=>{calls.push({name,body});if(name==='sendMessage')return {message_id:700};return true;};
  const target={chatKey:'42',chatType:'p2p',senderKey:'7'};
  const choice={title:'Approve',options:[{id:'allow',label:'Allow'},{id:'deny',label:'Deny'}]};
  const ctx={id:'42:700',senderKey:'7'};
  const first=adapter.promptChoice(target,choice,'42:700',undefined,undefined,ctx);
  await new Promise(resolve=>setImmediate(resolve));
  const second=adapter.promptChoice(target,choice,'42:700',undefined,undefined,ctx);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(await first,{choice:undefined,messageId:'42:700'});
  const edits=calls.filter(x=>x.name==='editMessageText');
  const old=edits[0].body.reply_markup.inline_keyboard.flat()[0].callback_data;
  const buttons=edits.at(-1).body.reply_markup.inline_keyboard.flat();
  assert.notEqual(old,buttons[0].callback_data);
  const query=data=>adapter.handleUpdate({update_id:update++,callback_query:{id:'q'+update,from:{id:7},data,message:{chat:{id:42,type:'private'},message_id:700}}});
  await query(old);
  await Promise.resolve();await Promise.resolve();
  assert.equal(adapter.pendingChoices.size,2,'old generation must not retire a current prompt');
  const winner=second.then(result=>({result}),()=>({failed:true}));
  await query(buttons[1].callback_data);
  await Promise.resolve();await Promise.resolve();
  assert.deepEqual(await winner,{result:{choice:'deny',messageId:'42:700'}});
  assert.equal(adapter.pendingChoices.size,0);
  assert.deepEqual(calls.filter(x=>x.name==='answerCallbackQuery').map(x=>x.body.callback_query_id),['q701','q702']);
  await adapter.stop();
});

test('a re-emitted prompt has an identifiable active button in a separate chat', async () => {
  const adapter=new TelegramAdapter({botToken:'unused'});const calls=[];
  adapter.client.call=async(name,body)=>{calls.push({name,body});if(name==='sendMessage')return {message_id:701};return true;};
  const first=adapter.promptChoice({chatKey:'42',senderKey:'7'},{title:'Old',options:[{id:'yes',label:'Yes'}]},'42:701');
  await new Promise(resolve=>setImmediate(resolve));
  const second=adapter.promptChoice({chatKey:'42',senderKey:'7'},{title:'New',options:[{id:'yes',label:'Yes'}]},'42:701');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(await first,{choice:undefined,messageId:'42:701'});
  const button=calls.filter(x=>x.name==='editMessageText').at(-1).body.reply_markup.inline_keyboard.flat()[0];
  const answer=adapter.handleUpdate({update_id:901,callback_query:{id:'yes',from:{id:7},data:button.callback_data,message:{chat:{id:42,type:'private'},message_id:701}}});
  assert.deepEqual(await second,{choice:'yes',messageId:'42:701'},'the current buttons in a known message are selectable without another card being involved');
  assert.equal(adapter.pendingChoices.size,0);
  await answer;await adapter.stop();
});
