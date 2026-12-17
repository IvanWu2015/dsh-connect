import test from 'node:test';
import assert from 'node:assert/strict';
import {AgentRunner,resolveConnectConfig} from '../lib/runner.js';

test('a runner disposed during its completion notice does not send a late failure notice',async t=>{
  let releaseCompaction, entered, noticeSent, interrupted;
  const isCompacting=new Promise(resolve=>entered=resolve);
  const noticeReached=new Promise(resolve=>noticeSent=resolve);
  const noticeRejected=new Promise(resolve=>interrupted=resolve);
  const messages=[];
  const adapter={id:'telegram',async sendText(_target,text){messages.push(text);if(messages.length===2){noticeSent();await new Promise(resolve=>interrupted=resolve);throw new Error('fixture: in-flight notice failed');}},async sendCard(){},async streamText(){}};
  const presets={serviceFor(){return{compactNow(){entered();return new Promise(resolve=>{releaseCompaction=resolve;});}};}};
  const runner=new AgentRunner({get(name){return name==='agentPresets'?presets:undefined;}},resolveConnectConfig({workDir:process.cwd(),autoMirror:false}),'telegram','42','p2p',adapter,{get:()=>undefined,put(){},list:()=>[]});
  runner.agent={id:'s',status:'idle',cancel(){},whenIdle:async()=>{},session:{snapshotEvents:()=>[{type:'turn/start'}],append(){},flush:async()=>{}}};
  try {
    const done=runner.compact({chatKey:'42',chatType:'p2p'});await isCompacting;
    releaseCompaction('compacted');await noticeReached;
    await runner.dispose();interrupted();
    await done;await new Promise(resolve=>setImmediate(resolve));
    assert.equal(messages.length,2,'a disposed runner attempted to send a late failure notice');
  } finally {await runner.dispose();}
});
