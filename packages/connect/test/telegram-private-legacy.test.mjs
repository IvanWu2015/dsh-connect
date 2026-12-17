import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TelegramAdapter } from '../lib/channels/telegram/index.js';

test('legacy private-chat prompts keep owner isolation without a senderKey', async t => {
  const adapter=new TelegramAdapter({botToken:'test-only',isAllowed:(_channel,_chat,user)=>user==='7'}),calls=[];
  let next=100;
  adapter.client.call=async(name,body)=>{const response=name==='sendMessage'?{message_id:++next}:true;calls.push({name,body,response});return response;};
  t.after(()=>adapter.stop());
  const target={chatKey:'42',chatType:'p2p'},question={title:'Pick',options:[{id:'allow',label:'Allow'},{id:'deny',label:'Deny'}]};
  const first=adapter.promptChoice(target,question),second=adapter.promptChoice(target,{title:'Another',options:[{id:'yes',label:'Yes'}]});
  await new Promise(r=>setTimeout(r,5));
  const sends=calls.filter(c=>c.name==='sendMessage');
  assert.equal(sends.length,2);
  const old=sends.find(c=>c.body.text==='<b>Pick</b>'), fresh=sends.find(c=>c.body.text==='<b>Another</b>');
  const oldReplies=[];const original=adapter.client.answerCallbackQuery;
  adapter.client.answerCallbackQuery=async(...args)=>{oldReplies.push(args[1]);return original(...args);};
  await adapter.handleUpdate({update_id:1,callback_query:{id:'foreign',from:{id:999},data:fresh.body.reply_markup.inline_keyboard[0][0].callback_data,message:{chat:{id:42,type:'private'},message_id:fresh.response.message_id}}});
  // Sending a newer menu in this private chat retires the previous menu; only
  // the fresh card's two options remain candidates, including after hostility.
  assert.ok(adapter.pendingChoices.size > 0 && adapter.pendingChoices.size <= 2,'the untrusted tap must not retire the active menu');
  await adapter.handleUpdate({update_id:2,callback_query:{id:'retarget',from:{id:999},data:old.body.reply_markup.inline_keyboard[0][0].callback_data,message:{chat:{id:42,type:'group'},message_id:old.response.message_id}}});
  await adapter.handleUpdate({update_id:3,callback_query:{id:'missing',data:old.body.reply_markup.inline_keyboard[0][0].callback_data,message:{chat:{id:42,type:'private'},message_id:old.response.message_id}}});
  assert.deepEqual(oldReplies,[adapter.t.choiceExpired,adapter.t.choiceExpired,adapter.t.choiceExpired]);
  const waiting = adapter.pendingChoices.size;
  assert.ok(waiting > 0 && waiting <= 2,'wrong user, missing user, and a group redirection must not retire the active menu');
  await adapter.handleUpdate({update_id:4,callback_query:{id:'legitimate',from:{id:7},data:fresh.body.reply_markup.inline_keyboard[0][0].callback_data,message:{chat:{id:42,type:'private'},message_id:fresh.response.message_id}}});
  assert.equal((await Promise.race([second,new Promise((_,reject)=>setTimeout(()=>reject(Error('prompt not settled')),300))])).choice,'yes');
  assert.equal(adapter.pendingChoices.size,0,'retire drops both keys of the active card; a superseded menu must not remain');
  void first.catch(()=>undefined);
});
