import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  actionCardPlan,
  omitActionCardBlocks,
  stripActionCardBlocks,
} from "../lib/action-cards.js";
import { makeBridge, waitFor } from "./bridge-harness.mjs";

const proposal = {
  cardId: "card-1",
  turn: 1,
  action: "enable_official_plugin",
  title: "Terminal plugin",
  brief: "Adds a terminal panel.",
  details: { name: "@deepseek-ai/example" },
};

test("stripActionCardBlocks removes the card block, keeps prose and normal code fences", () => {
  const answer = [
    "The answer first.",
    "",
    "```action-card",
    '{"action":"enable_official_plugin","title":"A","brief":"B","details":{"name":"x"}}',
    "```",
    "",
    "A normal example:",
    "",
    "```ts",
    "const x = 1;",
    "```",
    "",
  ].join("\n");
  const stripped = stripActionCardBlocks(answer);
  assert.match(stripped, /^The answer first\./);
  assert.match(stripped, /```ts\nconst x = 1;\n```/);
  assert.equal(stripped.includes("action-card"), false);
  assert.equal(stripped.includes('"enable_official_plugin"'), false);

  const unclosed = "Keep this.\n\n```action-card\n{\"action\":\"x\"}";
  assert.equal(stripActionCardBlocks(unclosed), unclosed, "an unclosed fence must not eat the rest of the answer");
});

async function* chunksOf(...parts) {
  yield* parts;
}

async function collect(iterable) {
  let out = "";
  for await (const chunk of iterable) out += chunk;
  return out;
}

test("live streaming hides an action-card fence split across chunks without delaying ordinary text", async () => {
  const chunks = ["Hello", " world", "\n\n``", "`action-card\n{\"x\":1}\n``", "`\n\nAfter\n", "still ordinary"];
  const iterator = omitActionCardBlocks(chunksOf(...chunks))[Symbol.asyncIterator]();
  assert.deepEqual(await iterator.next(), { value: "Hello", done: false });
  assert.deepEqual(await iterator.next(), { value: " world", done: false });
  let rest = "";
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    rest += next.value;
  }
  assert.equal(rest.includes("action-card"), false);
  assert.equal(rest.includes('"x":1'), false);
  assert.ok(rest.includes("After"));
  assert.ok(rest.includes("still ordinary"));

  const normal = await collect(omitActionCardBlocks(chunksOf("```ts\nconst x = 1;\n```\n")));
  assert.equal(normal, "```ts\nconst x = 1;\n```\n");
});

test("live filtering drops a closing fence at EOF and strip preserves non-card formatting", async () => {
  const answer = 'The answer.\n\n```action-card\n{"action":"x"}\n```';
  const live = await collect(omitActionCardBlocks(chunksOf(answer)));
  assert.equal(live.includes('"action":"x"'), false, "a completed card with no trailing newline leaked into the live stream");
  assert.equal(live.includes("The answer."), true);
  const upper = await collect(omitActionCardBlocks(chunksOf("Upper.\n``", "`Action-Card:primary\n{\"x\":1}\n```\nAfter")));
  assert.equal(upper.includes('"x":1'), false, "a host-admissible mixed-case card fence leaked");
  assert.equal(upper.includes("After"), true);

  const formatted = "    indented first line\n\n\n\nEnd\n\n```action-card\n{}\n```\n\nAfter";
  assert.equal(stripActionCardBlocks(formatted), "    indented first line\n\n\n\nEnd\n\n\nAfter");
});

test("an expired action-card revive redraws the prompt and never dismisses the card", async () => {
  const work = mkdtempSync(join(tmpdir(), "dsh-connect-action-revive-"));
  const previous = process.cwd();
  process.chdir(work);
  const answer = 'Answer.\n\n```action-card\n{"action":"enable_official_plugin","title":"Recover me","brief":"Brief","details":{"name":"@deepseek-ai/example"}}\n```';
  const bridge = await makeBridge({ stateDir: join(work, "state"), language: "en", planFor: { answer } });
  try {
    const adapter = bridge.addAdapter("feishu");
    const calls = [];
    bridge.ctx.provide("actionCards", {
      view: (session) => ({ proposals: session.seq > 0 ? { [proposal.cardId]: { ...proposal, title: "Recover me" } } : {}, decisions: {} }),
      act: async (_agent, _cardId, verb) => {
        calls.push(verb);
        return { status: "settled", decision: { cardId: proposal.cardId, action: proposal.action, phase: "enabled" } };
      },
    });
    const prompts = [];
    adapter.promptChoice = async (target, prompt, updateMessageId) => {
      prompts.push({ target, prompt, updateMessageId });
      return prompts.length === 1
        ? { choice: "revive", messageId: "expired-card" }
        : { choice: "action:run", messageId: "expired-card" };
    };
    await bridge.inbound({ channel: "feishu", chatKey: "dm", senderKey: "user", text: "go", replyRef: "m1" });
    assert.ok(await waitFor(() => calls.length === 1, 3000));
    assert.deepEqual(calls, ["enable"], "revive was treated as the dismiss verb");
    assert.equal(prompts.length, 2, "the prompt was not redrawn after revive");
    assert.equal(prompts[1].updateMessageId, "expired-card", "revive did not redraw the same card");
  } finally {
    await bridge.dispose();
    process.chdir(previous);
    rmSync(work, { recursive: true, force: true });
  }
});

test("actionCardPlan maps the shipped kinds to one safe verb and handles their phases", () => {
  assert.deepEqual(actionCardPlan(proposal, undefined), { verb: "enable", label: "enable", canDismiss: true });
  assert.deepEqual(actionCardPlan(proposal, { cardId: "card-1", action: proposal.action, phase: "failed" }), {
    verb: "enable", label: "retry", canDismiss: true,
  });
  assert.deepEqual(
    actionCardPlan(proposal, {
      cardId: "card-1", action: proposal.action, phase: "failed", data: { pendingBuilds: ["esbuild"] },
    }),
    { verb: "approve", label: "approve", canDismiss: true },
  );
  assert.equal(actionCardPlan(proposal, { cardId: "card-1", action: proposal.action, phase: "enabled" }), undefined);

  const page = {
    ...proposal,
    cardId: "card-2",
    action: "create_personalized_page",
    details: { slot: "sidebar-right" },
  };
  assert.deepEqual(actionCardPlan(page, undefined), {
    verb: "create", label: "create", payload: { slot: "sidebar-right" }, canDismiss: true,
  });
  assert.equal(actionCardPlan(page, { cardId: "card-2", action: page.action, phase: "installing" }), undefined);
  assert.equal(actionCardPlan(page, { cardId: "card-2", action: page.action, phase: "installed" })?.verb, "undo");
  assert.equal(actionCardPlan(page, { cardId: "card-2", action: page.action, phase: "removed" })?.verb, "restore");
  assert.equal(actionCardPlan(page, { cardId: "card-2", action: page.action, phase: "cancelled" })?.label, "retry");
  assert.equal(actionCardPlan({ ...proposal, action: "unknown-third-party-kind" }, undefined), undefined);
});

test("an invited team member cannot execute a host-changing action card from chat", async () => {
  const work = mkdtempSync(join(tmpdir(), "dsh-connect-action-card-role-"));
  const previous = process.cwd();
  process.chdir(work);
  const answer = 'Answer.\n\n```action-card\n{"action":"enable_official_plugin","title":"Privileged card","brief":"Changes host","details":{"name":"@deepseek-ai/example"}}\n```';
  const bridge = await makeBridge({ stateDir: join(work, "state"), language: "en", config: { channels: [], teamMode: true, allowUsers: ["owner"] }, planFor: { answer } });
  try {
    const adapter = bridge.addAdapter("feishu");
    const invite = bridge.service.team.createInvite({ channel: "feishu", role: "member", createdBy: "owner", ttlMs: 60_000 });
    assert.ok(invite);
    assert.equal(bridge.service.team.redeemInvite("feishu", "member", invite.code).ok, true);
    const acts = [];
    bridge.ctx.provide("actionCards", {
      view: (session) => ({ proposals: session.seq > 0 ? { [proposal.cardId]: { ...proposal, action: "enable_official_plugin", title: "Privileged card", brief: "Changes host", details: { name: "@deepseek-ai/example" } } } : {}, decisions: {} }),
      act: async (_agent, _cardId, verb) => { acts.push(verb); return { status: "accepted" }; },
    });
    let prompts = 0;
    adapter.promptChoice = async () => { prompts += 1; return { choice: "action:run", messageId: "bad" }; };
    await bridge.inbound({ channel: "feishu", chatKey: "dm-member", senderKey: "member", text: "run", replyRef: "m1" });
    assert.ok(await waitFor(() => adapter.sent.some((entry) => entry.kind === "text" && entry.text.includes("only by a team owner or admin")), 3000));
    assert.equal(prompts, 0, "an ordinary team member was offered the global host operation");
    assert.deepEqual(acts, []);
  } finally {
    await bridge.dispose();
    process.chdir(previous);
    rmSync(work, { recursive: true, force: true });
  }
});

test("a completed turn offers the new action card, strips its JSON block, and performs the tapped verb", async () => {
  const work = mkdtempSync(join(tmpdir(), "dsh-connect-action-cards-"));
  const previous = process.cwd();
  process.chdir(work);
  const actionBlock = '```action-card\n{"action":"enable_official_plugin","title":"Terminal plugin","brief":"Adds a terminal panel.","details":{"name":"@deepseek-ai/example"}}\n```';
  const answer = `The answer first.\n\n${actionBlock}`;
  const bridge = await makeBridge({
    stateDir: join(work, "state"),
    language: "en",
    planFor: { answer },
  });
  try {
    const adapter = bridge.addAdapter("feishu");
    const decisions = {};
    const actions = [];
    bridge.ctx.provide("actionCards", {
      view: (session) => ({
        proposals: session.seq > 0 ? { [proposal.cardId]: proposal } : {},
        decisions,
      }),
      act: async (agent, cardId, verb, payload) => {
        actions.push([agent.id, cardId, verb, payload]);
        return {
          status: "settled",
          decision: { cardId, action: proposal.action, phase: "enabled", data: {} },
        };
      },
    });
    const prompts = [];
    adapter.promptChoice = async (target, prompt) => {
      prompts.push({ target, prompt });
      return { choice: "action:run", messageId: "action-card-1" };
    };

    await bridge.inbound({ channel: "feishu", chatKey: "dm", senderKey: "user", text: "make it", replyRef: "m1" });
    assert.ok(await waitFor(() => actions.length === 1, 3000), "the tapped action never reached the host service");
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].prompt.title, proposal.title);
    assert.equal(prompts[0].prompt.description, proposal.brief);
    assert.deepEqual(prompts[0].prompt.options.map((option) => option.label), ["Enable", "Not now"]);
    assert.deepEqual(actions[0].slice(1), [proposal.cardId, "enable", undefined]);
    assert.equal(actions[0][0], [...bridge.registry.keys()][0]);

    const rendered = JSON.stringify(adapter.sent.map((entry) => entry.markdown ?? entry.text ?? ""));
    assert.equal(rendered.includes("```action-card"), false, "raw action-card JSON leaked into the answer");
    assert.equal(rendered.includes(proposal.title), true);
    assert.ok(adapter.sent.some((entry) => entry.kind === "text" && entry.text.includes("enabled")));
  } finally {
    await bridge.dispose();
    process.chdir(previous);
    rmSync(work, { recursive: true, force: true });
  }
});
