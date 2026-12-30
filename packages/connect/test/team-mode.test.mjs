import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeBridge, waitFor } from "./bridge-harness.mjs";
import { baseChatId, userScopedChatKey } from "../lib/chat-key.js";

function sentTexts(adapter) {
  return adapter.sent.filter((entry) => entry.kind === "text").map((entry) => entry.text);
}

async function withBridge(options, run) {
  const work = mkdtempSync(join(tmpdir(), "dsh-connect-team-mode-"));
  const previous = process.cwd();
  process.chdir(work);
  const bridge = await makeBridge({ stateDir: join(work, "state"), ...options });
  try {
    const adapter = bridge.addAdapter("feishu");
    await run({ bridge, adapter, work });
  } finally {
    await bridge.dispose();
    process.chdir(previous);
    rmSync(work, { recursive: true, force: true });
  }
}

const TEAM = { language: "en", config: { channels: [], teamMode: true, allowUsers: ["owner"] } };

async function ownerInvite({ bridge, adapter }, text = "/invite") {
  const before = adapter.sent.length;
  await bridge.inbound({ channel: "feishu", chatKey: "dm-owner", senderKey: "owner", text, replyRef: `invite-${before}` });
  assert.ok(await waitFor(() => adapter.sent.length > before, 2000), "owner /invite produced no reply");
  const reply = sentTexts(adapter).findLast((entry) => entry.includes("Invite code:"));
  assert.ok(reply, `no invite reply in: ${JSON.stringify(sentTexts(adapter))}`);
  return /Invite code: ([A-Z0-9-]{9})/.exec(reply)[1];
}

test("team mode drops strangers, but a single-use invite admits them at runtime", async () => {
  await withBridge(TEAM, async (ctx) => {
    const { bridge, adapter } = ctx;
    // A non-member's ordinary message is still gated off.
    await bridge.inbound({ channel: "feishu", chatKey: "dm-stranger", senderKey: "stranger", text: "hello?", replyRef: "s1" });
    assert.equal(adapter.sent.length, 0);
    assert.equal(bridge.service["runners"].size, 0);

    const code = await ownerInvite(ctx);
    assert.equal(bridge.service.team.member("feishu", "stranger"), undefined);

    // Single-use: first stranger joins, second cannot reuse the code.
    await bridge.inbound({ channel: "feishu", chatKey: "dm-stranger", senderKey: "stranger", text: `/join ${code}`, replyRef: "j1" });
    assert.match(sentTexts(adapter).at(-1), /joined the team as Member/i);
    assert.equal(bridge.service.team.member("feishu", "stranger")?.role, "member");

    await bridge.inbound({ channel: "feishu", chatKey: "dm-other", senderKey: "other", text: `/join ${code}`, replyRef: "j2" });
    assert.match(sentTexts(adapter).at(-1), /invalid, expired, or already used/i);
    assert.equal(bridge.service.team.member("feishu", "other"), undefined);

    // Now the joined member reaches the real runner and gets a real (scripted) turn.
    await bridge.inbound({ channel: "feishu", chatKey: "dm-stranger", senderKey: "stranger", text: "hello", replyRef: "t1" });
    assert.ok(await waitFor(() => bridge.service.team.usageFor("feishu", "stranger").turns === 1, 3000), "joined member's turn was not recorded");
    assert.ok(bridge.counts.creates >= 1);
    assert.ok(sentTexts(adapter).some((text) => text.includes("Received")));
  });
});

test("members, role, kick, usage and quota work and quota stops the next turn", async () => {
  await withBridge(TEAM, async (ctx) => {
    const { bridge, adapter } = ctx;
    const code = await ownerInvite(ctx);
    await bridge.inbound({ channel: "feishu", chatKey: "dm-bob", senderKey: "bob", text: `/join ${code}`, replyRef: "j1" });
    assert.match(sentTexts(adapter).at(-1), /joined the team as Member/i);

    // `/members` lists the joined member; `/usage` includes them after one turn.
    let before = adapter.sent.length;
    await bridge.inbound({ channel: "feishu", chatKey: "dm-owner", senderKey: "owner", text: "/members", replyRef: "m1" });
    assert.ok(await waitFor(() => adapter.sent.length > before, 2000));
    assert.match(sentTexts(adapter).at(-1), /Team members \(2\)[\s\S]*owner[\s\S]*bob/);

    await bridge.inbound({ channel: "feishu", chatKey: "dm-bob", senderKey: "bob", text: "hello", replyRef: "t1" });
    assert.ok(await waitFor(() => bridge.service.team.usageFor("feishu", "bob").turns === 1, 3000));
    const used = bridge.service.team.usageFor("feishu", "bob");
    assert.equal(used.inputTokens, 1234);
    assert.equal(used.outputTokens, 56);

    before = adapter.sent.length;
    await bridge.inbound({ channel: "feishu", chatKey: "dm-owner", senderKey: "owner", text: "/usage 1", replyRef: "u1" });
    assert.ok(await waitFor(() => adapter.sent.length > before, 2000));
    assert.match(sentTexts(adapter).at(-1), /Usage \(last 1 day[\s\S]*bob[\s\S]*tokens/);

    // A plain member sees the roster and roles, never another member's usage.
    before = adapter.sent.length;
    await bridge.inbound({ channel: "feishu", chatKey: "dm-bob", senderKey: "bob", text: "/members", replyRef: "m2" });
    assert.ok(await waitFor(() => adapter.sent.length > before, 2000));
    const roster = sentTexts(adapter).at(-1);
    assert.match(roster, /Team members \(2\)[\s\S]*owner[\s\S]*bob/);
    assert.equal(roster.includes("tokens"), false, "/members exposed token usage to a plain member");

    before = adapter.sent.length;
    await bridge.inbound({ channel: "feishu", chatKey: "dm-owner", senderKey: "owner", text: "/quota bob 1000", replyRef: "q1" });
    assert.ok(await waitFor(() => adapter.sent.length > before, 2000));
    assert.match(sentTexts(adapter).at(-1), /Daily token limit for bob is now/);
    assert.equal(bridge.service.team.member("feishu", "bob")?.dailyTokenLimit, 1000);

    before = adapter.sent.length;
    await bridge.inbound({ channel: "feishu", chatKey: "dm-owner", senderKey: "owner", text: "/quota owner 1000", replyRef: "q2" });
    assert.ok(await waitFor(() => adapter.sent.length > before, 2000));
    assert.match(sentTexts(adapter).at(-1), /configured owner and is exempt from daily token limits/);

    const followupsBefore = [...bridge.registry.values()].reduce((n, agent) => n + agent.followupCalls.length, 0);
    before = adapter.sent.length;
    await bridge.inbound({ channel: "feishu", chatKey: "dm-bob", senderKey: "bob", text: "one more", replyRef: "t2" });
    assert.ok(await waitFor(() => adapter.sent.length > before, 2000));
    assert.match(sentTexts(adapter).at(-1), /Daily limit reached/);
    const followupsAfter = [...bridge.registry.values()].reduce((n, agent) => n + agent.followupCalls.length, 0);
    assert.equal(followupsAfter, followupsBefore, "an over-quota message still started an agent turn");
    assert.equal(used.turns, 1);

    // `/ps` may steer or start a turn, so it cannot bypass the daily limit.
    before = adapter.sent.length;
    await bridge.inbound({ channel: "feishu", chatKey: "dm-bob", senderKey: "bob", text: "/ps keep spending after the cap", replyRef: "t2b" });
    assert.ok(await waitFor(() => adapter.sent.length > before, 2000));
    assert.match(sentTexts(adapter).at(-1), /Daily limit reached/);
    assert.equal([...bridge.registry.values()].reduce((n, agent) => n + agent.followupCalls.length, 0), followupsAfter, "/ps bypassed the daily limit");

    // Incomplete numeric input must not turn into Infinity (which would save
    // as null and silently disable the cap after restart).
    before = adapter.sent.length;
    await bridge.inbound({ channel: "feishu", chatKey: "dm-owner", senderKey: "owner", text: `/quota bob ${"9".repeat(400)}`, replyRef: "q3" });
    assert.ok(await waitFor(() => adapter.sent.length > before, 2000));
    assert.match(sentTexts(adapter).at(-1), /Usage: \/quota/);
    assert.equal(bridge.service.team.member("feishu", "bob")?.dailyTokenLimit, 1000);

    before = adapter.sent.length;
    await bridge.inbound({ channel: "feishu", chatKey: "dm-owner", senderKey: "owner", text: "/invite not-a-number", replyRef: "i-bad" });
    assert.ok(await waitFor(() => adapter.sent.length > before, 2000));
    assert.match(sentTexts(adapter).at(-1), /Usage: \/invite/);
    assert.equal(adapter.sent.at(-1).text.includes("Invite code:"), false);

    // Only an owner mutates roles; the role change and kick are durable/store-backed.
    before = adapter.sent.length;
    await bridge.inbound({ channel: "feishu", chatKey: "dm-owner", senderKey: "owner", text: "/role bob admin", replyRef: "r1" });
    assert.ok(await waitFor(() => adapter.sent.length > before, 2000));
    assert.equal(bridge.service.team.member("feishu", "bob")?.role, "admin");

    before = adapter.sent.length;
    await bridge.inbound({ channel: "feishu", chatKey: "dm-bob", senderKey: "bob", text: "/kick owner", replyRef: "r2" });
    assert.ok(await waitFor(() => adapter.sent.length > before, 2000));
    assert.match(sentTexts(adapter).at(-1), /Only an owner/);
    assert.equal(bridge.service.team.member("feishu", "bob")?.role, "admin");

    before = adapter.sent.length;
    await bridge.inbound({ channel: "feishu", chatKey: "dm-owner", senderKey: "owner", text: "/kick bob", replyRef: "k1" });
    assert.ok(await waitFor(() => adapter.sent.length > before, 2000));
    assert.equal(bridge.service.team.member("feishu", "bob"), undefined);

    // Removed member is gated again; the old session cannot be resumed by a message.
    const countBefore = adapter.sent.length;
    await bridge.inbound({ channel: "feishu", chatKey: "dm-bob", senderKey: "bob", text: "still there?", replyRef: "t3" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(adapter.sent.length, countBefore);
  });
});

test("groupSessionMode per-user gives each member their own session, binding and runner", async () => {
  await withBridge({ ...TEAM, config: { ...TEAM.config, groupSessionMode: "per-user" } }, async (ctx) => {
    const { bridge, adapter } = ctx;
    const code = await ownerInvite(ctx);
    await bridge.inbound({ channel: "feishu", chatKey: "dm-bob", senderKey: "bob", text: `/join ${code}`, replyRef: "j1" });

    const group = "oc_group1";
    await bridge.inbound({ channel: "feishu", chatKey: group, chatType: "group", senderKey: "owner", text: "from owner", replyRef: "g1" });
    assert.ok(await waitFor(() => bridge.service.team.usageFor("feishu", "owner").turns === 1, 3000));
    await bridge.inbound({ channel: "feishu", chatKey: group, chatType: "group", senderKey: "bob", text: "from bob", replyRef: "g2" });
    assert.ok(await waitFor(() => bridge.service.team.usageFor("feishu", "bob").turns === 1, 3000));

    const ownerKey = userScopedChatKey(group, "owner");
    const bobKey = userScopedChatKey(group, "bob");
    assert.equal(baseChatId(ownerKey), group);
    assert.equal(baseChatId(bobKey), group);
    assert.notEqual(ownerKey, bobKey);
    assert.ok(bridge.service["runners"].has(["feishu", ownerKey].join("\0")));
    assert.ok(bridge.service["runners"].has(["feishu", bobKey].join("\0")));
    assert.equal(bridge.binding("feishu", ownerKey)?.chatType, "group");
    assert.equal(bridge.binding("feishu", bobKey)?.chatType, "group");
    assert.equal(bridge.counts.creates, 2, "the two group members shared one DSH session");

    // A second message from the owner resumes their own existing session.
    await bridge.inbound({ channel: "feishu", chatKey: group, chatType: "group", senderKey: "owner", text: "owner again", replyRef: "g3" });
    assert.ok(await waitFor(() => bridge.service.team.usageFor("feishu", "owner").turns === 2, 3000));
    assert.equal(bridge.counts.creates, 2, "the owner's second group message created another session");

    // Outbound targets may carry the scoped key; adapters strip it to the real group id.
    assert.ok(adapter.sent.some((entry) => entry.target.chatKey === ownerKey));
    assert.ok(adapter.sent.some((entry) => entry.target.chatKey === bobKey));
  });
});

test("per-user expired-card recovery requires the exact operator, including when operator is missing", async () => {
  await withBridge({ language: "en", config: { channels: [], groupSessionMode: "per-user" } }, async ({ bridge, adapter }) => {
    const group = "oc_group_revive";
    const key = userScopedChatKey(group, "alice");
    const redrawn = [];
    bridge.service.interaction.pending.set(key, { kind: "question", represent: () => redrawn.push("alice") });
    assert.equal(adapter.representForChat(group, undefined), false, "an operator-less callback could redraw a member's private prompt");
    assert.equal(adapter.representForChat(group, "bob"), false, "another member could redraw Alice's prompt");
    assert.equal(adapter.representForChat(group, "alice"), true);
    assert.deepEqual(redrawn, ["alice"]);
  });
});

test("an invite cannot bypass allowChats", async () => {
  await withBridge(
    { ...TEAM, config: { ...TEAM.config, allowChats: ["allowed-chat"] } },
    async ({ bridge, adapter }) => {
      const before = adapter.sent.length;
      await bridge.inbound({ channel: "feishu", chatKey: "allowed-chat", senderKey: "owner", text: "/invite", replyRef: "i1" });
      assert.ok(await waitFor(() => adapter.sent.length > before, 2000));
      const reply = sentTexts(adapter).findLast((text) => text.includes("Invite code:"));
      const code = /Invite code: ([A-Z0-9-]{9})/.exec(reply)[1];

      const blockedCount = adapter.sent.length;
      await bridge.inbound({ channel: "feishu", chatKey: "blocked-chat", senderKey: "stranger", text: `/join ${code}`, replyRef: "j1" });
      assert.equal(adapter.sent.length, blockedCount, "a join from a disallowed chat reached the adapter");
      assert.equal(bridge.service.team.member("feishu", "stranger"), undefined);

      // The same code is still unused and works in an allowed chat.
      await bridge.inbound({ channel: "feishu", chatKey: "allowed-chat", senderKey: "stranger", text: `/join ${code}`, replyRef: "j2" });
      assert.equal(bridge.service.team.member("feishu", "stranger")?.role, "member");
    },
  );
});

test("a channel declaring only allowChats still inherits the top-level team owners", async () => {
  await withBridge({
    language: "en",
    config: { channels: [], teamMode: true, allowUsers: ["owner"], feishu: { allowChats: ["oc_allowed"] } },
  }, async ({ bridge, adapter }) => {
    await bridge.inbound({ channel: "feishu", chatKey: "oc_allowed", senderKey: "owner", text: "/invite", replyRef: "i1" });
    assert.ok(await waitFor(() => sentTexts(adapter).some((text) => text.includes("Invite code:")), 2000), "feishu.allowChats erased the global allowUsers owner list");
  });
});

test("a channel declaring only allowUsers still inherits the top-level allowChats restriction", async () => {
  await withBridge({
    language: "en",
    config: { channels: [], allowUsers: ["top-owner"], allowChats: ["oc_allowed"], feishu: { allowUsers: ["feishu-owner"] } },
  }, async ({ bridge, adapter }) => {
    await bridge.inbound({ channel: "feishu", chatKey: "oc_forbidden", senderKey: "feishu-owner", text: "read this", replyRef: "x1" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(adapter.sent.length, 0, "feishu.allowUsers erased the global allowChats restriction");
    assert.equal(bridge.service["runners"].size, 0);
  });
});

test("team usage accounting is opt-in and does not persist when team mode is off", async () => {
  await withBridge({ language: "en", config: { channels: [] } }, async ({ bridge, adapter, work }) => {
    await bridge.inbound({ channel: "feishu", chatKey: "dm-legacy", senderKey: "user", text: "ordinary task", replyRef: "t1" });
    assert.ok(await waitFor(() => adapter.sent.some((entry) => entry.kind === "card"), 3000), "the legacy turn did not complete");
    assert.equal(bridge.service.team.usageFor("feishu", "user").turns, 0, "team mode is off but the sender's usage was tracked");
    assert.equal(existsSync(join(work, "state", "team.json")), false, "team mode is off but team.json was written");
  });
});

test("a channel-scoped team admin cannot broadcast into another channel", async () => {
  await withBridge(TEAM, async (ctx) => {
    const { bridge, adapter: feishu } = ctx;
    const telegram = bridge.addAdapter("telegram");
    for (const channel of ["feishu", "telegram"]) {
      bridge.seedBinding({
        channel,
        chatKey: `${channel}-announcement`,
        chatType: "group",
        sessionId: "existing",
        ownerKey: "owner",
        createdAt: 1,
        lastActiveAt: 2,
        sessions: [],
      });
    }
    const code = await ownerInvite(ctx, "/invite-admin");
    await bridge.inbound({ channel: "feishu", chatKey: "dm-bob", senderKey: "bob", text: `/join ${code}`, replyRef: "j1" });
    assert.equal(bridge.service.team.member("feishu", "bob")?.role, "admin");

    await bridge.inbound({ channel: "feishu", chatKey: "dm-bob", senderKey: "bob", text: "/broadcast hello team", replyRef: "b1" });
    assert.ok(await waitFor(() => sentTexts(feishu).some((text) => /Broadcast to/.test(text)), 3000), "the admin could not broadcast inside their own channel");
    assert.equal(telegram.sent.length, 0, "a Feishu-only admin broadcast reached a Telegram-bound chat");
  });
});

test("legacy broadcast sends one copy to a physical group with per-user bindings", async () => {
  await withBridge(
    { language: "en", config: { channels: [], allowUsers: ["admin"], groupSessionMode: "per-user" } },
    async ({ bridge, adapter }) => {
      const group = "oc_group_broadcast";
      for (const member of ["alice", "bob"]) {
        bridge.seedBinding({
          channel: "feishu",
          chatKey: userScopedChatKey(group, member),
          chatType: "group",
          sessionId: `session-${member}`,
          ownerKey: member,
          createdAt: 1,
          lastActiveAt: 2,
          sessions: [],
        });
      }
      await bridge.inbound({ channel: "feishu", chatKey: "dm-admin", senderKey: "admin", text: "/broadcast once only", replyRef: "b1" });
      assert.ok(await waitFor(() => sentTexts(adapter).some((text) => /Broadcast to/.test(text)), 3000));
      assert.equal(adapter.sent.filter((entry) => entry.text === "once only").length, 1, "the same physical group received one copy per member binding");
      assert.match(sentTexts(adapter).at(-1), /Broadcast to 1 chat/);
    },
  );
});

test("promoting a member to a configured owner removes the stale role, quota and revocation bypass", async () => {
  const work = mkdtempSync(join(tmpdir(), "dsh-connect-team-promotion-"));
  const previous = process.cwd();
  process.chdir(work);
  let bridge;
  try {
    const open = (allowUsers) => makeBridge({
      stateDir: join(work, "state"),
      language: "en",
      config: { channels: [], teamMode: true, allowUsers },
    });
    bridge = await open(["owner"]);
    const invite = bridge.service.team.createInvite({ channel: "feishu", role: "admin", createdBy: "owner", ttlMs: 60_000 });
    assert.ok(invite);
    assert.equal(bridge.service.team.redeemInvite("feishu", "bob", invite.code).ok, true);
    assert.equal(bridge.service.team.member("feishu", "bob")?.role, "admin");
    assert.equal(bridge.service.team.setDailyTokenLimit("feishu", "bob", 1000).ok, true);
    bridge.service.team.recordUsage("feishu", "bob", { inputTokens: 2000 });
    await bridge.dispose();

    // Operator adds Bob to the configured owner list and restarts.
    bridge = await open(["owner", "bob"]);
    assert.equal(bridge.service.team.member("feishu", "bob"), undefined, "a configured owner retained an invite-store row");
    assert.equal(bridge.service.team.checkQuota("feishu", "bob").exceeded, false, "stale member quota still blocked an exempt owner");
    await bridge.dispose();

    // Later removing Bob from allowUsers must now actually revoke access.
    bridge = await open(["owner"]);
    assert.equal(bridge.service.team.isMember("feishu", "bob"), false);
    const adapter = bridge.addAdapter("feishu");
    await bridge.inbound({ channel: "feishu", chatKey: "dm-bob", senderKey: "bob", text: "am I still allowed?", replyRef: "x1" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(adapter.sent.length, 0, "removing a former owner from allowUsers left the old dynamic membership active");
    assert.equal(bridge.service["runners"].size, 0);
  } finally {
    if (bridge !== undefined) await bridge.dispose();
    process.chdir(previous);
    rmSync(work, { recursive: true, force: true });
  }
});

test("/doctor is available in chat and reports facts", async () => {
  await withBridge(TEAM, async (ctx) => {
    const { bridge, adapter } = ctx;
    assert.equal(typeof bridge.service.doctor, "function");
    const report = await bridge.service.doctor();
    assert.ok(report.checks.some((check) => check.id === "channels" && check.status === "fail"));
    assert.ok(report.checks.some((check) => check.id === "model" && check.status === "pass"));
    assert.ok(report.checks.some((check) => check.id === "workspace"));
    assert.ok(report.checks.some((check) => check.id === "stateDir"));
    const chatDir = join(ctx.work, "chat-specific-workspace");
    const specific = await bridge.service.doctor(chatDir);
    assert.equal(specific.checks.find((check) => check.id === "workspace")?.detail, chatDir, "/doctor ignored the chat runner's actual workDir");

    const before = adapter.sent.length;
    await bridge.inbound({ channel: "feishu", chatKey: "dm-owner", senderKey: "owner", text: "/doctor", replyRef: "d1" });
    assert.ok(await waitFor(() => adapter.sent.length > before, 2000));
    assert.match(sentTexts(adapter).at(-1), /Connection check:[\s\S]*Enabled channels/);
  });
});
