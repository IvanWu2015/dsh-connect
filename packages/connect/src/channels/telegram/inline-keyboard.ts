import type { ChoiceOption } from '../../types.js';

/** Build an inline keyboard with an explicit wire prefix. The callback data in
 * Bot API messages has a 64 UTF-8 byte budget including that prefix; keep the
 * prefix close to the buttons rather than trusting callers to remember it. */
export function buildInlineKeyboard(options: readonly ChoiceOption[], columnsPerRow: number, prefix = 'choice:'): unknown {
  const rows: unknown[][] = [];
  for (let i = 0; i < options.length; i += columnsPerRow) {
    const group = options.slice(i, i + columnsPerRow);
    rows.push(group.map(option => {
      if (Buffer.byteLength(prefix + option.id, 'utf8') > 64) throw new RangeError('Telegram callback data exceeds 64 UTF-8 bytes');
      return { text: option.label, callback_data: prefix + option.id };
    }));
  }
  return { inline_keyboard: rows };
}
