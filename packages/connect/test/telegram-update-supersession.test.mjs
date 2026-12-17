import test from 'node:test';
import assert from 'node:assert/strict';
import {TelegramAdapter} from '../lib/channels/telegram/adapter.js';

test('a failed initial send cannot reuse its callback generation after retries are exhausted',async()=>{
  let attempt=0;const keyboards=[];
  const adapter=new TelegramAdapter({botToken:'fixture',requireMention:false,pollingRetryDelayMs:1});
  adapter.client={config:{retryDelayMs:1},editMessageText:async()=>{},answerCallbackQuery:async()=>true,sendMessage:async(_chat,_text,opts)=>{
    attempt++;keyboards.push(opts.reply_markup);
    // Initial attempt plus two bounded retries all fail for the first prompt.
    if(attempt<=3)throw new Error('fixture rejection');
    return{message_id:70};
  }};
  const first=adapter.promptChoice({chatKey:'42',senderKey:'7'},{title:'First',options:[{id:'a',label:'A'}]});
  try {
    const failed=await Promise.race([first,new Promise(resolve=>setTimeout(()=>resolve('pending'),1000))]);
    assert.deepEqual(failed,{choice:undefined,messageId:''},'exhausted publication must release its caller without a fake card id');
    assert.equal(keyboards.length,3,'the bounded retries were not attempted');
    const second=adapter.promptChoice({chatKey:'42',senderKey:'7'},{title:'Second',options:[{id:'b',label:'B'}]});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(keyboards.length,4,'the subsequent prompt was not presented');
    assert.equal(keyboards[0].inline_keyboard.flat()[0].text,'A','first send must use first prompt');
    const firstKey=keyboards[0].inline_keyboard.flat()[0].callback_data,nextKey=keyboards[3].inline_keyboard.flat()[0].callback_data;
    assert.notEqual(nextKey,firstKey,'replacement did not allocate another callback generation');
    assert.ok(nextKey.startsWith('choice:')&&Buffer.byteLength(nextKey,'utf8')<=64,'replacement callback exceeds Telegram limit');
    const tap=data=>adapter.handleUpdate({update_id:1,callback_query:{id:'race',from:{id:7},data,message:{chat:{id:42,type:'private'},message_id:70}}});
    await tap(firstKey);
    assert.equal(adapter.pendingChoices.size,1,'an old generation altered the live replacement');
    await tap(nextKey);
    assert.deepEqual(await Promise.race([second,new Promise(resolve=>setTimeout(()=>resolve('timeout'),300))]),{choice:'b',messageId:'42:70'});
  } finally {for(const v of adapter.pendingChoices.values())clearTimeout(v.timer);await adapter.stop();}
});
