import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {TelegramClient} from '../lib/channels/telegram/client.js';

test('download timeout settles without awaiting a reader that refuses to cancel',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-tg-abort-')),original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;fs.rmSync(root,{recursive:true,force:true});});
  let pulled;
  const entered=new Promise(resolve=>pulled=resolve);
  const stalled=new Promise(()=>undefined);
  globalThis.fetch=async url=>{
    if(String(url).includes('getFile'))return{ok:true,json:async()=>({ok:true,result:{file_path:'photos/stalled.bin'}})};
    const reader={read:async()=>{pulled();await stalled;return{done:false,value:new Uint8Array([1,2,3])};},cancel:()=>new Promise(()=>undefined)};
    const body={getReader:()=>reader,cancel:()=>new Promise(()=>undefined),async *[Symbol.asyncIterator](){const {value}=await reader.read();yield value;}};
    return{ok:true,status:200,headers:{get:()=>null},body};
  };
  const client=new TelegramClient({botToken:'fixture',timeoutMs:65});
  const start=Date.now();
  const pending=client.downloadFile('fixture',root,'stalled.bin');
  const waiting=await Promise.race([entered.then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),300))]);
  assert.equal(waiting,true,'fixture did not start reading the response body');
  const result=await Promise.race([pending,new Promise(resolve=>setTimeout(()=>resolve('pending'),500))]);
  assert.notEqual(result,'pending','fixture download stays pending after the timeout');
  assert.ok(Date.now()-start>=65,'fixture did not allow the download timeout to elapse');
  assert.match(result.error??'',/timed out/);
  assert.deepEqual(fs.readdirSync(root),[],'timed-out stalled body left a file on disk');
});
