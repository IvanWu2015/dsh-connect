import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DingtalkStreamClient } from '../lib/channels/dingtalk/stream.js';

test('DingTalk failed reconnect attempts keep one backoff retry', async t => {
  const original=globalThis.WebSocket,sockets=[];
  class Socket { readyState=0;sent=[];onopen=null;onclose=null;onerror=null;onmessage=null;constructor(){sockets.push(this);}send(x){if(this.readyState!==1)throw new Error('not open');this.sent.push(x);}close(){this.readyState=3;} }
  globalThis.WebSocket=Socket;const client=new DingtalkStreamClient({clientId:'test',clientSecret:'test'});t.after(()=>{client.close();globalThis.WebSocket=original;});
  const first=client.connect();await new Promise(resolve=>setImmediate(resolve));
  const initial=sockets[0];initial.readyState=1;initial.onopen();initial.onmessage({data:'CONNECTED\nversion:1.2\n\n\0'});await first;
  const attempts=[initial];const observed=[];
  for(let n=1;n<=4;n++){
    const socket=sockets.at(-1);socket.readyState=3;socket.onclose({code:1006});
    assert.equal(sockets.length,n,'transport failure opens no new socket synchronously');
    await new Promise(resolve=>setTimeout(resolve,Math.min(1000*2**(n-1),30000)+200));
    assert.equal(sockets.length,n+1,`one connection attempt after backoff ${n}`);
    assert.notEqual(sockets.at(-1),socket,'new socket per retry');
    observed.push(sockets.at(-1));
  }
  client.close();const count=sockets.length;
  await new Promise(resolve=>setTimeout(resolve,1050));
  assert.equal(sockets.length,count,'close cancels a pending retry');
  assert.equal(new Set(observed).size,4,'no duplicate or shared sockets across retries');
});
