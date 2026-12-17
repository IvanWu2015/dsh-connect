import test from 'node:test';
import assert from 'node:assert/strict';
import {AgentRunner,resolveConnectConfig} from '../lib/runner.js';

test('switching a session does not discard settings written while the previous agent shuts down',async()=>{
  let release;const waiting=new Promise(resolve=>release=resolve);
  let record={channel:'fixture',chatKey:'42',chatType:'p2p',sessionId:'old',ownerKey:'alice',progressTimeoutMs:120000,language:'en',sessions:[{sessionId:'target',title:'Target',createdAt:1,lastActiveAt:2,workDir:process.cwd()}]};
  const bindings={get:()=>record,put(next){record=next;}};
  const adapter={id:'fixture',async sendText(){},async sendCard(){},async streamText(){}};
  const runner=new AgentRunner({get(){return undefined;}},resolveConnectConfig({workDir:process.cwd(),autoMirror:false}),'fixture','42','p2p',adapter,bindings);
  runner.agent={id:'old',status:'idle',cancel(){},whenIdle:async()=>{await waiting;}};
  const switching=runner.switchTo('target','alice');
  await new Promise(resolve=>setImmediate(resolve));
  try {
    if(record.language==='en'&&record.sessionId==='old'){
      record={...record,progressTimeoutMs:30000,language:'zh'};
      release();await switching;
    }
    assert.equal(record.sessionId,'target','fixture did not switch to the selected session');
    assert.equal(record.language,'zh','switching restored a stale language preference');
    assert.equal(record.progressTimeoutMs,30000,'switching restored a stale progress preference');
  } finally {release();await switching;await runner.dispose();}
});
