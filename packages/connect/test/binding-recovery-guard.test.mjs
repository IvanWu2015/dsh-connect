import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {BindingStore} from '../lib/binding.js';

test('a recovered DingTalk binding retains its owner after saving the recovery copy',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'connect-recovered-bindings-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'bindings.json');
  const binding={channel:'dingtalk',chatKey:'chat',chatType:'p2p',sessionId:'old',ownerKey:'alice',createdAt:1,lastActiveAt:2,sessions:[]};
  const first=new BindingStore(dir);
  first.put(binding);first.put({...binding,sessionId:'new',ownerKey:'alice'});
  fs.writeFileSync(file,'{"truncated":','utf8');
  const recovered=new BindingStore(dir);
  assert.equal(recovered.get('dingtalk','chat')?.sessionId,'old');
  const changed={...binding,sessionId:'new',ownerKey:'bob'};
  recovered.put(changed);
  assert.equal(recovered.saveRecoveryCopy(42),true,'recovery copy could not be stored');
  const saved=fs.readdirSync(dir).find(name=>name.endsWith('.pending-recovery-42'));
  assert.notEqual(saved,undefined,'fixture wrote no named recovery snapshot');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,saved),'utf8'))[0].ownerKey,'alice','the recovery copy replaced the disk generation with live preferences');
  assert.equal(recovered.get('dingtalk','chat')?.ownerKey,'bob','saving the recovery snapshot overwrote the recovered binding owner');
});

test('a recovered binding store keeps the unreadable primary untouched when making a recovery copy',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'connect-recovery-primary-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'bindings.json');
  const binding={channel:'feishu',chatKey:'chat',chatType:'p2p',sessionId:'old',ownerKey:'alice',createdAt:1,lastActiveAt:2,sessions:[]};
  const first=new BindingStore(dir);first.put(binding);first.put({...binding,sessionId:'new'});
  fs.writeFileSync(file,'{"truncated":','utf8');
  const recovered=new BindingStore(dir);
  assert.equal(recovered.saveRecoveryCopy(42),true);
  assert.equal(fs.readFileSync(file,'utf8'),'{"truncated":','fixture did not preserve the damaged primary bytes');
  assert.throws(()=>recovered.update('feishu','chat',()=>binding),'unreadable bindings were mutable before recovery was committed');
});
