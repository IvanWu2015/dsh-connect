import test from 'node:test';
import assert from 'node:assert/strict';
import {FeishuAdapter} from '../lib/channels/feishu/adapter.js';

test('a stalled first card send does not keep its caller waiting while stop awaits the transport',async () => {
  const adapter=new FeishuAdapter({appId:'fixture',appSecret:'fixture',transport:'websocket'});
  let releaseSend,releaseDisconnect;
  adapter.disposeExtra=()=>{};
  adapter.channel={async on(){},async send(){return new Promise(resolve=>{releaseSend=()=>resolve({messageId:'om_late'});});},async updateCard(){},async disconnect(){return new Promise(resolve=>{releaseDisconnect=resolve;});}};
  const controller=new AbortController();
  const choice=adapter.promptChoice({chatKey:'oc_group',chatType:'group'},{title:'Choose',options:[{id:'yes',label:'Yes'}]},undefined,controller.signal);
  let result,finished=false;void choice.then(value=>{result=value;finished=true;});
  try {
    assert.equal(typeof releaseSend,'function','fixture did not reach the first card send');
    let stopped=false;const stop=adapter.stop().then(()=>stopped=true);await new Promise(resolve=>setImmediate(resolve));
    try {
      controller.abort();
      assert.equal(stopped,false,'fixture transport shutdown unexpectedly completed before release');
      assert.equal(finished,true,'the caller remains pending while adapter.stop waits for disconnect');
      assert.deepEqual(result,{choice:undefined,messageId:''});
    } finally {releaseSend();releaseDisconnect();await stop;}
  } catch (error) {for(const entry of adapter['pendingChoices'].values())clearTimeout(entry.timer);releaseSend?.();releaseDisconnect?.();throw error;}
});
