import test from 'node:test';
import assert from 'node:assert/strict';
import {FeishuAdapter} from '../lib/channels/feishu/adapter.js';

test('an existing owner-scoped Feishu menu keeps its scope against another menu on the same card',async t=>{
  const adapter=new FeishuAdapter({appId:'fixture',appSecret:'fixture',transport:'websocket'});
  const handlers={};
  adapter.channel={on(name,handler){handlers[name]=handler;},async connect(){},async disconnect(){},async updateCard(){},async recallMessage(){},async send(){return{messageId:'om_1'};}};
  await adapter.start();t.after(()=>adapter.stop());
  const first=new AbortController(),second=new AbortController();
  const pending=adapter.promptChoice({chatKey:'oc_group',chatType:'group'},{title:'Owner menu',ownerKey:'ou_first',options:[{id:'one',label:'One'}]},undefined,first.signal,undefined,{id:'menu:root:new',senderKey:'ou_first'});
  await new Promise(resolve=>setImmediate(resolve));
  const original=adapter['pendingChoices'].get('om_1');
  try {
    assert.equal(original?.context?.senderKey,'ou_first','fixture did not establish the initial owner');
    const visitor=adapter.promptChoice({chatKey:'oc_group',chatType:'group'},{title:'Visitor menu',ownerKey:'ou_second',options:[{id:'two',label:'Two'}]},'om_1',second.signal,undefined,{id:'menu:model:om_1',senderKey:'ou_second'});
    const outcome=await Promise.race([visitor,new Promise(resolve=>setTimeout(()=>resolve('timed out'),100))]);
    assert.equal(adapter['pendingChoices'].get('om_1')===original && original?.context?.senderKey==='ou_first',true,'a second authorized owner replaced the original scoped listener');
    assert.deepEqual(outcome,{choice:undefined,messageId:'om_1'},'a conflicting menu did not abandon its own card reuse');
  } finally {second.abort();first.abort();await adapter.stop();}
});
