import test from 'node:test';
import assert from 'node:assert/strict';
import {TelegramClient} from '../lib/channels/telegram/client.js';

for(const method of ['sendPhoto','sendDocument']){
  test(`a refused ${method} upload clears its pending deadline`,async()=>{
    const original=globalThis.fetch,timers=new Set();
    const realSetTimeout=globalThis.setTimeout,realClearTimeout=globalThis.clearTimeout;
    globalThis.setTimeout=(callback,delay,...args)=>{const handle=realSetTimeout(callback,delay,...args);timers.add(handle);return handle;};
    globalThis.clearTimeout=handle=>{timers.delete(handle);realClearTimeout(handle);};
    globalThis.fetch=async()=>{throw new Error('transport refused upload');};
    try {
      const client=new TelegramClient({botToken:'fixture',timeoutMs:5000});
      await assert.rejects(client[method]('42',Buffer.from('photo'),'sample.png'),error=>{
        assert.equal(error.message,'transport refused upload','fixture failed before testing cleanup of its own deadline');
        assert.equal(timers.size,0,'an abandoned upload kept its pending timeout');
        return true;
      });
    } finally {globalThis.clearTimeout=realClearTimeout;globalThis.setTimeout=realSetTimeout;globalThis.fetch=original;for(const handle of timers)realClearTimeout(handle);}
  });
}
