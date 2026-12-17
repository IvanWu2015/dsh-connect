import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { replaceFile, readState } from '../lib/state-write.js';
import { ReminderStore } from '../lib/scheduler.js';

test('an interrupted replacement preserves the previous complete JSON generation', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'connect-write-'));
  const file=path.join(dir,'state.json');
  try {
    assert.equal(replaceFile(file,JSON.stringify({version:1})),true);
    assert.equal(replaceFile(file,JSON.stringify({version:2})),true);
    assert.equal(replaceFile(file,JSON.stringify({version:3})),true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{version:3});
    assert.deepEqual(readState(file,input=>input),{value:{version:3},recovered:false});
    fs.writeFileSync(file,'{"version":','utf8');
    const restored=readState(file,input=>input);
    assert.deepEqual(restored.value,{version:2});
    assert.equal(restored.recovered,true);
    assert.equal(fs.readFileSync(file,'utf8'),'{"version":');
    assert.deepEqual(fs.readdirSync(dir).filter(n=>n.includes('.write-')||n.includes('.previous-')),[]);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('a reminder interrupted in its primary file restores valid reminders rather than starting empty', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'connect-reminder-recovery-'));
  try {
    const store=new ReminderStore(dir);
    const added=store.add({channel:'telegram',chatKey:'42',chatType:'p2p',text:'saved reminder',dueAt:Date.now()+60_000,ownerKey:'7'});
    assert.equal(added.persisted,true);
    const file=path.join(dir,'reminders.json');const saved=JSON.parse(fs.readFileSync(file,'utf8'));const list=Array.isArray(saved)?saved:saved.reminders;if(!Array.isArray(list))throw new Error('no reminders list persisted');list.push({...added.reminder,id:'later'});
    assert.equal(replaceFile(file,JSON.stringify(saved)),true);
    fs.writeFileSync(file,'{"reminders":[', 'utf8');
    const recovered=new ReminderStore(dir);
    assert.deepEqual(recovered.list().map(x=>x.id),[added.reminder.id],'last complete generation is retained');
    assert.equal(recovered.add({channel:'telegram',chatKey:'42',chatType:'p2p',text:'next',dueAt:Date.now()+60_000,ownerKey:'7'}).persisted,false);
    assert.equal(fs.readFileSync(file,'utf8'),'{"reminders":[','a recovery read must not overwrite the quarantined primary');
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
