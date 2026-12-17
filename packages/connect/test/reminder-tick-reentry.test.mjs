import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('a slow reminder delivery cannot be started a second time by the next timer tick', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-reminder-tick-'));
  const now = Date.now();
  const originalSetInterval = globalThis.setInterval, originalSetTimeout = globalThis.setTimeout;
  let schedule, enter, release, releaseError, delivered = 0;
  const entered = new Promise(resolve => { enter = resolve; });
  let stoppedSignal = false;
  const guard = originalSetTimeout(() => { stoppedSignal = true; }, 1200);
  guard.unref?.();
  globalThis.setInterval = (fn, ms) => {
    if (ms === 15_000) { schedule = () => { if (stoppedSignal) return; fn(); }; return { unref(){} }; }
    return originalSetInterval(fn, ms);
  };
  t.after(async () => {
    globalThis.setInterval = originalSetInterval; globalThis.setTimeout = originalSetTimeout;
    clearTimeout(guard); stoppedSignal = true;
    release?.(); await new Promise(resolve => originalSetTimeout(resolve, 20)); rmSync(dir, { recursive:true, force:true, maxRetries:5 });
  });
  const { ConnectService } = await import('../lib/service.js');
  const { ReminderLedger } = await import('../lib/reminder-ledger.js');
  const adapter = { id:'fixture', supportsChoices:false, reject: null, async start(){}, async stop(){}, onInbound(){}, async sendCard(){}, async streamText(){},
    async sendText() {
      delivered++; enter();
      await new Promise((accept, reject) => { release = accept; releaseError = reject; adapter.reject = reject; });
    },
  };
  const service = Object.create(ConnectService.prototype);
  let saved = { reminders:[{ id:'r1', channel:'fixture', chatKey:'c', chatType:'p2p', ownerKey:'user', text:'Resume work', dueAt:now-1 }] };
  Object.assign(service, { ctx:{ logger:{ error(message){ throw new Error(String(message)); }, warn(){} }, on:()=>()=>{} }, config:{ language:'en', stateDir:dir }, adapters:new Map([['fixture',adapter]]), bindings:{ list:()=>[], onChange:()=>()=>{} }, interaction:{ cancel(){}, pendingChatKeys:()=>[] },
    reminders:{ due:()=>saved.reminders.map(r=>({...r})), add:r=>saved, markFired:id=>{ if(saved.reminders.some(r=>r.id===id)) { saved.reminders=[]; return true; } return false; } },
    reminderReceipts:new ReminderLedger(dir),
  });
  service.startReminderLoop();
  assert.equal(typeof schedule, 'function', 'timer not wired');
  schedule();
  await entered;
  schedule();
  await new Promise(resolve => originalSetTimeout(resolve, 25));
  assert.equal(delivered, 1, 'the same reminder was delivered twice because a later tick overlapped the first');
  release();
  await new Promise(resolve => originalSetTimeout(resolve, 35));
  assert.equal(saved.reminders.length, 0, 'the first delivery did not finish committing before the test ended');
  const second = { id:'r2', channel:'fixture', chatKey:'c', chatType:'p2p', ownerKey:'user', text:'Later work', dueAt:now-1 };
  saved.reminders = [second];
  schedule();
  await new Promise(resolve => originalSetTimeout(resolve, 20));
  assert.equal(delivered, 2, 'releasing a completed tick did not allow the next due reminder to be delivered');
  releaseError(new Error('retryable delivery failure'));
  await new Promise(resolve => originalSetTimeout(resolve, 30));
  assert.equal(saved.reminders.length, 1, 'a failed delivery must remain for the next tick');
  // No transport retry after an uncertain post-dispatch failure: the receipt
  // remains outstanding. Only after confirming the earlier row was removed
  // (e.g. operator review) may a genuinely new reminder be delivered.
  service.reminderReceipts.releaseRemoved(second);
  saved.reminders = [{ ...second, id: 'r3', text: 'Later work after confirmation' }];
  schedule();
  await new Promise(resolve => originalSetTimeout(resolve, 25));
  assert.equal(delivered, 3, 'a confirmed replacement reminder must be deliverable later');
  release();
  await new Promise(resolve => originalSetTimeout(resolve, 30));
  assert.equal(saved.reminders.length, 0);
});
