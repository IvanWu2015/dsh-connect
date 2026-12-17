import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { replaceFile } from '../lib/state-write.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeBridge, texts } from './bridge-harness.mjs';

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-reminder-owner-'));
process.chdir(sandbox);
process.on('exit', () => { try { process.chdir(tmpdir()); rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Runtime cleanup is best effort. */ } });

test('a group reminder is not sent to whoever speaks next after it comes due', async () => {
  const bridge = await makeBridge({ stateDir: join(sandbox, 'State') });
  try {
    const adapter = bridge.addAdapter('feishu');
    const chat = { channel: 'feishu', chatKey: 'oc_owner', chatType: 'group' };
    await bridge.inbound({ ...chat, senderKey: 'ou_owner', text: '/remind 1h Renew approval' });
    const reminder = bridge.service['reminders'].list().find(r => r.chatKey === chat.chatKey);
    assert.ok(reminder);
    assert.equal(reminder.ownerKey, 'ou_owner');
    bridge.seedBinding({ ...chat, sessionId: 'fixture', ownerKey: 'ou_other', createdAt: 1, lastActiveAt: 2, sessions: [] });
    reminder.dueAt = 0;
    const before = texts(adapter).length;
    await bridge.service['fireDueReminders']();
    const output = texts(adapter).slice(before);
    assert.equal(output.length, 1, 'the reminder must be delivered once');
    assert.match(output[0].text, /Renew approval/);
    assert.deepEqual(output[0].target.atUsers, ['ou_owner'], 'the reminder is directed to its owner, not the chat’s current session owner');
  } finally { await bridge.dispose(); }
});

test('a failed group reminder wait keeps the owner for its next delivery attempt', async () => {
  const bridge = await makeBridge({ stateDir: join(sandbox, 'Retry') });
  try {
    const adapter = bridge.addAdapter('feishu');
    const chat = { channel: 'feishu', chatKey: 'oc_retry', chatType: 'group' };
    await bridge.inbound({ ...chat, senderKey: 'ou_original', text: '/remind 1h Confirm delivery' });
    const reminder = bridge.service['reminders'].list().find(r => r.chatKey === chat.chatKey);
    assert.ok(reminder);
    reminder.dueAt = 0;
    const original = adapter.sendText;
    let failed = false;
    adapter.sendText = async function (target, body) {
      if (body.includes('Confirm delivery')) {
        failed = true;
        // Simulate rejection before a transport request is dispatched, so
        // the saved reservation can be released for retry with the same owner.
        bridge.service['reminderReceipts'].releaseRemoved(reminder);
        throw new Error('temporary send failure');
      }
      return original.call(this, target, body);
    };
    bridge.seedBinding({ ...chat, sessionId: 'fixture', ownerKey: 'ou_next', createdAt: 1, lastActiveAt: 2, sessions: [] });
    const before = texts(adapter).length;
    await bridge.service['fireDueReminders']();
    assert.equal(texts(adapter).slice(before).length, 0);
    assert.equal(reminder.fired, undefined);
    adapter.sendText = original;
    await bridge.service['fireDueReminders']();
    const output = texts(adapter).slice(before);
    assert.equal(output.length, 1);
    assert.deepEqual(output[0].target.atUsers, ['ou_original']);
    assert.equal(reminder.fired, true);
  } finally { await bridge.dispose(); }
});

test('a group reminder keeps its saved owner after a restart and clock catch-up', async () => {
  const directory = join(sandbox, 'Recovered');
  const chat = { channel: 'feishu', chatKey: 'oc_saved', chatType: 'group' };
  const prior = await makeBridge({ stateDir: directory });
  try {
    prior.addAdapter('feishu');
    await prior.inbound({ ...chat, senderKey: 'ou_scheduled', text: '/remind 1h Send invoice' });
    const saved = prior.service['reminders'].list().find(r => r.chatKey === chat.chatKey);
    assert.ok(saved);
    // Keep the due record on disk, as it would be after a host restart or sleep.
    clearInterval(prior.service['reminderTimer']);
    const file = join(directory, 'reminders.json');
    const rows = prior.service['reminders'].list();
    assert.equal(rows.length, 1);
    const ready = rows.map(r => ({ ...r, dueAt: 1 }));
    replaceFile(file, JSON.stringify(ready));
  } finally { await prior.dispose(); }
  const restarted = await makeBridge({ stateDir: directory });
  try {
    const adapter = restarted.addAdapter('feishu');
    const restored = restarted.service['reminders'].list();
    assert.equal(restored.length, 1);
    assert.equal(restored[0].ownerKey, 'ou_scheduled');
    restarted.seedBinding({ ...chat, sessionId: 'fixture', ownerKey: 'ou_current', createdAt: 1, lastActiveAt: 2, sessions: [] });
    const before = texts(adapter).length;
    await restarted.service['fireDueReminders']();
    const sent = texts(adapter).slice(before);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].target.atUsers, ['ou_scheduled']);
  } finally { await restarted.dispose(); }
});

test('an interrupted reminder ledger cannot be treated as a saved completion', async () => {
  const directory = join(sandbox, 'LedgerFailure');
  const chat = { channel: 'feishu', chatKey: 'oc_ledger', chatType: 'group' };
  const bridge = await makeBridge({ stateDir: directory });
  try {
    const adapter = bridge.addAdapter('feishu');
    await bridge.inbound({ ...chat, senderKey: 'ou_original', text: '/remind 1h Keep receipt' });
    const reminder = bridge.service['reminders'].list().find(r => r.chatKey === chat.chatKey);
    assert.ok(reminder);
    reminder.dueAt = 0;
    // Model an interrupted ledger write while leaving transport reachable.
    // The already-saved primary file still has this reminder as unfired.
    bridge.service['reminders']['save'] = () => false;
    const deliveryCount = () => texts(adapter).filter(x => x.text.startsWith('⏰ Reminder:')).length;
    await bridge.service['fireDueReminders']();
    assert.equal(deliveryCount(), 1, 'fixture precondition: transport succeeded');
  } finally { await bridge.dispose(); }
  const reread = await makeBridge({ stateDir: directory });
  try {
    const restored = reread.service['reminders'].list().find(r => r.chatKey === chat.chatKey);
    assert.ok(restored);
    assert.notEqual(restored.fired, true, 'changing only the in-memory flag and dropping a failed save would fail this restart check');
  } finally { await reread.dispose(); }
});