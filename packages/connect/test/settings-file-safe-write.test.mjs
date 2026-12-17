import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSettingsService } from '../lib/settings/settings-service.js';

function fileFor(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'connect-settings-file-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return path.join(dir,'settings.json');
}
test('an unreadable first-generation fallback file is not overwritten', async t => {
  const file=fileFor(t);
  fs.writeFileSync(file,'{"channels":[','utf8');
  const service=createSettingsService({statePath:file});
  await assert.rejects(Promise.resolve().then(()=>service.save({channels:['feishu']})));
  assert.equal(fs.readFileSync(file,'utf8'),'{"channels":[');
});
test('corrupt settings can be read from the preceding generation without overwriting damaged bytes', async t => {
  const file=fileFor(t);
  const first=createSettingsService({statePath:file});
  await first.save({channels:['feishu'], language:'en'});
  await first.save({channels:['telegram'], language:'en'});
  const damaged='{"channels":[';
  fs.writeFileSync(file,damaged,'utf8');
  const reopening=createSettingsService({statePath:file});
  assert.deepEqual((await reopening.get()).config.channels,['feishu']);
  await assert.rejects(Promise.resolve().then(()=>reopening.save({language:'zh'})));
  assert.equal(fs.readFileSync(file,'utf8'),damaged);
});
