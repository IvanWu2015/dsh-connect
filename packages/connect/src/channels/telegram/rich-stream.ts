/** Render once, then split the Telegram HTML at atom boundaries. Opening and
 * closing tags are never emitted in separate API messages: each page closes
 * active formatting and the next one reopens it. A tag, entity, or surrogate
 * pair cannot be cut. Width is counted in JavaScript UTF-16 units, the Bot API
 * message-length limit. */
export function telegramRichPages(markdown: string, render: (source: string) => string, budget = 3900): string[] {
  if (!Number.isSafeInteger(budget) || budget < 64) throw new RangeError('invalid Telegram HTML budget');
  if (!markdown) return [];
  return splitTelegramRenderedHtml(render(markdown), budget);
}
function splitTelegramRenderedHtml(html: string, budget = 3900): string[] {
  if (!Number.isSafeInteger(budget) || budget < 64) throw new RangeError('invalid Telegram HTML budget');
  if (!html) return [];
  const tokens = html.match(/<\/?[a-z][a-z\d-]*(?:\s[^>]*)?>|&(?:#\d+|#x[\da-f]+|[a-z][a-zA-Z\d]+);|[\s\S]/gu) ?? [];
  const closingTags = new Set(['b', 'i', 'u', 'ins', 's', 'strike', 'del', 'span', 'tg-spoiler', 'tg-emoji', 'a', 'code', 'pre', 'blockquote']);
  const pages: string[] = [], open: Array<[string, string]> = []; let page = '';
  const close = () => open.slice().reverse().map(([name]) => `</${name}>`).join('');
  for (const token of tokens) {
    const tag = /^<(\/?)([a-z][a-z\d-]*)(?:\s[^>]*)?>$/i.exec(token);
    const name = tag?.[2].toLowerCase() ?? '';
    const end = tag?.[1] === '/';
    const start = Boolean(tag && !end && !token.endsWith('/>') && closingTags.has(name));
    const wanted = start ? close().length + token.length : 0;
    if (token.length + wanted > budget) throw new RangeError('one Telegram HTML token exceeds the page budget');
    if (page.length + token.length + close().length + wanted > budget) {
      if (/^\s$/.test(token)) {
        if (page.length + token.length + close().length <= 4096) { page += token; continue; }
      }
      if (page) pages.push(page + close());
      page = open.map(([, spelling]) => spelling).join('');
    }
    page += token;
    if (end && open.length > 0) {
      if (open.at(-1)![0] === name) open.pop();
      else {
        const prior = open.findLastIndex(([key]) => key === name);
        if (prior >= 0) open.splice(prior, 1);
      }
    } else if (start) open.push([name, token]);
  }
  if (page) pages.push(page + close());
  return pages;
}
