import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TelegramAdapter } from '../lib/channels/telegram/index.js';
function capture() {
  const live=new Map(),calls=[];let id=0;
  const adapter=new TelegramAdapter({botToken:'test-only'});
  adapter.client.call=async(name,body)=>{
    const messageId=name==='sendMessage'?++id:body.message_id;
    calls.push({name,messageId,text:body.text});
    if(name==='editMessageText'&&calls.filter(call=>call.name==='editMessageText').length===1){
      live.set(messageId,body.text); // may have been applied remotely, but return no confirmation
      throw Error('response lost');
    }
    if(name==='editMessageText')live.set(messageId,body.text);
    return name==='sendMessage'?{message_id:messageId}:true;
  };
  return {adapter,live,calls};
}

test('an unacknowledged edit triggers a restoration to known content', async t => {
 const {adapter,live,calls}=capture();t.after(()=>adapter.stop());
 const initial='first revision **bold** '+'context '.repeat(40), updated=initial+' second revision', final=updated+' third revision';
 await adapter.streamText({chatKey:'42',chatType:'p2p'},(async function*(){
   yield initial;await new Promise(resolve=>setTimeout(resolve,730));
   yield ' second revision';await new Promise(resolve=>setTimeout(resolve,730));yield ' third revision';
 })());
 const edits=calls.filter(x=>x.name==='editMessageText');
 assert.ok(edits.length>=1,'long enough to exercise real editing');
 assert.equal(edits[0].text.includes('second revision'),true,'first edit tries the latest source');
 assert.equal(edits[1].text.includes('second revision'),false,'restores a known page instead of pretending the failed edit succeeded');
 assert.equal(edits.at(-1).text.includes('third revision'),true,'later timer edits should carry the final source');
 assert.equal(live.get(1),edits.at(-1).text);
});
