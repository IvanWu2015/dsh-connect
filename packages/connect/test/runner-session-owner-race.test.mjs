import test from 'node:test';
import assert from 'node:assert/strict';
import {AgentRunner,resolveConnectConfig} from '../lib/runner.js';

test('a finishing old turn cannot reassign the owner of a replacement chat session',async t=>{
  let releaseTurn;
  const inTurn=new Promise(resolve=>releaseTurn=resolve);
  let owner='first',currentSession='first',phase='initial';
  const bindings={get:()=>({channel:'fixture',chatKey:'42',chatType:'p2p',sessionId:currentSession,ownerKey:owner,createdAt:1,lastActiveAt:2,welcomedAt:1,sessions:[]}),put(next){owner=next.ownerKey;}};
  const adapter={id:'fixture',async sendText(){},async sendCard(){},async streamText(){}};
  const ctx={get(name){return name==='agents'?{get:()=>runner.agent}:undefined;},effect(fn){const dispose=fn();return ()=>{dispose?.();}}};
  const runner=new AgentRunner(ctx,resolveConnectConfig({workDir:process.cwd(),autoMirror:false}),'fixture','42','p2p',adapter,bindings);
  runner.agent={id:'first',cancel(){},whenIdle:async()=>{},ctx:{on(){}},session:{snapshotEvents:()=>[{type:'turn/start',seq:1,time:1,data:{}}],seq:0}};
  runner['driveAgent']=async()=>{releaseTurn();return{reason:'completed',text:'first answer',code:undefined,message:undefined};};
  runner['resumeIfTransient']=async(_m,_a,outcome)=>outcome;
  runner['sendTurnStats']=async()=>{};
  try {
    runner.enqueue({channel:'fixture',chatKey:'42',chatType:'p2p',senderKey:'alice',text:'first request'});
    await inTurn;currentSession='replacement';owner='bob';
    await new Promise(resolve=>setTimeout(resolve,2));
    assert.equal(owner,'bob','finished old turn rewrote replacement chat owner');
  } finally {await runner.dispose();}
});
