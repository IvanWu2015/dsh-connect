import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TeamStore, generateInviteCode, normalizeInviteCode, dayKey } from "../lib/team.js";

function freshDir() {
  return mkdtempSync(join(tmpdir(), "dsh-connect-team-"));
}

test("invite codes are human-typeable and normalized consistently", () => {
  const code = generateInviteCode();
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(normalizeInviteCode(code.toLowerCase()), code);
  assert.equal(normalizeInviteCode(code.replace("-", " ")), code);
  // Eight typed characters without the dash are the same code.
  assert.equal(normalizeInviteCode(code.replace("-", "")), code);
});

test("an invite is single-use, expiring, channel-scoped and persisted", () => {
  const dir = freshDir();
  try {
    const store = new TeamStore(dir);
    const now = new Date(2026, 0, 10, 12).getTime();
    const created = store.createInvite({ channel: "feishu", role: "member", createdBy: "owner", ttlMs: 60_000, now });
    assert.ok(created);
    assert.equal(created.persisted, true);
    assert.equal(created.role, "member");

    // Another channel cannot redeem it.
    assert.deepEqual(store.redeemInvite("telegram", "bob", created.code, now + 1000), { ok: false, reason: "invalid" });
    // The right channel can, once.
    assert.deepEqual(store.redeemInvite("feishu", "bob", created.code.toLowerCase(), now + 1000), {
      ok: true,
      role: "member",
      persisted: true,
    });
    assert.equal(store.member("feishu", "bob")?.role, "member");
    assert.equal(store.member("telegram", "bob"), undefined);
    assert.deepEqual(store.redeemInvite("feishu", "carol", created.code, now + 2000), { ok: false, reason: "invalid" });

    // A fresh instance sees the accepted member (the code is gone).
    const reloaded = new TeamStore(dir);
    assert.equal(reloaded.member("feishu", "bob")?.role, "member");
    assert.deepEqual(reloaded.redeemInvite("feishu", "carol", created.code, now + 3000), { ok: false, reason: "invalid" });

    const expired = store.createInvite({ channel: "feishu", role: "admin", createdBy: "owner", ttlMs: 1000, now });
    assert.ok(expired);
    assert.deepEqual(store.redeemInvite("feishu", "carol", expired.code, now + 1001), { ok: false, reason: "invalid" });
    assert.equal(store.member("feishu", "carol"), undefined);
    // The failed redemption pruned the expired invite.
    assert.deepEqual(store.redeemInvite("feishu", "carol", expired.code, now + 1002), { ok: false, reason: "invalid" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an admin invite grants admin; roles, removal and state survive reload", () => {
  const dir = freshDir();
  try {
    const store = new TeamStore(dir);
    const now = new Date(2026, 0, 10, 12).getTime();
    const admin = store.createInvite({ channel: "feishu", role: "admin", createdBy: "owner", ttlMs: 60_000, now });
    assert.ok(admin);
    assert.equal(store.redeemInvite("feishu", "alice", admin.code, now).ok, true);
    assert.equal(store.member("feishu", "alice")?.role, "admin");
    // A member invite must not demote an admin; an admin invite promotes an existing member.
    const demote = store.createInvite({ channel: "feishu", role: "member", createdBy: "owner", ttlMs: 60_000, now });
    assert.ok(demote);
    assert.equal(store.redeemInvite("feishu", "alice", demote.code, now).ok, true);
    assert.equal(store.member("feishu", "alice")?.role, "admin");
    const promote = store.createInvite({ channel: "feishu", role: "admin", createdBy: "owner", ttlMs: 60_000, now });
    assert.ok(promote);
    assert.equal(store.redeemInvite("feishu", "bob", promote.code, now).ok, true);
    assert.equal(store.member("feishu", "bob")?.role, "admin");
    assert.deepEqual(store.setRole("feishu", "alice", "member"), { ok: true, persisted: true });
    assert.equal(store.member("feishu", "alice")?.role, "member");
    assert.deepEqual(store.setRole("feishu", "nobody", "admin"), { ok: false, reason: "not-member" });
    assert.deepEqual(store.removeMember("feishu", "alice"), { ok: true, persisted: true });
    assert.equal(store.member("feishu", "alice"), undefined);

    const reloaded = new TeamStore(dir);
    assert.equal(reloaded.member("feishu", "alice"), undefined);
    assert.equal(reloaded.member("feishu", "bob")?.role, "admin");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unreadable team file blocks membership mutations instead of overwriting evidence", () => {
  const dir = freshDir();
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "team.json"), "{not json", "utf8");
    const store = new TeamStore(dir);
    assert.equal(store.createInvite({ channel: "feishu", role: "member", createdBy: "owner", ttlMs: 1000 }), undefined);
    assert.deepEqual(store.redeemInvite("feishu", "bob", "AAAA-BBBB"), { ok: false, reason: "unavailable" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("membership mutations report persisted:false when the team file cannot be written", () => {
  const dir = freshDir();
  try {
    const blocker = join(dir, "not-a-directory");
    writeFileSync(blocker, "x", "utf8");
    const store = new TeamStore(blocker);
    const invite = store.createInvite({ channel: "feishu", role: "member", createdBy: "owner", ttlMs: 60_000 });
    assert.ok(invite);
    assert.equal(invite.persisted, false);
    assert.equal(store.redeemInvite("feishu", "bob", invite.code).persisted, false);
    assert.deepEqual(store.setRole("feishu", "bob", "admin"), { ok: true, persisted: false });
    assert.deepEqual(store.setDailyTokenLimit("feishu", "bob", 500), { ok: true, persisted: false });
    assert.deepEqual(store.removeMember("feishu", "bob"), { ok: true, persisted: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("usage is per channel/user/day, daily limits reset on the next local day, and old days are ignored", () => {
  const dir = freshDir();
  try {
    const store = new TeamStore(dir);
    const day1 = new Date(2026, 0, 10, 12).getTime();
    const day2 = new Date(2026, 0, 11, 12).getTime();
    const invite = store.createInvite({ channel: "feishu", role: "member", createdBy: "owner", ttlMs: 60_000, now: day1 });
    assert.ok(invite);
    store.redeemInvite("feishu", "bob", invite.code, day1);
    assert.equal(dayKey(day1), "2026-01-10");

    store.recordUsage("feishu", "bob", { inputTokens: 800, outputTokens: 200, cacheReadTokens: 1000 }, day1);
    store.recordUsage("feishu", "bob", { inputTokens: 100, outputTokens: 50 }, day1);
    assert.deepEqual(store.setDailyTokenLimit("feishu", "bob", 1000), { ok: true, persisted: true });
    assert.deepEqual(store.checkQuota("feishu", "bob", day1), { exceeded: true, used: 1150, limit: 1000 });

    // Next local day the allowance is fresh; the previous day's tokens still
    // show up in a multi-day summary.
    assert.deepEqual(store.checkQuota("feishu", "bob", day2), { exceeded: false, used: 0, limit: 1000 });
    const summary = store.usageSummary("feishu", 2, undefined, day2);
    assert.equal(summary.length, 1);
    assert.equal(summary[0].userKey, "bob");
    assert.equal(summary[0].inputTokens, 900);
    assert.equal(summary[0].outputTokens, 250);
    assert.equal(summary[0].turns, 2);
    assert.equal(summary[0].dailyTokenLimit, 1000);
    const today = store.usageSummary("feishu", 1, undefined, day2);
    assert.equal(today.length, 0);

    // Channel separation: a Telegram sender with the same id is not the Feishu member.
    store.recordUsage("telegram", "bob", { inputTokens: 1, outputTokens: 1 }, day1);
    assert.equal(store.usageSummary("feishu", 2, undefined, day2).length, 1);
    assert.equal(store.usageSummary("telegram", 2, undefined, day2)[0].inputTokens, 1);
    assert.equal(store.usageFor("telegram", "bob", day1).dailyTokenLimit, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("revoking an admin also withdraws unused invites they issued", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-connect-team-revoke-"));
  try {
    const store = new TeamStore(dir);
    const promote = store.createInvite({ channel: "feishu", role: "admin", createdBy: "owner", ttlMs: 60_000 });
    assert.ok(promote);
    assert.equal(store.redeemInvite("feishu", "alice", promote.code).ok, true);
    const delegated = store.createInvite({ channel: "feishu", role: "member", createdBy: "alice", ttlMs: 60_000 });
    assert.ok(delegated);
    assert.equal(store.removeMember("feishu", "alice").ok, true);
    assert.equal(store.redeemInvite("feishu", "newcomer", delegated.code).ok, false, "a kicked admin's unused invite still admitted a member");
    assert.equal(store.isMember("feishu", "newcomer"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
