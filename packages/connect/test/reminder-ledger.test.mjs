import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReminderStore } from '../lib/scheduler.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-reminder-commit-'));
  const prior = process.cwd();
  process.chdir(dir);
  t.after(() => { process.chdir(prior); rmSync(dir, { recursive: true, force: true }); });
  return new ReminderStore(dir);
}
const item = { channel: 'test', chatKey: 'chat', chatType: 'p2p', text: 'Check status', dueAt: 1000, ownerKey: 'user' };

test('a failed reminder commit reports failure and can be retried', t => {
  const store = fixture(t);
  const first = store.add(item);
  assert.equal(first.persisted, true, 'a new file can be initialized with no prior reminder generation');
  const second = store.add({ ...item, text: 'Send receipt' });
  assert.equal(second.persisted, true);
  assert.equal(store.markFired(first.reminder.id), true);
  let saves = 0;
  const save = store['save'].bind(store);
  store['save'] = () => {
    saves++;
    if (saves === 1) return false;
    return save();
  };
  assert.equal(store.markFired(second.reminder.id), false, 'a rejected persistence call is not a committed delivery');
  const reopened = new ReminderStore(store['file'].replace(/[\\/]reminders\.json$/, ''));
  assert.notEqual(reopened.list().find(r => r.id === second.reminder.id).fired, true, 'in-memory truth still reports delivery though it was not saved');
  assert.equal(store.markFired(second.reminder.id), true);
  assert.equal(saves, 2);
  const directory = store['file'].replace(/[\\/]reminders\.json$/, '');
  const restarted = new ReminderStore(directory);
  assert.equal(restarted.list().find(r => r.id === second.reminder.id).fired, true);
  assert.equal(restarted.list().find(r => r.id === second.reminder.id).text, 'Send receipt', 'a prior generation did not replace the committed owner code’s newer marking');
});

test('a present record with invalid schema is not overwritten by a later reminder commit', t => {
  const store = fixture(t);
  writeFileSync(store['file'], JSON.stringify({ reminders: [] }));
  const directory = store['file'].replace(/[\\/]reminders\.json$/, '');
  const next = new ReminderStore(directory);
  assert.equal(next['writable'], false);
  assert.equal(next.add(item).persisted, false);
  assert.deepEqual(JSON.parse(readFileSync(store['file'], 'utf8')), { reminders: [] });
});

test('a delivery reservation refuses duplicate and damaged receipt writes', async t => {
  const { ReminderLedger } = await import('../lib/reminder-ledger.js');
  const { mkdtempSync: createDir, rmSync: removeDir } = await import('node:fs');
  const dir = createDir(join(tmpdir(), 'dsh-reminder-receipt-guard-'));
  t.after(() => removeDir(dir, { recursive: true, force: true }));
  const row = { id: 'r-guard', channel: 'test', chatKey: 'chat', text: 'Check status' };
  const ledger = new ReminderLedger(dir);
  assert.equal(ledger.claim(row), true);
  assert.equal(ledger.claim(row), false);
  assert.equal(new ReminderLedger(dir).claim(row), false);
  ledger['save'] = () => false;
  assert.equal(ledger.complete(row), false);
  assert.equal(new ReminderLedger(dir).claim(row), false);
});
