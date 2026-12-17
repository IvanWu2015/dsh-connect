import test from 'node:test';
import assert from 'node:assert/strict';
import {AgentRunner,resolveConnectConfig} from '../lib/runner.js';

test('a user stop during automatic retry prevents another model request',async t=>{
  let modelCalls=0;const messages=[];
  const adapter={id:'fixture',async sendText(_target,text){messages.push(String(text));},async sendCard(){},async streamText(){}};
  const runner=new AgentRunner({get(){return undefined;}},resolveConnectConfig({workDir:process.cwd(),autoMirror:false,autoResume:true,autoResumeIntervalMs:35,allowShortResumeInterval:true}),'fixture','42','p2p',adapter,{get:()=>undefined,put(){}});
  const cancelCalls=[],outcome={reason:'error',code:'TIMEOUT',text:''};
  const agent={id:'session-a',status:'idle',cancel(info){cancelCalls.push(info);},whenIdle:async()=>{}};
  runner.agent=agent;
  runner['driveAgent']=async()=>{modelCalls++;return outcome;};
  const msg={channel:'fixture',chatKey:'42',chatType:'p2p',senderKey:'alice',text:'run'};
  try {
    const pending=runner['resumeIfTransient'](msg,agent,outcome);
    for(let i=0;i<25&&messages.length===0;i++)await new Promise(resolve=>setImmediate(resolve));
    assert.ok(messages.length>0,'fixture did not reach automatic retry notice');
    await runner.handleCommand({kind:'stop'},msg);
    const countAtStop=modelCalls;
    await new Promise(resolve=>setTimeout(resolve,120));
    assert.equal(cancelCalls.some(info=>info?.kind==='user'),true,'fixture did not invoke user cancellation');
    assert.equal(modelCalls,countAtStop,'automatic retry started another model request after an explicit stop');
    let done=false;void pending.then(()=>done=true);await new Promise(resolve=>setImmediate(resolve));
    assert.equal(done,true,'user stop left a retry wait that could outlive the original turn');
  } finally {await runner.dispose();}
});
