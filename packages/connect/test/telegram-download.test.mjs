import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { TelegramClient, sanitizeFileName } from '../lib/channels/telegram/client.js';

test('Telegram download names cannot escape the selected directory or expose upload path names', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'telegram-local-media-')),inbox=path.join(root,'files'),outside=path.join(root,'secret.bin');fs.mkdirSync(inbox);
  const client=new TelegramClient({botToken:'not-real'}),original=globalThis.fetch;
  let upload='';t.after(()=>{globalThis.fetch=original;fs.rmSync(root,{recursive:true,force:true});});
  globalThis.fetch=async(url,init)=>{
    if(url.includes('/file/bot'))return {ok:true,status:200,headers:{get:()=>null},body:new Blob(['x']).stream()};
    if(url.includes('/sendDocument')||url.includes('/sendPhoto')){const key=url.includes('/sendPhoto')?'photo':'document',form=await new Request('https://unused.invalid',{method:'POST',body:init.body}).formData(),file=form.get(key);if(url.includes('/sendDocument'))assert.deepEqual(Buffer.from(await file.arrayBuffer()),Buffer.from('pdf'));upload=String(file.name);return {json:async()=>({ok:true,result:{message_id:10}})};}
    return {ok:true,json:async()=>({ok:true,result:{file_path:'documents/remote.bin'}})};
  };
  for(const hostile of ['../secret.bin','..\\secret.bin',outside]){assert.equal(sanitizeFileName(hostile),path.basename(outside));const result=await client.downloadFile('f',inbox,hostile);assert.equal(result.error,undefined);assert.ok(path.basename(result.path).endsWith('-'+path.basename(outside)));assert.equal(path.dirname(result.path),inbox);assert.ok(fs.existsSync(result.path));await client.sendDocument('42',Buffer.from('pdf'),hostile);assert.equal(upload,path.basename(outside));assert.ok(!upload.includes('/')&&!upload.includes('\\'));}
  assert.equal(sanitizeFileName('normal.bin'),'normal.bin');assert.equal(sanitizeFileName('report:2026?.txt'),'report_2026_.txt');
  // Photo uploads use the same filename sanitizer and stay in the multipart
  // body with the application's explicit binary content.
  await client.sendPhoto('42',Buffer.from('photo'),'../wanted.png');
  assert.equal(upload,'wanted.png');
});
