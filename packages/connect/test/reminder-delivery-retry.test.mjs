import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConnectService } from '../lib/service.js';
import { ReminderLedger } from '../lib/reminder-ledger.js';

const row = { channel: 'fixture', chatKey: '12', id: 'r1', text: 'drink water' };
function disk(t) {
  const dir = mkdtempSync(join(tmpdir(), 'connect-reminder-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test('a reservation survives a restart until its own delivery is confirmed', t => {
  const dir = disk(t);
  const first = new ReminderLedger(dir);
  assert.equal(first.claim(row), true);
  assert.equal(first.claim(row), false, 'a pending delivery cannot be claimed twice');
  const pending = new ReminderLedger(dir);
  assert.equal(pending.claim(row), false, 'restarting did not forget an uncommitted attempt');
  assert.equal(pending.complete(row), true);
  assert.equal(new ReminderLedger(dir).claim(row), true, 'after commit a properly removed and reissued row may be delivered');
});
test('a replaced row using the same id does not confirm the old attempt', t => {
  const dir = disk(t);
  const ledger = new ReminderLedger(dir);
  assert.equal(ledger.claim(row), true);
  const replacement = { ...row, chatKey: '14', text: 'new reminder' };
  assert.equal(ledger.complete(replacement), false);
  assert.equal(ledger.releaseRemoved(replacement), false);
  assert.equal(new ReminderLedger(dir).claim(row), false, 'prior channel still owes confirmation');
  assert.equal(ledger.releaseRemoved(row), true);
  assert.equal(ledger.claim(replacement), true, 'only confirmation that the exact old row disappeared releases it');
});
test('a malformed pending receipt is left untouched and does not authorize a new send', t => {
  const dir = disk(t);
  const ledger = new ReminderLedger(dir);
  assert.equal(ledger.claim(row), true);
  const file = ledger['file'];
  writeFileSync(file, '{"version":1,');
  assert.equal(ledger.complete(row), false, 'a damaged ledger is not a successful release');
  assert.equal(readFileSync(file, 'utf8'), '{"version":1,');
  assert.equal(new ReminderLedger(dir).claim(row), false);
});
test('service commit failure no longer sends the reminder again', async t => {
  const dir = disk(t), pending = [{ ...row, chatType: 'p2p', ownerKey: '7', dueAt: 100 }];
  let sends = 0;
  const service = Object.create(ConnectService.prototype);
  Object.assign(service, { ctx: { logger: { warn(){}, error(){} } }, config: { language: 'en', stateDir: dir },
    adapters: new Map([['fixture', { sendText: async () => { sends++; } }]]),
    reminders: { due: () => pending, markFired: () => false }, reminderReceipts: new ReminderLedger(dir) });
  await service.fireDueReminders();
  await service.fireDueReminders();
  assert.equal(sends, 1);
});

test('service does not send a reminder when its durable reservation cannot be written', async t => {
  const dir = disk(t), pending = [{ ...row, chatType: 'p2p', ownerKey: '7', dueAt: 100 }];
  const ledger = new ReminderLedger(dir);
  let sends = 0, markers = 0;
  ledger['save'] = () => false;
  const service = Object.create(ConnectService.prototype);
  Object.assign(service, { ctx: { logger: { warn(){}, error(){} } }, config: { language: 'en', stateDir: dir },
    adapters: new Map([['fixture', { sendText: async () => { sends++; } }]]),
    reminders: { due: () => pending, markFired: () => { markers++; return true; } }, reminderReceipts: ledger });
  await service.fireDueReminders();
  await service.fireDueReminders();
  assert.equal(sends, 0, 'must not deliver without a durable reservation');
  assert.equal(markers, 0, 'must not record delivery of an unsent reminder');
});
