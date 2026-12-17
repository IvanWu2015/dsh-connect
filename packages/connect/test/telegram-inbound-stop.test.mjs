import test from 'node:test';
import assert from 'node:assert/strict';
import {TelegramAdapter} from '../lib/channels/telegram/adapter.js';

test('stop prevents an in-flight Telegram normalization from handing the message to the handler',async t=>{
  const adapter=new TelegramAdapter({botToken:'fixture',requireMention:false});
  const commands=[];let release;
  const normalization=adapter.normalizeMessage.bind(adapter);
  adapter.normalizeMessage=async message=>{commands.push('normalize');await new Promise(resolve=>{release=resolve;});return normalization(message);};
  adapter.onInbound(async()=>{commands.push('started');});
  adapter.client.close=async()=>{};
  adapter.client.getMe=async()=>({id:10});adapter.client.resetOffset=async()=>{};
  adapter.client.pollUpdates=async()=>[{update_id:12,message:{message_id:8,date:1,chat:{id:1,type:'private'},from:{id:2},text:'hello'}}];adapter.client.confirmOffset=()=>{commands.push('confirm');};
  t.after(()=>adapter.stop());await adapter.start();
  for(let i=0;i<20&&!release;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(typeof release,'function');await adapter.stop();release();
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(commands.includes('normalize'),true,'normalization was not reached');
  assert.equal(commands.includes('started'),false,'a stopped adapter resumed handling after normalization');
  assert.equal(commands.includes('confirm'),false,'a stopped adapter advanced the update offset');
  assert.equal(commands.length>1,false,`a stopped adapter resumed work: ${JSON.stringify(commands)}`);
});
