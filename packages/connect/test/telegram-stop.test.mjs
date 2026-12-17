import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TelegramAdapter } from '../lib/channels/telegram/index.js';

test('stopping a Telegram adapter retires its current selection and ignores a stale button', async () => {
  const adapter=new TelegramAdapter({botToken:'unused'}), calls=[];
  adapter.client.call=async(name,body)=>{calls.push({name,body});return name==='sendMessage'?{message_id:13}:true;};
  const choice=adapter.promptChoice({chatKey:'42',senderKey:'7'},{title:'Approve',options:[{id:'yes',label:'Yes'},{id:'no',label:'No'}]},undefined,undefined,undefined,{senderKey:'7'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(adapter.pendingChoices.size,2);
  const button=calls.find(x=>x.name==='sendMessage').body.reply_markup.inline_keyboard.flat()[0].callback_data;
  await adapter.stop();
  assert.deepEqual(await choice,{choice:undefined,messageId:'42:13'});
  assert.equal(adapter.pendingChoices.size,0);
  const answers=calls.filter(x=>x.name==='answerCallbackQuery').length;
  await adapter.handleUpdate({update_id:49,callback_query:{id:'r',from:{id:7},data:button,message:{chat:{id:42,type:'private'},message_id:13}}});
  assert.equal(adapter.pendingChoices.size,0);
  assert.equal(calls.filter(x=>x.name==='answerCallbackQuery').length,answers,'a stale button is ignored rather than pretending the stopped adapter can answer it');
});
