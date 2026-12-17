import test from 'node:test';
import assert from 'node:assert/strict';
import {DingtalkChoices} from '../lib/channels/dingtalk/choice.js';

test('failure of a presentation callback settles and withdraws the menu without leaving an orphan timer',async()=>{
  const choices=new DingtalkChoices(3000);let notified=0;
  try {
    const first=choices.prompt('alice','group',[{id:'first',label:'First'}],undefined,async()=>{},()=>{notified++;throw new Error('presentation unavailable');});
    const result=await Promise.race([first,new Promise(resolve=>setImmediate(()=>resolve('pending')))]);
    assert.equal(notified,1,'fixture did not notify the presentation');
    assert.deepEqual(result,{choice:undefined,messageId:''},'the failed presentation notification didn’t settle the caller');
    assert.equal(choices.pendingMenus.size,0,'failed presentation left a menu registered');
    assert.equal(choices.resolve('group','alice','1'),false,'failed presentation still accepted an answer');
  } finally {choices.close();}
});
