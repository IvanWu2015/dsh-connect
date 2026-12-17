import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitTelegramOutbound } from '../lib/telegram-outbound.js';

test('outbound text limits count the full message and keep surrogate pairs intact', () => {
  const input='a😀b'.repeat(1800);
  for (const limit of [64,100,170,3900]) {
    const pages=splitTelegramOutbound(input,limit);
    assert.equal(pages.join(''),input);
    for (const page of pages) {
      assert.ok(page.length>0&&page.length<=limit);
      assert.ok(!/^[\uDC00-\uDFFF]/.test(page)&&!/[\uD800-\uDBFF]$/.test(page));
    }
  }
});
