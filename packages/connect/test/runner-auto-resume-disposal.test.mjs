import test from 'node:test';
import assert from 'node:assert/strict';
import {AgentRunner,resolveConnectConfig} from '../lib/runner.js';

test('a disposed runner waiting for backoff does not issue a new provider call',async t=>{
  let calls=0,entered;
  const retryNotice=new Promise(resolve=>entered=resolve);
  const adapter={id:'fixture',async sendText(_target,text){if(/Retrying automatically|正在自动重试/.test(String(text)))entered();},async sendCard(){},async streamText(){}};
  const outcome={reason:'error',code:'TIMEOUT',text:''};
  const runner=new AgentRunner({get(){return undefined;}},resolveConnectConfig({workDir:process.cwd(),autoMirror:false,autoResume:true,autoResumeIntervalMs:60,allowShortResumeInterval:true}),'fixture','42','p2p',adapter,{get:()=>undefined,put(){}});
  runner['driveAgent']=async()=>{calls++;return outcome;};
  const msg={channel:'fixture',chatKey:'42',chatType:'p2p',senderKey:'alice',text:'run'};
  let resuming=null;
  try {
    resuming=runner['resumeIfTransient'](msg,{id:'first'},outcome);
    const reached=await Promise.race([retryNotice.then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),35))]);
    if(!reached)throw new Error('fixture did not reach auto-retry notice in time');
    const stop=runner.dispose();await stop;
    const countAtStop=calls;
    await new Promise(resolve=>setTimeout(resolve,90));
    const done=await Promise.race([resuming.then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),500))]);
    assert.equal(done,true,'resume chain did not finish after its backoff');
    assert.equal(calls,countAtStop,'a disposed runner issued another model call');
  } finally {await runner.dispose();if(resuming)await Promise.race([resuming.catch(()=>{}),new Promise(resolve=>setTimeout(resolve,100))]);}
});
