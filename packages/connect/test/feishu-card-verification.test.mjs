import test from 'node:test';
import assert from 'node:assert/strict';
import { FeishuAdapter, buildButtonGrid } from '../lib/channels/feishu/index.js';

const options = [{ id:'a', label:'Open workspace' }, { id:'b', label:'Keep waiting' }, { id:'c', label:'Cancel' }];
const prompt = { title:'Follow-up', options };

// Diagnostic of the adapter's update/read-back decision; no network transport.
async function verify(t, shown, question = prompt) {
  const adapter = new FeishuAdapter({ appId:'fixture', appSecret:'fixture', transport:'websocket' });
  Object.assign(adapter, {
    async start() { this.handler = undefined; },
    async stop() { for (const entry of this.pendingChoices.values()) clearTimeout(entry.timer); this.pendingChoices.clear(); },
  });
  t.after(() => adapter.stop());
  const updates = [], reads = [];
  adapter.channel = { async updateCard(id) { updates.push(id); }, async recallMessage() {} };
  adapter.readCard = async id => { reads.push(id); return shown; };
  const result = await adapter['updateInPlace']('existing-card', { header:{}, elements:[] }, question);
  assert.deepEqual(updates, ['existing-card']);
  assert.deepEqual(reads, ['existing-card']);
  return result;
}
const labelsOf = question => buildButtonGrid(question.options, 2).flatMap(row => row.columns.flatMap(col => col.elements.map(el => el.text.content)));

test('a shorter read-back with every one of its labels in the new prompt cannot confirm it', async t => {
  const shortShown = { title:prompt.title, labels:['Open workspace', 'Keep waiting'] };
  assert.equal(await verify(t, shortShown), false);
});
test('a read-back with an extra fourth option cannot confirm a three-choice redraw', async t => {
  const shown = { title:prompt.title, labels:[...options.map(o=>o.label), 'A further choice'] };
  assert.equal(await verify(t, shown), false);
});
test('a full choice row in a different order is not the redraw requested', async t => {
  const shown = { title:prompt.title, labels:[...options.map(o=>o.label)].reverse() };
  assert.equal(await verify(t, shown), false);
});
test('the full rendered button set is accepted, including layout padding', async t => {
  const labels = labelsOf(prompt);
  assert.notDeepEqual(labels,[...options.map(o=>o.label)], 'the grid pads shorter button captions');
  assert.equal(await verify(t, { title:prompt.title, labels }), true);
});
test('the raw button captions for all rows are accepted without requiring padding', async t => {
  assert.equal(await verify(t, { title:prompt.title, labels:options.map(o=>o.label) }), true);
});
test('a duplicate label means the read-back is not the complete requested option order', async t => {
  const labels = ['Open workspace', 'Keep waiting', 'Keep waiting'];
  assert.equal(await verify(t, { title:prompt.title, labels }), false);
});
test('an unreadable label list is not confused with a complete card', async t => {
  assert.equal(await verify(t, { title:prompt.title, labels:null }), false);
});
