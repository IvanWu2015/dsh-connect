import test from 'node:test';
import assert from 'node:assert/strict';
import {FeishuAdapter} from '../lib/channels/feishu/adapter.js';

test('a Feishu send released during shutdown cannot arm choice buttons on the delivered card',async t=>{
  let finishSend;const adapter=new FeishuAdapter({appId:'fixture',appSecret:'fixture',transport:'websocket'});
  const cards=[];const handlers={};
  adapter.channel={on(name,fn){handlers[name]=fn;},async connect(){return{};},async disconnect(){},async send(){await new Promise(resolve=>finishSend=resolve);return{messageId:'om_1'};},async updateCard(id,card){cards.push({id,card});},async recallMessage(){}};
  const choice=adapter.promptChoice({chatKey:'oc_group',chatType:'group'},{title:'Choose',options:[{id:'yes',label:'Yes'}]});
  let settled=false;void choice.then(()=>settled=true,()=>settled=true);
  for(let i=0;i<20&&finishSend===undefined;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.notEqual(finishSend,undefined,'fixture did not reach initial card publication');
  assert.equal(adapter['pendingChoices'].has('om_1'),false,'fixture admitted the initial menu before send completed');
  let stopSettled=false;const canceled=adapter.stop().then(()=>stopSettled=true);
  for(let i=0;i<20&&!stopSettled;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(stopSettled,true,'fixture did not complete stop while initial send pending');
  finishSend();
  let finishedImmediately=false;
  for(let i=0;i<20&&!finishedImmediately;i++){await Promise.resolve();finishedImmediately=adapter['pendingChoices'].size===0&&cards.length>0;}
  const registered=[...adapter['pendingChoices'].values()];
  for(const entry of registered)clearTimeout(entry.timer);
  assert.equal(adapter['pendingChoices'].size,0,'stop left a Feishu choice live when the send was released');
  assert.ok(cards.length>0,'stop did not overwrite the delivered card to remove its actions');
  assert.equal(settled,true,'stop must release the caller of the late published card');
  assert.equal(adapter['pendingChoices'].size,0,'a late send must not re-arm choices after stop');
  await adapter.stop();
});
