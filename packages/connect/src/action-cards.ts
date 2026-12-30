/**
 * Chat-side bridge for DSH 0.4 optional action cards.
 *
 * DSH stores a proposal as an `action-card` fenced block at the end of a final
 * answer and exposes its admitted state through the optional `actionCards`
 * Host service. The Web client renders kind-specific buttons; chat has no such
 * per-kind UI, so this module maps the shipped kinds to one safe primary action
 * (plus dismissal) and leaves unknown kinds as information + a Web-side hint.
 */

export interface ActionCardProposal {
  readonly cardId: string;
  readonly turn?: number;
  readonly action: string;
  readonly title: string;
  readonly brief: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export interface ActionCardDecision {
  readonly cardId: string;
  readonly action: string;
  readonly phase: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface ActionCardView {
  readonly proposals: Readonly<Record<string, ActionCardProposal>>;
  readonly decisions: Readonly<Record<string, ActionCardDecision>>;
}

export type ActionCardResult =
  | { readonly status: "accepted" }
  | { readonly status: "settled"; readonly decision: ActionCardDecision }
  | { readonly status: "refused"; readonly reason: string }
  | { readonly status: "unconfirmed"; readonly reason: string };

/** Structural face of the optional `ctx.actionCards` Host service. */
export interface ActionCardsLike {
  view(session: unknown): ActionCardView;
  act(agent: unknown, cardId: string, verb: string, payload?: Record<string, unknown>): Promise<ActionCardResult>;
}

export type ActionCardLabel = "enable" | "approve" | "create" | "retry" | "undo" | "restore" | "cancel";

export interface ActionCardPlan {
  readonly verb: string;
  readonly label: ActionCardLabel;
  readonly payload?: Record<string, unknown>;
  readonly canDismiss: boolean;
}

// The Host lowercases the first word of a fence info string and accepts an
// info suffix (`action-card:...`). Match that admission rule so a card DSH
// accepted cannot leak its raw JSON because we expected only lowercase exact.
const OPEN_FENCE = /^ {0,3}(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})[ \t]*action-card(?![A-Za-z0-9_-])/i;
const CLOSE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

function openingFence(line: string): { char: string; length: number } | undefined {
  const match = OPEN_FENCE.exec(line);
  if (match === null) return undefined;
  return { char: match[1][0], length: match[1].length };
}

function closesFence(line: string, char: string, length: number): boolean {
  const match = CLOSE_FENCE.exec(line);
  if (match === null) return false;
  return match[1][0] === char && match[1].length >= length;
}

/**
 * Whether a partial line could still become an `action-card` opening fence.
 * This lets the live stream pass ordinary text through immediately instead of
 * buffering every line until a newline arrives.
 */
function couldStartActionCard(partial: string): boolean {
  let i = 0;
  let spaces = 0;
  while (i < partial.length && partial[i] === " " && spaces < 4) {
    i += 1;
    spaces += 1;
  }
  if (spaces > 3) return false;
  if (i === partial.length) return true;
  // Optional list-item marker.
  if (partial[i] === "-" || partial[i] === "+" || partial[i] === "*") {
    i += 1;
    if (i === partial.length) return true;
    if (partial[i] !== " ") return false;
    while (i < partial.length && partial[i] === " ") i += 1;
  } else if (/\d/.test(partial[i])) {
    while (i < partial.length && /\d/.test(partial[i])) i += 1;
    if (i === partial.length) return true;
    if (partial[i] !== "." && partial[i] !== ")") return false;
    i += 1;
    if (i === partial.length) return true;
    if (partial[i] !== " ") return false;
    while (i < partial.length && partial[i] === " ") i += 1;
  }
  if (i === partial.length) return true;
  if (partial[i] !== "`" && partial[i] !== "~") return false;
  const fence = partial[i];
  let run = 0;
  while (i < partial.length && partial[i] === fence) {
    i += 1;
    run += 1;
  }
  if (run < 3) return i === partial.length;
  while (i < partial.length && (partial[i] === " " || partial[i] === "\t")) i += 1;
  if (i === partial.length) return true;
  const rest = partial.slice(i);
  const lower = rest.toLowerCase();
  const word = "action-card";
  return lower.length <= word.length && word.startsWith(lower)
    || lower.startsWith(word) && (lower.length === word.length || !/[a-z0-9_-]/.test(lower[word.length] ?? ""));
}

/**
 * Live-stream filter for answer text: drops complete `action-card` fences
 * even when their opening/closing marker is split across chunks. Like
 * {@link stripActionCardBlocks}, an unclosed fence is released at stream end
 * rather than silently swallowing the remaining answer.
 */
export async function* omitActionCardBlocks(chunks: AsyncIterable<string>): AsyncIterable<string> {
  let pending = "";
  let inCard = false;
  let raw = "";
  let normalLine = false;
  let fence: { char: string; length: number } | undefined;
  const lineBody = (line: string): string => line.replace(/\r?\n$/, "");
  for await (const chunk of chunks) {
    pending += chunk;
    for (;;) {
      if (inCard) {
        const nl = pending.indexOf("\n");
        if (nl === -1) break; // a closing fence can itself be split across chunks
        const line = pending.slice(0, nl + 1);
        pending = pending.slice(nl + 1);
        raw += line;
        if (fence !== undefined && closesFence(lineBody(line), fence.char, fence.length)) {
          inCard = false;
          raw = "";
          fence = undefined;
        }
        continue;
      }
      if (normalLine) {
        const nl = pending.indexOf("\n");
        if (nl === -1) {
          if (pending !== "") {
            yield pending;
            pending = "";
          }
          break;
        }
        const line = pending.slice(0, nl + 1);
        pending = pending.slice(nl + 1);
        normalLine = false;
        yield line;
        continue;
      }
      const nl = pending.indexOf("\n");
      if (nl !== -1) {
        const line = pending.slice(0, nl + 1);
        pending = pending.slice(nl + 1);
        const opening = openingFence(lineBody(line));
        if (opening !== undefined) {
          inCard = true;
          fence = opening;
          raw = line;
          continue;
        }
        yield line;
        continue;
      }
      if (pending !== "" && !couldStartActionCard(pending)) {
        yield pending;
        pending = "";
        normalLine = true;
      }
      break;
    }
  }
  // EOF is also a line boundary: a closing fence at the very end of a normal
  // token stream has no trailing newline. Treat that as a completed card;
  // only a genuinely unclosed fence is released so it cannot hide the answer.
  if (inCard) {
    if (fence !== undefined && closesFence(lineBody(pending), fence.char, fence.length)) raw = "";
    if (raw + pending !== "") yield raw + pending;
  } else if (pending !== "") yield pending;
}

/**
 * Remove valid-looking `action-card` fenced blocks from answer text. An
 * unclosed fence is left intact (rather than eating the rest of an answer).
 */
export function stripActionCardBlocks(text: string): string {
  // Preserve every byte outside removed blocks (including CRLF and intentional
  // indentation/blank lines). Only the card lines themselves may disappear.
  const lines = text.split("\n");
  const kept: string[] = [];
  let raw: string[] = [];
  let fence: { char: string; length: number } | undefined;
  for (const line of lines) {
    const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (fence === undefined) {
      const opening = openingFence(bare);
      if (opening !== undefined) {
        fence = opening;
        raw = [line];
        continue;
      }
      kept.push(line);
    } else if (closesFence(bare, fence.char, fence.length)) {
      fence = undefined;
      raw = [];
    } else {
      raw.push(line);
    }
  }
  if (fence !== undefined) kept.push(...raw);
  return kept.join("\n");
}

/**
 * Decide the single primary action chat can offer, if the kind/state is known.
 * This intentionally mirrors only the shipped kinds; an unknown kind is never
 * guessed at, because verb names and payloads are kind-owned.
 */
export function actionCardPlan(proposal: ActionCardProposal, decision: ActionCardDecision | undefined): ActionCardPlan | undefined {
  const phase = decision?.phase;
  if (proposal.action === "enable_official_plugin") {
    if (phase === "enabled" || phase === "already-enabled" || phase === "dismissed") return undefined;
    const pending = decision?.data?.pendingBuilds;
    if (Array.isArray(pending) && pending.length > 0) {
      return { verb: "approve", label: "approve", canDismiss: true };
    }
    return { verb: "enable", label: phase === "failed" || phase === "unconfirmed" ? "retry" : "enable", canDismiss: true };
  }
  if (proposal.action === "create_personalized_page") {
    const slot = proposal.details.slot;
    const payload = typeof slot === "string" && slot !== "" ? { slot } : undefined;
    const create = (label: "create" | "retry"): ActionCardPlan | undefined =>
      payload === undefined ? undefined : { verb: "create", label, payload, canDismiss: true };
    if (phase === undefined) return create("create");
    if (phase === "dismissed") return undefined;
    if (phase === "cancelled" || phase === "failed" || phase === "interrupted" || phase === "unconfirmed") return create("retry");
    if (phase === "installed" || phase === "kept") return { verb: "undo", label: "undo", canDismiss: false };
    if (phase === "removed") return { verb: "restore", label: "restore", canDismiss: false };
    if (phase === "creating") return { verb: "cancel", label: "cancel", canDismiss: false };
    // `installing` is deliberately not interruptible; background work owns it.
    return undefined;
  }
  return undefined;
}
