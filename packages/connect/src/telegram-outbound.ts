/** Standalone delivery pages. Surrogate pairs remain intact and the source
 * sequence is never repeated for a retry. Rich HTML is not sent through this
 * byte-blind text partitioner. */
export function splitTelegramOutbound(input: string, limit = 3900): string[] {
  if (!Number.isSafeInteger(limit) || limit < 8) throw new RangeError('invalid Telegram outbound limit');
  const units = input.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S]/g) ?? [];
  if (input.length > 0 && units.length === 0) throw new RangeError('invalid Telegram outbound text');
  const parts: string[] = []; let page = '';
  for (const unit of units) {
    if (page && page.length + unit.length > limit) { parts.push(page); page = ''; }
    page += unit;
  }
  if (page) parts.push(page);
  return parts;
}
