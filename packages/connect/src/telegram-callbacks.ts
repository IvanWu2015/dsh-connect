import { createHash } from "node:crypto";
import type { ChoiceContext, ChoicePrompt } from "./types.js";

/** Reuse the normal compact Telegram keyboard layout so menus and confirmations
 * can never exceed the platform's callback_data budget. Short stable tokens
 * address server-side state; the choice is still checked against the live card. */
export function wireChoices(prompt: ChoicePrompt, context?: ChoiceContext): { id: string; label: string; choice: string; versioned?: string }[] {
  return prompt.options.map((option, index) => {
    const logical = option.id;
    const versioned = context?.id !== undefined && context.generation !== undefined
      ? `v${context.generation.toString(36)}:${option.id}` : option.id;
    const gated = context?.id !== undefined && context.generation !== undefined;
    const explicitApproval = prompt.options.length === 2 && prompt.options[0]?.id === "confirm:yes" && prompt.options[1]?.id === "confirm:no"
      && (logical === "confirm:yes" || logical === "confirm:no");
    const id = context === undefined || explicitApproval ? logical
      : (() => {
        if (Buffer.byteLength(versioned, "utf8") <= 56) {
          // A stable logical id is safe only with a generation-scoped wire
          // token. Keeping the wire value opaque also prevents siblings with
          // the same id on different cards from spoofing each other.
          return `g${(context.generation ?? 0).toString(36)}:${createHash("sha256").update(context.id ?? "").update("\0").update(logical).digest("base64url").slice(0, 30)}`;
        }
        const digest = createHash("sha256").update(context.id ?? "").update("\0").update(logical).digest("base64url").slice(0, 30);
        // Include the keyboard's "choice:" prefix in the Telegram byte budget.
        return `q:${digest}:${index}`;
      })();
    return { id, label: option.label, choice: logical, ...(gated ? { versioned } : {}) };
  });
}

/** Split already-escaped HTML for the Bot API. Tags and entities are indivisible
 * and a closing tag is repeated/open tags reopened when wrapping a split block. */
export function splitTelegramStreamHtml(html: string, budget = 3900): string[] {
  if (!Number.isSafeInteger(budget) || budget < 64) throw new RangeError("Telegram HTML delivery budget is too small");
  const parts: string[] = [];
  const open: string[] = [];
  let body = "";

  const tail = () => open.slice().reverse().join("");
  const closingTag = (name: string) => String.fromCharCode(60) + "/" + name + String.fromCharCode(62);
  const flush = () => { if (body) { parts.push(body + tail()); body = open.join(""); } };
  const tag = /^<(\/?)([a-zA-Z][a-zA-Z\d]*)\b[^>]*>$/;
  const tokens = html.match(/<\/?[a-zA-Z][^>]*>|&(?:#\d+|#x[\da-fA-F]+|[a-zA-Z][a-zA-Z\d]+);|[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S]/g) ?? [];
  for (const token of tokens) {
    if (token.length > budget) throw new RangeError("one Telegram HTML token exceeds the delivery budget");
    const parsed = tag.exec(token);
    const closing = parsed?.[1] === "/" ? open.findIndex(t => t.toLowerCase() === `<${parsed[2].toLowerCase()}>`) : -1;
    if (closing >= 0) {
      const suffix = open.slice(closing + 1).reverse().map(t => closingTag(t.slice(1).toLowerCase())).join("") + token;
      if (body.length + suffix.length + closing * 6 > budget) flush();
      body += suffix;
      // Auto-closed inner tags disappear in this chunk with their parent.
      open.splice(closing);
      continue;
    }
    const openTag = Boolean(parsed && parsed[1] !== "/" && !token.endsWith("/>"));
    const reserve = openTag ? 6 : 0;
    if (body.length + token.length + tail().length + reserve > budget) flush();
    body += token;
    if (openTag) open.push(token);
  }
  flush();
  return parts;
}
export interface CallbackOwner { channel: string; chatKey: string; triggerMessageId: number; senderId: number; active: boolean; }
export function callbackMatches(owner: CallbackOwner | undefined, actual: { channel: string; chatKey: string; messageId: number; senderId: number }, allowed: (channel: string, chat: string, sender: string) => boolean): boolean {
  return owner?.active === true && owner.channel === actual.channel && owner.chatKey === actual.chatKey && owner.triggerMessageId === actual.messageId && owner.senderId === actual.senderId && allowed(owner.channel, owner.chatKey, String(owner.senderId));
}
