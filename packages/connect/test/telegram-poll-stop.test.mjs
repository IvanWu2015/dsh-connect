import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramAdapter } from '../lib/channels/telegram/index.js';

test('a late Telegram poll response after stop cannot dispatch a message', async ()=>{
  const adapter=new TelegramAdapter({botToken:'fixture',baseUrl:'https://telegram.invalid',retryDelayMs:1});
  const oldPoll=adapter.client.pollUpdates;
  let release, signal, polls=0;
  const delivered=[];
  const holds=new Promise(resolve=>{release=resolve;});
  adapter.client.getMe=async()=>({id:99});
  adapter.client.resetOffset=async()=>{};
  adapter.client.pollUpdates=(...args)=>{
    signal=args[0]; polls++;
    if(signal?.aborted)return Promise.reject(new Error('cancelled'));
    if(polls>1)return Promise.resolve([]);
    return holds;
  };
  adapter.onInbound(msg=>{delivered.push(msg);});
  let start;
  try {
    start=adapter.start();
    await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(polls,1,'adapter did not issue a long poll');
    assert.equal(signal?.aborted,false,'signal should be live before stop');
    const stopped=adapter.stop();
    const wasAborted=signal?.aborted===true;
    assert.equal(wasAborted,true,'stopping did not cancel in-flight poll');
    release([{update_id:327,message:{message_id:8,chat:{id:23,type:'private'},from:{id:23},text:'late'}}]);
    await stopped;
    assert.equal(delivered.length,0,'a response fetched before stop was dispatched after shutdown');
  } finally {
    release([]);
    await adapter.stop();
    await start?.catch(()=>undefined);
    adapter.client.pollUpdates=oldPoll;
  }
});
