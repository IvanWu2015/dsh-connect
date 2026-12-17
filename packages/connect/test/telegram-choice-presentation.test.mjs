import test from 'node:test';
import assert from 'node:assert/strict';
import {TelegramAdapter} from '../lib/channels/telegram/adapter.js';

test('Telegram discards an earlier edit acknowledgement after a newer edit is present',async()=>{
  const adapter=new TelegramAdapter({botToken:'fixture',requireMention:false});
  const edits=[];
  adapter.client={sendMessage:async()=>({message_id:90}),answerCallbackQuery:async()=>true,editMessageText:async(_chat,_id,html,opts)=>{return await new Promise((resolve,reject)=>edits.push({html,opts,resolve,reject}));}};
  const old=adapter.promptChoice({chatKey:'42',senderKey:'7'},{title:'Old',options:[{id:'a',label:'A'}]},'42:51');
  try {
    await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(edits.length,1,'fixture did not initiate edit');
    const replacement=adapter.promptChoice({chatKey:'42',senderKey:'7'},{title:'New',options:[{id:'b',label:'B'}]},'42:51');
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(edits.length,2,'fixture did not initiate replacement edit');
    edits[1].resolve(undefined);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(adapter.pendingChoices.size,1,'fixture did not install new prompt');
    edits[0].resolve(undefined);
    await new Promise(resolve=>setImmediate(resolve));
    const keys=[...adapter.pendingChoices.values()];
    assert.equal(keys.length,1,'old and new prompt registered for same Telegram card');
    // Wire tokens are opaque; the pending map's values are the authoritative
    // option choices. Only the newer prompt's choices may remain.
    assert.deepEqual([...new Set(keys[0].options.values())],['b'],'new options were lost or old options returned to shared card');
    assert.equal(keys[0].keys.includes([...adapter.pendingChoices.keys()][0]),true,'the registered keys do not belong to the newer prompt');
  } finally {for(const v of adapter.pendingChoices.values())clearTimeout(v.timer);await adapter.stop();}
});
