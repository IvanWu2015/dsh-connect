import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('a failed reminder tick releases scheduling and does not cause an unhandled rejection', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-reminder-failure-'));
  const originalSetInterval = globalThis.setInterval;
  let schedule, rejectRead, fail = true;
  const errors = [], unhandled = () => { errors.push('unhandled'); };
  process.on('unhandledRejection', unhandled);
  t.after(() => { globalThis.setInterval = originalSetInterval; process.off('unhandledRejection', unhandled); rmSync(dir, { recursive:true, force:true, maxRetries:5 }); });
  globalThis.setInterval = (fn, ms) => { if (ms === 15_000) schedule = fn; return { unref(){} }; };
  const { ConnectService } = await import('../lib/service.js');
  let delivered = 0;
  const service = Object.create(ConnectService.prototype);
  Object.assign(service, {
    ctx: { logger:{ error(message){ errors.push(message); }, warn(){} }, on() {} }, config: { language:'en', stateDir:dir }, adapters:new Map([['fixture',{ id:'fixture', supportsChoices:false, async start(){}, async stop(){}, onInbound(){}, async sendCard(){}, async streamText(){}, async sendText(){} }]]),
    bindings: { list:()=>[], onChange:()=>()=>{} }, interaction: { cancel(){}, pendingChatKeys:()=>[] },
    reminders: { async due(){ if (fail) return new Promise((_,reject)=>{ rejectRead=()=>reject(new Error('due query failed')); }); delivered++; return []; } },
  });
  service.startReminderLoop();
  schedule();
  while (rejectRead === undefined) await new Promise(resolve => setImmediate(resolve));
  rejectRead();
  // Let the failure's catch/finally release the in-flight guard before the
  // next timer callback. An already checked-out tick runs at most once.
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  fail = false; schedule();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(delivered, 1, 'the next due query did not run after a failed tick');
  assert.equal(errors.length, 1); assert.match(errors[0], /due query failed/);
});
