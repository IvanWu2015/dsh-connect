import test from 'node:test';
import assert from 'node:assert/strict';
import {AgentRunner,resolveConnectConfig} from '../lib/runner.js';

test('confirming new chat does not clear a replacement binding written during old agent disposal',async t=>{
  let release;const waiting=new Promise(resolve=>release=resolve);
  let stored={channel:'fixture',chatKey:'42',chatType:'p2p',sessionId:'old',ownerKey:'alice',createdAt:1,lastActiveAt:2,progressTimeoutMs:0,sessions:[{sessionId:'old',title:'old',createdAt:1,lastActiveAt:2,workDir:process.cwd()}]};
  const bindings={get:()=>stored,put(next){stored=next;}};
  const adapter={id:'fixture',async sendText(){},async sendCard(){},async streamText(){}};
  const runner=new AgentRunner({get(){return undefined;}},resolveConnectConfig({workDir:process.cwd(),autoMirror:false}),'fixture','42','p2p',adapter,bindings);
  runner.agent={id:'old',status:'idle',cancel(){},whenIdle:async()=>{await waiting;}};
  const result=runner.newChat({channel:'fixture',chatKey:'42',chatType:'p2p',senderKey:'alice',text:'/new'});
  await new Promise(resolve=>setImmediate(resolve));
  try {
    assert.equal(stored.sessionId,'old','fixture did not pause /new before writing a replacement binding');
    stored={...stored,sessionId:'created-elsewhere',ownerKey:'bob',progressTimeoutMs:120000};
    release();await result;
    assert.equal(stored.sessionId,'created-elsewhere','the disposed /new command erased the replacement session');assert.equal(stored.ownerKey,'bob','the disposed /new command changed the replacement owner');assert.equal(stored.progressTimeoutMs,120000,'the disposed /new command restored old settings');
  } finally {release();await result;await runner.dispose();}
});
