import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TelegramAdapter } from '../lib/channels/telegram/index.js';
import { TelegramCursorStore } from '../lib/channels/telegram/cursor-store.js';

test('durable Telegram recovery blocks polling and advancement until an operator repairs it', async () => {
  const dir=mkdtempSync(join(tmpdir(),'dsh-connect-recovery-'));
  try {
    const seed=new TelegramCursorStore(77,dir);
    assert.equal(seed.advance(12),true);
    const stable=new TelegramCursorStore(77,dir);
    assert.equal(stable.get(),12);
    assert.equal(stable.advance(14),true);
    writeFileSync(seed.file,'{broken');
    // A bot token normally supplies this numeric id; fixture specifically pins id 77.
    const adapter=new TelegramAdapter({botToken:'77:test-only',stateDir:dir});
    let queried=false,downloaded=false;
    adapter.client.call=async name=>{if(name==='getMe')return {id:77,username:'recoverybot'};if(name==='getUpdates')queried=true;return true;};
    adapter.onInbound(()=>{downloaded=true;});
    await adapter.start();await adapter.stop();
    assert.equal(adapter.cursorStore?.writable,false,'must be blocked after recovery was detected');
    assert.equal(queried,false);
    assert.equal(downloaded,false);
    assert.equal(adapter.cursorStore?.advance(15),false);
    assert.equal(readFileSync(seed.file,'utf8'),'{broken');
  } finally {rmSync(dir,{recursive:true,force:true});}
});
