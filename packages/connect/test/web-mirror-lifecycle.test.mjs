import test from 'node:test';
import assert from 'node:assert/strict';
import { WebAdapter } from '../lib/channels/web/index.js';

function setup(t) {
  const rows = new Map(), listeners = new Set();
  const store = {
    put(row) { rows.set(row.channel + '\0' + row.chatKey, row); for (const fn of listeners) fn(row, 'update'); },
    deleteMock(channel, chatKey) {
      const row = rows.get(channel + '\0' + chatKey);
      const existed = rows.delete(channel + '\0' + chatKey);
      if (existed) for (const fn of listeners) fn(row, 'delete');
    },
    list: () => [...rows.values()], onChange: fn => { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const adapter = new WebAdapter(store, { pollIntervalMs: 60_000 });
  t.after(async () => { await adapter.stop(); listeners.clear(); });
  const row = (chatKey, id) => ({ channel:'feishu', chatKey, chatType:'p2p', sessionId:id, ownerKey:'owner', createdAt:1, lastActiveAt:1, sessions:[], webMirrorSessionId:id });
  return { store, adapter, rows, row };
}

test('removing a mirror needs no restart to stop advertising that session as mirrored', async t => {
  const { adapter, store, row } = setup(t);
  await adapter.start();
  store.put(row('one', 'session-from-chat'));
  assert.equal(adapter.getMirrorSource('session-from-chat'), 'feishu:one');
  // Unmirror the chat while retaining its session. This also occurs when the
  // chat is reset while its actual active session stays available.
  store.put({ ...row('one', 'session-from-chat'), webMirrorSessionId: undefined });
  assert.equal(adapter.isSessionMirrored('session-from-chat'), false);
  assert.equal(adapter.getMirrorSource('session-from-chat'), undefined);
});

test('a retired mirror cannot remain attributed to a chat after deleting its binding', async t => {
  const { adapter, store, row } = setup(t);
  await adapter.start();
  store.put(row('one', 'mirror-1'));
  assert.equal(adapter.isSessionMirrored('mirror-1'), true);
  store.deleteMock('feishu', 'one');
  assert.equal(adapter.isSessionMirrored('mirror-1'), false);
  assert.equal(adapter.getMirrorSource('mirror-1'), undefined);
});

test('a mirror rebound to a new chat updates instead of retaining the obsolete owner', async t => {
  const { adapter, store, row, rows } = setup(t);
  await adapter.start();
  store.put(row('one', 'mirror-shared'));
  rows.set('feishu\0two', row('two', 'mirror-shared'));
  adapter['scanForMirrors']();
  assert.equal(adapter.getMirrorSource('mirror-shared'), 'feishu:two');
});
