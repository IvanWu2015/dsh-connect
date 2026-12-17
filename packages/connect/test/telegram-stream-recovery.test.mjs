import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramAdapter } from '../lib/channels/telegram/index.js';

test('a rich Telegram long answer preserves its full final page after an edit rejection', async ()=>{
  const adapter=new TelegramAdapter({botToken:'test-only'});
  const posts=[], edits=[];
  adapter.client.call=async (method,body)=>{
    if(method==='sendMessage'){posts.push(body.text);return{message_id:90+posts.length};}
    if(method==='editMessageText'){edits.push(body.text);throw new Error('temporary edit rejection');}
    throw new Error('unexpected method '+method);
  };
  const long='prefix '.repeat(920);
  const final='X'.repeat(1000)+'ending marker';
  await adapter.streamText({chatKey:'42',chatType:'p2p'},(async function*(){yield long;yield final;})());
  assert.equal(posts.length>1,true,'the formatted answer should be paged');
  const shown=[...posts,...edits].join('\n').replace(/<[^>]+>/g,'');
  assert.equal(shown.includes('ending marker'),true,'the final rendered page was not delivered to Telegram');
});
