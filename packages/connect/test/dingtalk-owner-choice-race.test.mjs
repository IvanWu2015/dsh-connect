import test from 'node:test';
import assert from 'node:assert/strict';
import {DingtalkChoices} from '../lib/channels/dingtalk/choice.js';

test('an unanswered DingTalk menu is withdrawn when the same sender starts a newer prompt',async()=>{
  const choices=new DingtalkChoices(900);
  let first;try {
    first=choices.prompt('alice','group',[{id:'first',label:'First'}]);void first.then(()=>undefined);
    for(let i=0;i<25&&choices.pendingMenus.size===0;i++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(choices.pendingMenus.size,1,'fixture did not start showing the first menu');
    const current=choices.prompt('alice','group',[{id:'second',label:'Second'}]);
    void current.then(()=>undefined);
    for(let i=0;i<25&&!choices.pendingMenus.has('group:2');i++)await new Promise(resolve=>setImmediate(resolve));
    const shown=[...choices.pendingMenus.values()];
    assert.equal(shown.length,1,'the new prompt did not withdraw the older numbered menu');
    assert.equal(shown[0].options[0].id,'second','the numbered reply still belongs to the superseded menu');
    assert.equal(choices.resolve('group','alice','1'),true,'Alice cannot select the menu she now sees');
    assert.deepEqual(await current,{choice:'second',messageId:'group:2'},'the stale menu captured the answer to the new menu');
  } finally {choices.close();}
});
