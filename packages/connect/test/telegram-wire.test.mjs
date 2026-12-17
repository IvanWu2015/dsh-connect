import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { wireChoices } from '../lib/telegram-callbacks.js';

test('long logical options keep Telegram callback_data within bytes and distinct across cards', () => {
  const id='选项'.repeat(30), context={id:'42:100',generation:1};
  const options=wireChoices({title:'choose',options:[{id,label:'Continue'}]},context);
  const other=wireChoices({title:'choose',options:[{id,label:'Continue'}]},{id:'42:101',generation:2});
  const expected=createHash('sha256').update(context.id).update('\0').update(id).digest('base64url').slice(0,30);
  assert.equal(options[0].id,'q:'+expected+':0');
  assert.ok(Buffer.byteLength('choice:'+options[0].id)<=64);
  assert.notEqual(options[0].id,other[0].id);
  assert.equal(options[0].choice,id);
});
