import test from 'node:test';
import assert from 'node:assert/strict';
import {AgentRunner,resolveConnectConfig} from '../lib/runner.js';

test('a new agent does not receive automatic compaction from previous session context usage',async t=>{
  let compacted=0;
  const adapter={id:'fixture',async sendText(){},async sendCard(){},async streamText(){}};
  const presets={serviceFor(){return{compactNow:async()=>{compacted++;return null;}};}};
  const runner=new AgentRunner({get(key){return key==='agentPresets'?presets:undefined;}},resolveConnectConfig({workDir:process.cwd(),autoMirror:false,autoCompact:true,autoCompactThresholdPct:10}),'fixture','42','p2p',adapter,{get:()=>undefined,put(){}});
  const original={id:'session-original',status:'idle',cancel(){},whenIdle:async()=>{},session:{snapshotEvents:()=>[],append(){},flush:async()=>{}}};
  const replacement={...original,id:'session-replacement'};
  try {
    runner.agent=original;runner['turn']={firstSeq:0};
    const realNow=Date.now;let clock=1_000_000;Date.now=()=>clock;
    try {
      runner['onSessionEvent']({id:'session-original'},{type:'request/context',seq:1,data:{contextWindow:100}});
      runner['onSessionEvent']({id:'session-original'},{type:'assistant/message',seq:2,data:{usage:{inputTokens:90}}});
      const measured=runner.lastContextSize;
      runner.agent=replacement;runner['turn']={firstSeq:0};runner['onSessionEvent']({id:'session-replacement'},{type:'request/context',seq:1,data:{contextWindow:100}});
      clock+=101_000;
      await runner['maybeAutoCompact'](replacement,{channel:'fixture',chatKey:'42',chatType:'p2p',senderKey:'alice',text:'run'});
      assert.equal(measured,90,'fixture setup did not observe previous session usage');
      assert.equal(compacted,0,'automatic compaction used previous session context measurements on a replacement agent');
      assert.equal(runner.lastContextSize,undefined,'new session inherited old input usage');
      assert.equal(runner.lastContextWindow,100,'new session did not record its own context window');
    } finally {Date.now=realNow;}
  } finally {await runner.dispose();}
});
