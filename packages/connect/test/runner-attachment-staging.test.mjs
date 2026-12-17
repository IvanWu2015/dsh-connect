import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRunner, resolveConnectConfig } from '../lib/runner.js';

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-staged-attachments-'));
process.chdir(sandbox);
process.on('exit', () => { try { process.chdir(tmpdir()); rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* runtime cleanup is best effort */ } });

async function fixture(t, name) {
  const root = join(sandbox, name);
  mkdirSync(root);
  const handles = [];
  const bindings = { get: () => undefined, put() {}, onChange: () => () => {} };
  const adapter = { id: 'fixture', supportsChoices: false, async sendText() {}, async sendCard() {}, async streamText() {} };
  t.after(() => {
    for (const dispose of handles) dispose?.();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const runner = new AgentRunner({ get() {}, effect(fn) { const dispose = fn(); handles.push(dispose); return dispose; } }, resolveConnectConfig({ workDir: root }), 'fixture', 'chat', 'group', adapter, bindings);
  return { root, runner };
}

test('two files with the same display name must keep distinct on-disk contents when staged', async t => {
  const { root, runner } = await fixture(t, 'duplicate-file-staging');
  const firstDir = join(root, 'first'), secondDir = join(root, 'second');
  mkdirSync(firstDir); mkdirSync(secondDir);
  const first = join(firstDir, 'report.pdf'), second = join(secondDir, 'report.pdf');
  writeFileSync(first, 'first report'); writeFileSync(second, 'second report');
  const stageFiles = runner['stageFiles'];
  const staged = await stageFiles.call(runner, [first, second]);
  assert.equal(staged.length, 2);
  assert.deepEqual(staged.map(path => readFileSync(path, 'utf8')).sort(), ['first report', 'second report'], 'one input replaced the other in the shared staging directory');
});

test('later messages must not overwrite images an earlier turn can still read', async t => {
  const { root, runner } = await fixture(t, 'duplicate-image-staging');
  const firstDir = join(root, 'first'), secondDir = join(root, 'second');
  mkdirSync(firstDir); mkdirSync(secondDir);
  const first = join(firstDir, 'photo.png'), second = join(secondDir, 'photo.png');
  writeFileSync(first, 'first image'); writeFileSync(second, 'second image');
  const prior = await runner['stageImages']([first]);
  const later = await runner['stageImages']([second]);
  assert.equal(prior.length, 1); assert.equal(later.length, 1);
  assert.equal(readFileSync(prior[0], 'utf8'), 'first image', `the newer turn changed an attachment that the first turn was handed (${prior[0]} vs ${later[0]})`);
  assert.equal(readFileSync(later[0], 'utf8'), 'second image');
});

test('a previous symlink in the shared staging location cannot redirect a new attachment', async t => {
  const { root, runner } = await fixture(t, 'symlink-staging');
  const outside = join(root, 'outside.txt'), image = join(sandbox, 'photo.png');
  writeFileSync(outside, 'do not replace'); writeFileSync(image, 'replacement');
  const staging = join(root, '.dsh-connect-images'); mkdirSync(staging);
  const { symlinkSync } = await import('node:fs');
  try { symlinkSync(outside, join(staging, 'photo.png')); }
  catch { t.skip('symlink creation is unavailable on this filesystem'); return; }
  const staged = await runner['stageImages']([image]);
  assert.equal(readFileSync(outside, 'utf8'), 'do not replace', 'staging followed an existing link and modified a file outside the task workspace');
  assert.equal(readFileSync(staged[0], 'utf8'), 'replacement');
});
