import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { readOutboundFile } from '../lib/files.js';
import { TelegramCursorStore } from '../lib/channels/telegram/cursor-store.js';
import { TelegramClient } from '../lib/channels/telegram/client.js';

test('outbound file read only accepts targets inside the work tree or explicitly approved roots', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'connect-review-files-'));
  const work=path.join(root,'work'),other=path.join(root,'outside'),extra=path.join(root,'documents'),otherRoot=path.join(root,'other-root');
  for(const dir of [work,other,extra,otherRoot])fs.mkdirSync(dir);
  try{
    fs.writeFileSync(path.join(work,'report.txt'),'inside');fs.writeFileSync(path.join(extra,'accepted.txt'),'extra');fs.writeFileSync(path.join(other,'secret.txt'),'secret');
    assert.equal((await readOutboundFile('report.txt',work)).data.toString(),'inside');
    assert.equal((await readOutboundFile(path.join(work,'report.txt'),work)).data.toString(),'inside');
    assert.equal((await readOutboundFile(path.join(extra,'accepted.txt'),work,[extra])).data.toString(),'extra');
    assert.equal((await readOutboundFile(path.join(extra,'accepted.txt'),otherRoot,[extra])).data.toString(),'extra');
    assert.equal((await readOutboundFile('../outside/secret.txt',work,[other])).data.toString(),'secret');
    assert.equal((await readOutboundFile('../work/report.txt',other,[work])).data.toString(),'inside');
    for(const [arg,approved] of [['../outside/secret.txt',[]],['../outside/secret.txt',[extra]],[path.join(other,'secret.txt'),[]],['..',[]]])assert.equal((await readOutboundFile(arg,work,approved)).error,'outside');
    assert.equal((await readOutboundFile('report.txt',work,[],3)).error,'too-large');
    assert.equal((await readOutboundFile('report.txt',work,[],6)).data.toString(),'inside');
    assert.equal((await readOutboundFile('',work)).error,'invalid');
    assert.equal((await readOutboundFile('report.txt\0x',work)).error,'invalid');
    fs.mkdirSync(path.join(work,'actual-directory'));
    assert.equal((await readOutboundFile('actual-directory',work)).error,'directory');
    assert.equal((await readOutboundFile('.',work)).error,'outside');
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('Telegram blocked durable state never acknowledges or advances a new offset', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'connect-review-cursor-broken-'));
  try {const file=path.join(dir,'telegram-cursors.json');fs.writeFileSync(file,'{bad','utf8');const store=new TelegramCursorStore(17,dir);assert.equal(store.get(),0);assert.equal(store.advance(9),false);assert.equal(store.writable,false);assert.equal(fs.readFileSync(file,'utf8'),'{bad');}finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('Telegram offset survives restart per bot, never moves backwards, and is not reset at startup', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'connect-review-cursor-'));
  try {
    const first=new TelegramCursorStore(17,dir);assert.equal(first.get(),0);assert.equal(first.advance(4),true);assert.equal(first.advance(3),false);assert.equal(new TelegramCursorStore(17,dir).get(),4);
    assert.equal(new TelegramCursorStore(18,dir).get(),0);
    const client=new TelegramClient({botToken:'not-a-real-token'});client.resumeOffset(4);await client.resetOffset();assert.equal(client.getOffset(),4);
    const failureDir=fs.mkdtempSync(path.join(os.tmpdir(),'connect-review-cursor-failure-'));
    try{fs.mkdirSync(path.join(failureDir,'telegram-cursors.json'));const blocked=new TelegramCursorStore(17,failureDir);assert.equal(blocked.advance(5),false);assert.equal(blocked.get(),0);assert.equal(blocked.writable,false);}finally{fs.rmSync(failureDir,{recursive:true,force:true});}
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
