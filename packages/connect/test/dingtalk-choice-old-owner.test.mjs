import test from 'node:test';
import assert from 'node:assert/strict';
import {DingtalkChoices} from '../lib/channels/dingtalk/choice.js';

test('a newer sender’s delivered menu replaces the older same-conversation menu',async()=>{
  const choices=new DingtalkChoices(3000);let older,current;try {
    older=choices.prompt('alice','group',[{id:'one',label:'One'},{id:'two',label:'Two'}]);
    void older.then(()=>undefined);
    current=choices.prompt('bob','group',[{id:'three',label:'Three'},{id:'four',label:'Four'}]);
    void current.then(()=>undefined);
    for(let i=0;i<60&&!choices.pendingMenus.has('group:2');i++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(choices.pendingMenus.has('group:2'),true,'fixture did not publish Bob’s menu');
    assert.equal(choices.pendingMenus.size,1,'two unanswered menus for the same conversation remain live after current delivery');
    assert.equal(choices.resolve('group','bob','1'),true,'Bob cannot select the menu he now sees');
    assert.deepEqual(await current,{choice:'three',messageId:'group:2'});
    assert.equal(choices.pendingMenus.size,0,'Bob’s selection left another unanswered menu in the conversation');
  } finally {choices.close();}
});

test('an older prompt from a different sender is withdrawn when a regular newer prompt replaces the menu',async()=>{
  const choices=new DingtalkChoices(3000);try {
    const old=choices.prompt('alice','group',[{id:'first',label:'First'}]);void old.then(()=>undefined);
    for(let i=0;i<25&&!choices.pendingMenus.has('group:1');i++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(choices.pendingMenus.has('group:1'),true,'fixture did not publish the initial question');
    const next=choices.prompt('bob','group',[{id:'new',label:'New'}]);void next.then(()=>undefined);
    for(let i=0;i<25&&!choices.pendingMenus.has('group:2');i++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(choices.pendingMenus.has('group:1'),false,'the replaced conversation kept its earlier prompt answerable');
    assert.equal(choices.resolve('group','alice','1'),false,'the old sender got the retired choice after the newer one was posted');
    assert.equal(choices.resolve('group','bob','1'),true,'fixture did not accept the new posted choice');
    await next;
  } finally {choices.close();}
});
