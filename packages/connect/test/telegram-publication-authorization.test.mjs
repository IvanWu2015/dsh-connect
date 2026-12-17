import test from 'node:test';
import assert from 'node:assert/strict';
import {TelegramAdapter} from '../lib/channels/telegram/adapter.js';

test('revoking send permission makes a published Telegram toggle fail without retiring the owner choice',async t=>{
  let enabled=true;const adapter=new TelegramAdapter({botToken:'fixture',isAllowed:()=>enabled});
  let send=0;const calls=[];adapter.client.call=async(method,body)=>{calls.push({method,body});return method==='sendMessage'?{message_id:++send}:true;};
  t.after(()=>adapter.stop());
  const choice=adapter.promptChoice({chatKey:'42',chatType:'p2p',senderKey:'7'},{title:'Confirm',options:[{id:'confirm:yes',label:'Allow'},{id:'confirm:no',label:'Deny'}]});
  await new Promise(resolve=>setImmediate(resolve));
  const keyboard=calls.find(x=>x.method==='sendMessage')?.body.reply_markup.inline_keyboard.flat();
  const data=keyboard?.find(button=>button.text==='Deny')?.callback_data;
  assert.ok(typeof data==='string'&&data.startsWith('choice:'),'fixture did not publish the denial option');
  enabled=false;
  await adapter.handleUpdate({update_id:1,callback_query:{id:'revoke',from:{id:7},data,message:{chat:{id:42,type:'private'},message_id:1}}});
  let result;void choice.then(value=>result=value);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(result,undefined,'revoked user completed the previously published choice');
  enabled=true;
  await adapter.handleUpdate({update_id:2,callback_query:{id:'owner',from:{id:7},data,message:{chat:{id:42,type:'private'},message_id:1}}});
  assert.equal((await choice).choice,'confirm:no','a callback rejected by the allowlist retired the original choice');
  const deniedReply=calls.find(({method,body})=>method==='answerCallbackQuery'&&body.callback_query_id==='revoke');
  assert.equal(deniedReply?.body.text,adapter.t.choiceExpired,'denied callback was incorrectly reported as successful');
});
