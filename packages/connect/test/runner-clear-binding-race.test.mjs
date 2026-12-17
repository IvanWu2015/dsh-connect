import test from 'node:test';
import assert from 'node:assert/strict';
import {AgentRunner,resolveConnectConfig} from '../lib/runner.js';

test('clear does not restore an older preference when the binding changes while the agent is being disposed',async t=>{
  let release,putCount=0,stored={channel:'fixture',chatKey:'42',chatType:'p2p',sessionId:'old',ownerKey:'alice',progressTimeoutMs:300000,language:'en',createdAt:1,lastActiveAt:2,welcomedAt:1,sessions:[{sessionId:'old',title:'old',createdAt:1,lastActiveAt:2,workDir:process.cwd()}]};
  const waiting=new Promise(resolve=>release=resolve);
  const bindings={get:()=>stored,put(next){stored=next;putCount++;}};
  const adapter={id:'fixture',async sendText(){},async sendCard(){},async streamText(){}};
  const runner=new AgentRunner({get(){return undefined;}},resolveConnectConfig({workDir:process.cwd(),autoMirror:false}),'fixture','42','p2p',adapter,bindings);
  runner.agent={id:'old',cancel(){},whenIdle:async()=>{await waiting;}};
  const result=runner['clearChat']({channel:'fixture',chatKey:'42',chatType:'p2p',senderKey:'alice',text:'/clear'});
  await new Promise(resolve=>setImmediate(resolve));
  try {
    assert.equal(putCount,0,'fixture did not pause clear before write');
    stored={...stored,progressTimeoutMs:0,language:'zh'};
    release();await result;
    assert.equal(stored.sessionId,'','clear did not clear the active session');
    assert.equal(stored.sessions.some(s=>s.sessionId==='old'),false,'the cleared session remained in history');
    assert.equal(stored.progressTimeoutMs,0,'clear restored a stale progress preference');
    assert.equal(stored.language,'zh','clear restored a stale language preference');
  } finally {release();await result;await runner.dispose();}
});

test('clear confirmation does not replace a newer owner or session that arrived while disposal was pending',async t=>{
  let release,putCount=0,stored={channel:'fixture',chatKey:'43',chatType:'p2p',sessionId:'old',ownerKey:'alice',createdAt:1,lastActiveAt:2,welcomedAt:1,sessions:[{sessionId:'old',title:'old',createdAt:1,lastActiveAt:2,workDir:process.cwd()}]};
  const waiting=new Promise(resolve=>release=resolve);
  const bindings={get:()=>stored,put(next){stored=next;putCount++;}};
  const adapter={id:'fixture',async sendText(){},async sendCard(){},async streamText(){}};
  const runner=new AgentRunner({get(){return undefined;}},resolveConnectConfig({workDir:process.cwd(),autoMirror:false}),'fixture','43','p2p',adapter,bindings);
  runner.agent={id:'old',cancel(){},whenIdle:async()=>{await waiting;}};
  const result=runner['clearChat']({channel:'fixture',chatKey:'43',chatType:'p2p',senderKey:'alice',text:'/clear'});
  await new Promise(resolve=>setImmediate(resolve));
  try {
    assert.equal(putCount,0,'fixture did not pause clear before write');
    stored={...stored,sessionId:'replacement',ownerKey:'bob'};
    release();await result;
    assert.equal(stored.ownerKey,'bob','clear reassigned a newer chat owner');
    assert.equal(stored.sessionId,'replacement','clear erased the newer active session');
  } finally {release();await result;await runner.dispose();}
});
