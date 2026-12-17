import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DingtalkStreamClient } from '../lib/channels/dingtalk/stream.js';

const flush=()=>new Promise(resolve=>setImmediate(resolve));
const deadline=(promise, label='operation timeout')=>Promise.race([promise,new Promise((_,reject)=>setTimeout(()=>reject(new Error(label)),500).unref())]);
async function fixture(t) {
  const sockets=[], original=globalThis.WebSocket;
  class Socket { readyState=0; sent=[]; onopen=null; onclose=null; onerror=null; onmessage=null; on(event,handler){if(event==='open')this.onopen=handler;else if(event==='close')this.onclose=handler;return this;} addEventListener(){}
    constructor(url){this.url=url;sockets.push(this);}
    send(data){if(this.readyState!==1)throw new Error('socket not open');this.sent.push(data);}
    open(){this.readyState=1;this.onopen?.();}
    frame(lines){this.onmessage?.({data:lines.join('\n')+'\0'});}
    drop(code=1006){this.readyState=3;this.onclose?.({code});}
    close(code=1000,reason=''){if(this.readyState===3)return;this.readyState=3;this.onclose?.({code,reason});}
  }
  globalThis.WebSocket=Socket;
  const client=new DingtalkStreamClient({clientId:'test',clientSecret:'test',logger:{warn(){},info(){},error(){}}});
  t.after(()=>{client.close();globalThis.WebSocket=original;});
  return {client,sockets};
}
test('DingTalk failed handshake does not fan out reconnects and close cancels retries', async t => {
  const {client,sockets}=await fixture(t);
  const pending=client.connect();
  await flush();
  assert.equal(sockets.length,1);
  const stale=sockets[0];stale.onclose?.({code:1006,reason:'closed before ready'});
  await deadline(assert.rejects(pending,/closed before ready/), 'initial connect must reject promptly');
  client.close();stale.drop();
  await flush();await flush();await new Promise(resolve=>setTimeout(resolve,6));
  assert.equal(sockets.length,1,'stale callbacks must not reconnect after explicit stop');
  // Explicit stop is permanent for this client, including an in-flight login.
  const login=await deadline(client.connect());
  assert.equal(login,undefined,'stopped client must not open another socket');
  assert.equal(sockets.length,1);
  stale.onopen?.();
  assert.equal(stale.sent.length,0,'detached handlers must not emit CONNECT after stop');
});
test('DingTalk ready transport closes and stale messages cannot touch its replacement', async t => {
  const {client,sockets}=await fixture(t);const current=client.connect();await flush();
  const first=sockets[0];first.open();first.frame(['CONNECTED','version:1.2','','']);
  const received=[];client.onInbound(msg=>received.push(msg));
  const payload='{"msgtype":"text","text":{"content":"safe"}}';
  first.frame(['MESSAGE',`content-length:${Buffer.byteLength(payload)}`,'',payload]);
  await deadline(client.sendReply('topic','reply'));
  assert.ok(first.sent.at(-1).startsWith('SEND\n'));
  await current;
  first.drop(1006);
  await flush();
  assert.ok(client.reconnectTimer.current!==undefined,'a lost socket schedules one backoff');
  assert.equal(sockets.length,1);
  const stale=first;
  stale.frame(['MESSAGE',`content-length:${Buffer.byteLength(payload)}`,'',payload]);
  client.close();
  assert.equal(client.reconnectTimer.current,undefined);
  const handles=received.length;
  await flush();
  assert.equal(received.length,handles,'failed/closed socket must not deliver messages');
  await assert.rejects(client.sendReply('topic','no route'));
});
