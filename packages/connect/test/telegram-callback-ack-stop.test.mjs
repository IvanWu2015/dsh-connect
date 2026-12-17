import test from 'node:test';
import assert from 'node:assert/strict';
import {TelegramAdapter} from '../lib/channels/telegram/adapter.js';

test('the edited Telegram confirm card resolves the owner’s selected option on callback',async()=>{
  const adapter=new TelegramAdapter({botToken:'fixture'});let ackRelease;let keyboard;
  adapter.client.call=async(name,body)=>{
    if(name==='sendMessage')return{message_id:789};
    if(name==='editMessageText'){keyboard=body.reply_markup.inline_keyboard;return true;}
    if(name==='answerCallbackQuery'){await new Promise(resolve=>{ackRelease=resolve;});return true;}
    throw new Error('unexpected API '+name);
  };
  try {
    const choice=adapter.promptChoice({chatKey:'42',chatType:'p2p',senderKey:'7'},{title:'Confirm',options:[{id:'yes',label:'Yes'},{id:'no',label:'No'}]},'42:789');
    for(let i=0;i<30&&adapter.pendingChoices.size===0;i++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(adapter.pendingChoices.size,2,'fixture did not show the edited menu');
    // The owner-facing keyboard is the only authority for the wire token.
    // Pending publisher state may use opaque generation-scoped callback data.
    const yesButton=keyboard?.flat().find(button=>button.text==='Yes');
    const data=yesButton?.callback_data;
    assert.ok(typeof data==='string'&&Buffer.byteLength(data,'utf8')<=64,'fixture did not find the bounded Yes callback');
    const handled=adapter.handleCallbackQuery({id:'cb',from:{id:7},data,message:{message_id:789,chat:{id:42,type:'private'}}});
    for(let i=0;i<30&&ackRelease===undefined;i++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(typeof ackRelease,'function','fixture did not enter the acknowledgement');
    const result=await Promise.race([choice,new Promise(resolve=>setImmediate(()=>resolve('pending')))]);
    assert.deepEqual(result,{choice:'yes',messageId:'42:789'},'edited card ignored the valid selected option on callback');
    ackRelease();await handled;
  } finally {ackRelease?.();await adapter.stop();}
});
