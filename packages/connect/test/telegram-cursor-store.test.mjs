import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TelegramCursorStore } from '../lib/channels/telegram/cursor-store.js';

test('concurrent Telegram bot cursor instances retain each other’s persisted offset', () => {
  const dir=mkdtempSync(join(tmpdir(),'dsh-connect-cursor-'));
  try {
    const one=new TelegramCursorStore(1001,dir),two=new TelegramCursorStore(1002,dir);
    assert.equal(one.advance(51),true);
    assert.equal(two.advance(12),true);
    assert.equal(new TelegramCursorStore(1001,dir).get(),51);
    assert.equal(new TelegramCursorStore(1002,dir).get(),12);
    assert.equal(two.advance(11),false);
    assert.equal(one.advance(50),false);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('a recovered cursor remains read-only and cannot overwrite a damaged primary', () => {
  const dir=mkdtempSync(join(tmpdir(),'dsh-connect-cursor-recovery-'));
  try {
    const first=new TelegramCursorStore(1001,dir);
    assert.equal(first.advance(51),true);
    assert.equal(first.advance(52),true,'ensure the earlier valid offset is in the recovery generation');
    const file=first.file;
    writeFileSync(file,'{broken');
    const recovered=new TelegramCursorStore(1001,dir);
    assert.equal(recovered.get(),51);
    assert.equal(recovered.writable,false);
    assert.equal(recovered.advance(53),false);
    assert.equal(readFileSync(file,'utf8'),'{broken');
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('advancing a cursor does not overwrite a concurrently updated verifier state', () => {
  const dir=mkdtempSync(join(tmpdir(),'dsh-connect-cursor-conflict-'));
  try {
    const old=new TelegramCursorStore(1001,dir);
    for(const offset of [10,11]){
      const current=new TelegramCursorStore(1001,dir);
      assert.equal(current.advance(offset),true);
    }
    const file=old.file,valid=join(dir,'.telegram-cursors.json.valid');
    // Another writer advances this bot while this instance has an old offset.
    assert.equal(old.advance(9),false,'a stale cursor cannot roll back another writer’s newer saved offset');
    assert.equal(JSON.parse(readFileSync(file,'utf8')).bots['1001'],11);
    // If the second writer's newly installed primary is unreadable, the
    // preceding generation (offset 10) must block writes, not be overwritten
    // with 12 just because this instance’s original primary was sound.
    writeFileSync(file,'{broken');
    assert.equal(old.advance(12),false,'the recovery generation needs operator review even if it predates this instance');
    assert.equal(readFileSync(file,'utf8'),'{broken');
    assert.equal(JSON.parse(readFileSync(valid,'utf8')).bots['1001'],10);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
