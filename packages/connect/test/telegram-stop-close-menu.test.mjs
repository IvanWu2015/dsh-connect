import test from 'node:test';
import assert from 'node:assert/strict';
import {TelegramAdapter} from '../lib/channels/telegram/adapter.js';

test('closing a stopped Telegram menu does not send a remote edit',async()=>{
  const adapter=new TelegramAdapter({botToken:'fixture'});let calls=0;
  adapter.client.editMessageText=async()=>{calls++;};
  await adapter.stop();
  await adapter.closeMenu('42:700','Closed');
  assert.equal(calls,0,'a menu closed after stop still edited its remote card');
});

test('the normal menu close still sends the disabled keyboard once',async()=>{
  const adapter=new TelegramAdapter({botToken:'fixture'});const changes=[];
  adapter.client.editMessageText=async(...args)=>{changes.push(args);};
  try {
    await adapter.closeMenu('42:700','Closed');
    assert.deepEqual(changes,[['42',700,'Closed',{parse_mode:'HTML',reply_markup:{inline_keyboard:[]}}]]);
  } finally {await adapter.stop();}
});
