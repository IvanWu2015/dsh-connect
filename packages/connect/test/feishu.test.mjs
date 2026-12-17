import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FeishuAdapter, padLabels, buildButtonGrid, buildSelectMenu, buildChoiceElements, sanitizeFileName, extractErrorDetail, encodeChatKey, decodeChatKey, classifyFeishuFile, loadCredentials, setChoiceTimeoutForTests } from "../lib/channels/feishu/index.js";
import { feishuMessages } from "../lib/channels/feishu/i18n.js";

test("padLabels pads CJK labels to equal display width", () => {
  const options = [
    { id: "a", label: "短" },
    { id: "b", label: "很长很长" },
  ];
  const padded = padLabels(options);
  // The long label (4 CJK chars = width 8) sets the target; the short one (width 2) gets 6 units of padding.
  assert.equal(padded[1].label, "很长很长");
  assert.ok(padded[0].label.startsWith("短"));
  assert.ok(padded[0].label.length > "短".length); // padded
  assert.ok(padded[0].label.length >= padded[1].label.length); // display widths equalized
});

test("padLabels caps padding at 20 display units", () => {
  const options = [
    { id: "a", label: "x" },
    { id: "b", label: "y".repeat(40) },
  ];
  const padded = padLabels(options);
  assert.ok(padded[0].label.length <= 40);
});

test("buildButtonGrid renders 2 weighted columns per row, padded last row", () => {
  const rows = buildButtonGrid([{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" }], 2);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].columns.length, 2);
  assert.equal(rows[1].columns.length, 2); // padded
  assert.equal(rows[1].columns[1].elements.length, 0); // empty filler column
  assert.equal(rows[0].columns[0].elements[0].value.choice, "a");
});

test("buildButtonGrid marks ❌ labels as danger buttons", () => {
  const rows = buildButtonGrid([{ id: "del", label: "❌ 删除" }], 1);
  assert.equal(rows[0].columns[0].elements[0].type, "danger");
});

test("buildButtonGrid gives long labels a full-width row", () => {
  // Reported bug: a question's options rendered as their own truncated prefixes, so
  // the user was asked to choose between sentences they could not read. Two columns
  // is right for short menu items and wrong for whole-sentence options — the label
  // does not fit a half-width button and the renderer wraps and elides it.
  const long = [
    { id: "a", label: "整块「对这家来源的动作」卡片全部去掉（推荐）" },
    { id: "b", label: "只去掉与账号重复的：扫码登录、立刻开一批、暂停" },
  ];
  const rows = buildButtonGrid(long, 2);
  assert.equal(rows.length, 2, "one option per row when the labels are long");
  for (const row of rows) {
    assert.equal(row.columns.length, 1, "a long label gets the full card width");
    assert.equal(row.columns[0].elements.length, 1);
  }
  // The label itself is untouched: widening the row must not mangle the text.
  assert.equal(rows[0].columns[0].elements[0].text.content, "整块「对这家来源的动作」卡片全部去掉（推荐）");
});

test("buildButtonGrid keeps multi-column rows for short labels", () => {
  // The heuristic must not narrow the ordinary menu, which is almost all short
  // labels and reads better as a grid.
  const rows = buildButtonGrid([{ id: "a", label: "状态" }, { id: "b", label: "任务" }], 2);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].columns.length, 2);
});

test("buildButtonGrid honours an explicit single column regardless of label width", () => {
  const rows = buildButtonGrid([{ id: "a", label: "短" }, { id: "b", label: "也很短" }], 1);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].columns.length, 1);
});

test("buildChoiceElements splits options into titled sections + rest", () => {
  const prompt = {
    title: "菜单",
    options: [
      { id: "new", label: "新对话" },
      { id: "clear", label: "清空" },
      { id: "exit", label: "退出" },
    ],
    sections: [{ title: "会话", ids: ["new", "clear"] }],
  };
  const elements = buildChoiceElements(prompt, 2);
  const captions = elements
    .filter((e) => e.tag === "div" && e.text?.content !== undefined)
    .map((e) => e.text.content);
  assert.ok(captions.some((c) => c.includes("会话")));
  // The section group renders as a button grid; the unlisted option lands in the rest grid.
  const grids = elements.filter((e) => e.tag === "column_set");
  assert.equal(grids.length, 2);
  const restGrid = grids[1];
  assert.equal(restGrid.columns[0].elements[0].value.choice, "exit");
});

test("sanitizeFileName strips path separators and control chars", () => {
  assert.equal(sanitizeFileName('a/b\\c:d*e?f"g<h>i|j\u0000k'), "a_b_c_d_e_f_g_h_i_j_k");
  assert.equal(sanitizeFileName("   "), "file");
  assert.equal(sanitizeFileName("x".repeat(300)).length, 200);
});

test("extractErrorDetail prefers the Feishu business error body", () => {
  const err = {
    response: { status: 400, data: { code: 230003, msg: "app not found" } },
  };
  const detail = extractErrorDetail(err);
  assert.ok(detail.includes("400"));
  assert.ok(detail.includes("230003"));
  assert.ok(detail.includes("app not found"));
});

test("extractErrorDetail falls back to Error message", () => {
  assert.equal(extractErrorDetail(new Error("boom")), "boom");
  assert.equal(extractErrorDetail("plain string"), "plain string");
});
// ── Stage B: thread isolation (B4) + sendFile classification (B3) ───────

test("encodeChatKey/decodeChatKey round-trip with and without a thread", () => {
  assert.equal(encodeChatKey("oc_1"), "oc_1");
  assert.equal(encodeChatKey("oc_1", undefined), "oc_1");
  const threaded = encodeChatKey("oc_1", "om_root");
  assert.equal(threaded, "oc_1:thread=om_root");
  assert.deepEqual(decodeChatKey(threaded), { chatId: "oc_1", threadId: "om_root" });
  assert.deepEqual(decodeChatKey("oc_1"), { chatId: "oc_1" });
  assert.deepEqual(decodeChatKey("oc_1:thread=om_root:extra"), { chatId: "oc_1", threadId: "om_root:extra" });
});

test("classifyFeishuFile picks images vs stream files by extension", () => {
  assert.equal(classifyFeishuFile("a.png"), "image");
  assert.equal(classifyFeishuFile("A.JPG"), "image");
  assert.equal(classifyFeishuFile("photo.webp"), "image");
  assert.equal(classifyFeishuFile("notes.md"), "file");
  assert.equal(classifyFeishuFile("archive.zip"), "file");
  assert.equal(classifyFeishuFile("noext"), "file");
});

test("buildSelectMenu renders a select_static action with option ids", () => {
  const el = buildSelectMenu([{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }], "choose", "a");
  assert.equal(el[0].tag, "action");
  const select = el[0].actions[0];
  assert.equal(select.tag, "select_static");
  assert.equal(select.placeholder.content, "choose");
  assert.equal(select.initial_option, "a");
  assert.equal(select.options.length, 2);
  assert.deepEqual(select.options[1], { text: { tag: "plain_text", content: "Beta" }, value: "b" });
});

test("buildChoiceElements uses dropdown for large sets in auto mode", () => {
  const opts = Array.from({ length: 8 }, (_, i) => ({ id: String(i), label: "Item " + i }));
  const dropdown = buildChoiceElements({ title: "t", options: opts, render: "auto" }, 2);
  assert.equal(dropdown[0].tag, "action");
  assert.equal(dropdown[0].actions[0].tag, "select_static");
});

test("buildChoiceElements passes initialOption through as the dropdown initial_option", () => {
  const opts = [{ id: "model:a:b", label: "B" }, { id: "model:a:c", label: "C" }];
  const el = buildChoiceElements({ title: "model", options: opts, render: "dropdown", initialOption: "model:a:b" }, 2);
  const select = el[0].actions[0];
  assert.equal(select.tag, "select_static");
  assert.equal(select.initial_option, "model:a:b");
  assert.equal(select.options.length, 2);
});

test("buildChoiceElements keeps buttons for small sets in auto mode", () => {
  const opts = [{ id: "a", label: "A" }, { id: "b", label: "B" }];
  const btns = buildChoiceElements({ title: "t", options: opts, render: "auto" }, 2);
  assert.notEqual(btns[0].tag, "action");
});

test("buildChoiceElements honors explicit dropdown and buttons", () => {
  const opts = [{ id: "a", label: "A" }, { id: "b", label: "B" }];
  assert.equal(buildChoiceElements({ title: "t", options: opts, render: "dropdown" }, 2)[0].tag, "action");
  assert.notEqual(buildChoiceElements({ title: "t", options: opts, render: "buttons" }, 2)[0].tag, "action");
});

test("buildChoiceElements groups keep buttons even when large in auto mode", () => {
  const opts = Array.from({ length: 10 }, (_, i) => ({ id: String(i), label: "G" + i }));
  const sections = [{ title: "S", ids: opts.map((o) => o.id) }];
  const grouped = buildChoiceElements({ title: "t", options: opts, sections, render: "auto" }, 2);
  assert.notEqual(grouped[0].tag, "action");
});

// --- onboarding gate -------------------------------------------------------
// `register` used to unconditionally start the interactive one-click onboarding
// flow when credentials were missing. In a headless host that prints a QR/link
// nobody can scan and parks a timer for the life of the process. The gate makes
// the non-interactive path a warning instead.

/** Minimal ctx/connect doubles for `register`. */
function registerHarness() {
  const warnings = [];
  const registered = [];
  const ctx = { logger: { warn: (...args) => warnings.push(args.join(" ")) } };
  const connect = {
    registerAdapter: (adapter) => {
      registered.push(adapter);
      // `start()` runs on the very next line of the production code — it
      // subscribes and opens the connection — so the stub has to be in place
      // before this returns, not afterwards. Same swap the adapter tests below
      // use, one frame earlier; otherwise the onboarding tests would open a real
      // Feishu websocket and park a retry timer on it.
      adapter.channel = fakeChannel();
    },
  };
  return { ctx, connect, warnings, registered };
}

/**
 * Run `body` with no credential source visible. `register` resolves credentials
 * from three places — its config, `FEISHU_*` env vars, and a JSON file under
 * `$DSH_HOME` — so a developer machine with any of those set would otherwise
 * take the "already configured" path and silently stop testing the gate.
 */
function withoutCredentials(body) {
  const savedHome = process.env.DSH_HOME;
  const savedId = process.env.FEISHU_APP_ID;
  const savedSecret = process.env.FEISHU_APP_SECRET;
  process.env.DSH_HOME = join(mkdtempSync(join(tmpdir(), "dsh-connect-gate-")), "home");
  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;
  try {
    return body();
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = savedHome;
    if (savedId === undefined) delete process.env.FEISHU_APP_ID; else process.env.FEISHU_APP_ID = savedId;
    if (savedSecret === undefined) delete process.env.FEISHU_APP_SECRET; else process.env.FEISHU_APP_SECRET = savedSecret;
  }
}

test("register skips onboarding when the host is not interactive", () =>
  withoutCredentials(async () => {
    const { register } = await import("../lib/channels/feishu/index.js");
    const { ctx, connect, warnings, registered } = registerHarness();
    // No credentials anywhere: without the gate this would enter the scan flow.
    register(connect, { appId: undefined, appSecret: undefined }, ctx, { interactive: false });
    assert.equal(registered.length, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /跳过一键接入/);
    assert.doesNotMatch(warnings[0], /进入一键接入/);
  }));

test("register honors onboarding:false even on an interactive host", () =>
  withoutCredentials(async () => {
    const { register } = await import("../lib/channels/feishu/index.js");
    const { ctx, connect, warnings, registered } = registerHarness();
    register(connect, { onboarding: false }, ctx, { interactive: true });
    assert.equal(registered.length, 0);
    assert.match(warnings[0], /跳过一键接入/);
  }));

// --- onboarding persistence ------------------------------------------------
// The success message used to be unconditional: the app was created (true), the
// credentials were written (assumed), and both were reported as one fact. When
// the write fails the instance still connects — it holds the values in memory —
// so the user sees a working bot and finds out at the next restart, when the
// whole scan runs again. The two halves now travel together.

/**
 * Like `withoutCredentials`, but the caller gets the home directory and can
 * prepare it. The four cases below differ only in whether the credentials can
 * survive a restart, and that is decided entirely by what `$DSH_HOME` looks like.
 */
function withFreshHome(prepare, body) {
  const savedHome = process.env.DSH_HOME;
  const savedId = process.env.FEISHU_APP_ID;
  const savedSecret = process.env.FEISHU_APP_SECRET;
  const root = mkdtempSync(join(tmpdir(), "dsh-connect-onboard-"));
  const home = join(root, "home");
  process.env.DSH_HOME = prepare(home);
  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;
  // The body may be async; hold the restore until it settles, or a case that
  // resolves late would run with the environment already put back.
  return Promise.resolve()
    .then(() => body(home))
    .finally(() => {
      if (savedHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = savedHome;
      if (savedId === undefined) delete process.env.FEISHU_APP_ID; else process.env.FEISHU_APP_ID = savedId;
      if (savedSecret === undefined) delete process.env.FEISHU_APP_SECRET; else process.env.FEISHU_APP_SECRET = savedSecret;
      // A temp dir left behind must never be the reason a test fails.
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // Windows can still hold a handle; the OS sweeps tmp eventually.
      }
    });
}

/** A home that is writable, so both `loadCredentials` and `saveCredentials` work. */
const writableHome = (home) => {
  mkdirSync(home, { recursive: true });
  return home;
};

/**
 * A home where `.dsh-connect` is a *file* rather than a directory: the state dir
 * a half-finished sync or a stray `> .dsh-connect` leaves behind. `mkdirSync`
 * then throws, so `saveCredentials` fails the way it would on a read-only or
 * full disk — without needing a read-only filesystem.
 */
const unwritableHome = (home) => {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".dsh-connect"), "not a directory");
  return home;
};

const ONBOARDED = { appId: "cli_onboarded", appSecret: "sec_onboarded" };
const onboardOk = async () => ONBOARDED;

/** Drive `register` to the success path and let its fire-and-forget `.then` land. */
async function runOnboarding(options) {
  const { register } = await import("../lib/channels/feishu/index.js");
  const harness = registerHarness();
  register(harness.connect, {}, harness.ctx, { interactive: true, onboard: onboardOk, ...options });
  await tick();
  return harness;
}

test("onboarding reports plain success when the file took the credentials", () =>
  withFreshHome(writableHome, async () => {
    const { warnings, registered } = await runOnboarding({});
    const t = feishuMessages("zh");
    // Exactly enter + success: the second message is what tells the user the
    // next boot will reuse the app instead of rescanning. `onboardingUnsaved`
    // would be a different string, so pinning the equality rules it out — and,
    // with the case below, proves the two are not accidentally the same text.
    assert.deepEqual(warnings, [t.onboardingEnter, t.onboardingSuccess(ONBOARDED.appId)]);
    // The claim in that message, checked against the real store the next boot
    // reads — not against the message itself.
    assert.deepEqual(loadCredentials(), ONBOARDED);
    assert.equal(registered.length, 1, "onboarding must still start the adapter");
  }));

test("onboarding says the credentials were not saved when no store takes them", () =>
  withFreshHome(unwritableHome, async () => {
    const { warnings, registered } = await runOnboarding({});
    const t = feishuMessages("zh");
    assert.deepEqual(warnings, [t.onboardingEnter, t.onboardingUnsaved(ONBOARDED.appId)]);
    // Both halves of the same run: the warning above, and a live adapter. The
    // app really was created and this session really will connect — that is why
    // the honest answer is "onboarded, but not saved" rather than a refusal.
    assert.equal(registered.length, 1, "the failed write must not stop this run from connecting");
    assert.equal(loadCredentials(), null, "and nothing was written for the next boot");
  }));

test("onboarding reports success when the credential store saves it instead", () =>
  withFreshHome(unwritableHome, async () => {
    let saved = null;
    const { warnings } = await runOnboarding({
      credentialStore: { save: async (channel, values) => { saved = { channel, values }; } },
    });
    const t = feishuMessages("zh");
    // The DSH store is the source of truth, so it alone is enough to survive a
    // restart — a failed legacy mirror must not raise a false alarm.
    assert.deepEqual(warnings, [t.onboardingEnter, t.onboardingSuccess(ONBOARDED.appId)]);
    // Keyed by credential **ref**, not by config key: `CredentialStore.save`
    // looks each value up by its ref, so the config-keyed map this used to
    // assert matched nothing, wrote nothing, and still reported success — the
    // exact silent failure the message above claims did not happen. Pinned
    // against the real ref names (not a re-derivation) so a rename in the table
    // has to be a deliberate two-sided change.
    assert.deepEqual(saved, {
      channel: "feishu",
      values: { DSH_CONNECT_FEISHU_APP_ID: ONBOARDED.appId, DSH_CONNECT_FEISHU_APP_SECRET: ONBOARDED.appSecret },
    });
  }));

test("onboarding says the credentials were not saved when the store throws too", () =>
  withFreshHome(unwritableHome, async () => {
    const { warnings } = await runOnboarding({
      credentialStore: { save: async () => { throw new Error("store is read-only"); } },
    });
    const t = feishuMessages("zh");
    // Three messages now: enter, the store's own failure (which keeps the reason
    // for the maintainer), and the user-facing verdict. Losing the first would
    // hide *why*; losing the last would hide *that*.
    assert.deepEqual(warnings, [
      t.onboardingEnter,
      "connect-feishu: could not persist credentials to the store: Error: store is read-only",
      t.onboardingUnsaved(ONBOARDED.appId),
    ]);
    assert.equal(loadCredentials(), null);
  }));

// --- FeishuAdapter inbound/outbound path -----------------------------------
// Everything above tests pure helpers; the block below drives the real adapter
// class. The constructor builds a lark SDK channel and parks it in the private
// `channel` field, and all four `channel.on(...)` subscriptions happen inside
// `start()`. Overwriting that field with a stub before `start()` therefore
// captures the inbound handlers and records every outbound call — no socket,
// no credential, no Feishu API. `transport: "websocket"` is deliberate: the
// webhook branch would bind a real port.

/** The event names the adapter subscribes to — an unexpected one is a test bug. */
const INBOUND_EVENTS = ["message", "cardAction", "reject", "error"];

/** Yield to the event loop so fire-and-forget work (`void sendText`) lands. */
const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });

/** Poll until `predicate` holds, so tests never rely on a fixed sleep. */
async function waitFor(predicate, label) {
  for (let i = 0; i < 500; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => { setTimeout(resolve, 1); });
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Stand-in for the SDK's LarkChannel: records handlers and every outbound call. */
function fakeChannel() {
  const handlers = {};
  const sends = [];
  const streams = [];
  const cardUpdates = [];
  const recalls = [];
  const resourceGets = [];
  const state = { connects: 0, disconnects: 0 };
  return {
    handlers,
    sends,
    streams,
    cardUpdates,
    recalls,
    resourceGets,
    state,
    on(event, fn) {
      assert.ok(INBOUND_EVENTS.includes(event), `unexpected subscription: ${event}`);
      handlers[event] = fn;
    },
    async connect() { state.connects += 1; },
    async disconnect() { state.disconnects += 1; },
    async send(chatId, payload, opts) {
      const messageId = `om_sent_${String(sends.length + 1)}`;
      sends.push({ chatId, payload, opts, messageId });
      return { messageId };
    },
    async stream(chatId, input, opts) {
      // The SDK's controller drives the producer with a sink that appends, so
      // mirroring that here is what makes the assertion exercise the adapter's
      // own accumulation loop rather than the fixture.
      const appended = [];
      await input.markdown({ append: async (chunk) => { appended.push(chunk); } });
      streams.push({ chatId, input, opts, appended });
      return { messageId: `om_stream_${String(streams.length + 1)}` };
    },
    /**
     * Set to an Error to make card updates fail, as the real API would.
     *
     * Persistent, not one-shot: the service wraps closeMenu in a three-attempt retry, so a
     * single injected failure is absorbed by the second attempt and the caller never sees
     * an error. A one-shot hook would let a test watch the retry succeed and conclude the
     * fallback was unreachable.
     */
    failCardUpdate: undefined,
    async updateCard(messageId, card) {
      if (this.failCardUpdate !== undefined) throw this.failCardUpdate;
      cardUpdates.push({ messageId, card });
    },
    failRecall: undefined,
    async recallMessage(messageId) {
      if (this.failRecall !== undefined) throw this.failRecall;
      recalls.push(messageId);
    },
    // `downloadResources` reaches HTTP through `channel.rawClient`. Recording
    // the call (and failing it) proves the allowlist gate ran before any
    // download, and guarantees no test can reach the network.
    rawClient: {
      im: {
        v1: {
          messageResource: {
            get: async (args) => {
              resourceGets.push(args);
              throw new Error("resource download is not stubbed for offline tests");
            },
          },
        },
      },
    },
  };
}

/** Build an adapter whose private channel is a stub, then start it. */
async function startedAdapter(config = {}, options = {}) {
  // The choice expiry is a module constant; shortening it is the only way a test can reach
  // the expired-card path without waiting a real minute.
  if (options.shortChoiceTimeout === true) setChoiceTimeoutForTests(40);
  const adapter = new FeishuAdapter(
    { appId: "cli_test", appSecret: "sec_test", transport: "websocket", ...config },
    options.logger,
    options.isChatAllowed,
  );
  const fake = fakeChannel();
  adapter["channel"] = fake;
  await adapter.start();
  return { adapter, fake };
}

/** Logger double that keeps the call sites' arguments separate for assertions. */
function recordingLogger() {
  const info = [];
  const warn = [];
  const error = [];
  const push = (sink) => (...args) => sink.push(args.join(" "));
  return { info, warn, error, logger: { info: push(info), warn: push(warn), error: push(error) } };
}

const MSG = { messageId: "om_msg_1", chatId: "oc_chat", chatType: "p2p", senderId: "ou_sender", content: "hello" };

test("feishu start subscribes to all four inbound events and connects once", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  assert.deepEqual(Object.keys(fake.handlers).sort(), ["cardAction", "error", "message", "reject"]);
  // A start() that forgot to connect would leave the adapter silently deaf:
  // no error, no log, just a bot that never answers.
  assert.equal(fake.state.connects, 1);
});

test("feishu message handler maps a normalized event onto the core inbound shape", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  const received = [];
  adapter.onInbound((msg) => received.push(msg));
  await fake.handlers.message(MSG);
  // replyRef must carry the message id: it is what turns the answer into a
  // Feishu reply (quoted thread) instead of a floating message, and the core
  // keys its reply bookkeeping off it. deepEqual (not a field-by-field check)
  // also pins the absence of `images`/`files` when there is no attachment.
  assert.deepEqual(received, [{
    channel: "feishu",
    chatKey: "oc_chat",
    chatType: "p2p",
    senderKey: "ou_sender",
    text: "hello",
    replyRef: "om_msg_1",
  }]);
});

test("feishu message handler ignores resource types the download API cannot serve", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  const received = [];
  adapter.onInbound((msg) => received.push(msg));
  // `sticker` is not in DOWNLOADABLE_TYPES: the resource API has no sticker
  // endpoint, so a live download would 400 and surface a bogus "download
  // failed" hint. Filtering it out means the message still reaches the agent.
  await fake.handlers.message({ ...MSG, resources: [{ type: "sticker", fileKey: "fk_sticker" }] });
  assert.equal(received[0].images, undefined);
  assert.equal(received[0].files, undefined);
  assert.deepEqual(fake.resourceGets, []);
});

test("feishu message handler scopes chatKey to a thread only under threadIsolation", async (t) => {
  // Default: a threaded group reply keeps the bare chat id, so thread messages
  // share the parent conversation's DSH session.
  const flat = await startedAdapter();
  t.after(() => flat.adapter.stop());
  const flatMsgs = [];
  flat.adapter.onInbound((msg) => flatMsgs.push(msg));
  await flat.fake.handlers.message({ ...MSG, chatType: "group", root_id: "om_root" });
  assert.equal(flatMsgs[0].chatKey, "oc_chat");

  // With threadIsolation on, root_id forks a separate session per thread while
  // a non-threaded message in the same chat keeps the bare id.
  const iso = await startedAdapter({ threadIsolation: true });
  t.after(() => iso.adapter.stop());
  const isoMsgs = [];
  iso.adapter.onInbound((msg) => isoMsgs.push(msg));
  await iso.fake.handlers.message({ ...MSG, messageId: "om_msg_2", chatType: "group", root_id: "om_root" });
  await iso.fake.handlers.message({ ...MSG, messageId: "om_msg_3", chatType: "group" });
  assert.deepEqual(isoMsgs.map((m) => m.chatKey), ["oc_chat:thread=om_root", "oc_chat"]);
});

test("feishu allowlist gate drops a message before any resource download", async (t) => {
  const rec = recordingLogger();
  const gate = [];
  const { adapter, fake } = await startedAdapter({}, {
    logger: rec.logger,
    isChatAllowed: (channel, chatKey, senderKey) => {
      gate.push([channel, chatKey, senderKey]);
      return false;
    },
  });
  t.after(() => adapter.stop());
  const received = [];
  adapter.onInbound((msg) => received.push(msg));
  await fake.handlers.message({
    ...MSG,
    senderId: "ou_blocked",
    resources: [{ type: "file", fileKey: "fk_1", fileName: "payload.txt" }],
  });
  assert.deepEqual(received, []); // the core handler never sees it
  // The contract that matters: a rejected sender's attachment data never
  // touches disk. Downloading first and checking the policy afterwards would
  // write a stranger's file into the host's temp dir.
  assert.deepEqual(fake.resourceGets, []);
  assert.deepEqual(gate, [["feishu", "oc_chat", "ou_blocked"]]);
  assert.match(rec.warn[0], /rejected by allowlist/);
});

test("feishu contain a throwing inbound handler and log it instead of rejecting", async (t) => {
  const rec = recordingLogger();
  const { adapter, fake } = await startedAdapter({}, { logger: rec.logger });
  t.after(() => adapter.stop());
  adapter.onInbound(async () => { throw new Error("handler exploded"); });
  // Must resolve: the adapter wraps the whole handling path precisely because
  // `dsh web` has no runtime fallback, so an unhandled rejection here would
  // exit the host process mid-task.
  await assert.doesNotReject(() => fake.handlers.message(MSG));
  assert.equal(rec.error.length, 1);
  assert.match(rec.error[0], /message handling failed/);
  assert.match(rec.error[0], /handler exploded/);
  assert.match(rec.error[0], /chat=oc_chat/);
});

test("feishu contain a throwing inbound handler even with no logger configured", async (t) => {
  const { adapter, fake } = await startedAdapter(); // no logger argument at all
  t.after(() => adapter.stop());
  adapter.onInbound(() => Promise.reject(new Error("no logger attached")));
  // The error path itself calls `logger?.error?.(...)`; a host that passes no
  // logger must still get the containment, not a crash on undefined.
  await assert.doesNotReject(() => fake.handlers.message(MSG));
});

test("feishu cardAction resolves a pending choice with the tapped option id", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  const result = adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "Pick", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] },
  );
  await waitFor(() => adapter["pendingChoices"].size === 1, "prompt registration");
  const card = fake.sends[0];
  assert.equal(card.chatId, "oc_chat");
  assert.equal(card.payload.card.header.title.content, "Pick");
  // The choice id travels in the button value, so a tap echoes it back verbatim.
  assert.equal(card.payload.card.elements[0].columns[0].elements[0].value.choice, "a");
  fake.handlers.cardAction({ messageId: card.messageId, chatId: "oc_chat", action: { tag: "button", value: { choice: "b" } } });
  assert.deepEqual(await result, { choice: "b", messageId: card.messageId });
  // The entry is consumed on tap: leaving it registered would keep a 60s timer
  // alive and let a second tap resolve an already-settled promise.
  assert.equal(adapter["pendingChoices"].size, 0);
});

test("feishu promptChoice with updateMessageId reuses the card in place", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  const result = adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "Second", options: [{ id: "x", label: "X" }] },
    "om_card_1",
  );
  await waitFor(() => adapter["pendingChoices"].size === 1, "prompt registration");
  // A menu chain must stay on one card: no new send, just an in-place update,
  // otherwise every "back" tap would stack another card in the chat.
  assert.equal(fake.sends.length, 0);
  assert.equal(fake.cardUpdates[0].messageId, "om_card_1");
  fake.handlers.cardAction({ messageId: "om_card_1", chatId: "oc_chat", action: { tag: "button", value: { choice: "x" } } });
  assert.deepEqual(await result, { choice: "x", messageId: "om_card_1" });
});

test("feishu re-sends when the card it was told to update still shows the previous question", async (t) => {
  // Reported: 「有两个问题需要用户确认时，确认完后，最后会变成第一个问题在那显示，像没确认的样子，
  // 但实际已经确认完了」 — the card under the transcript is the OLD question while the answers were
  // all recorded.
  //
  // The bridge hands `promptChoice` the card id it believes is on screen. That belief can be
  // stale — a card replaced by a fallback, a redrawn card, a replayed tap — and Feishu can accept
  // an `updateCard` for a message that no longer shows the prompt. Trusting the id alone is what
  // leaves the previous question on screen. The in-place path must verify: after the update, the
  // card has to show THIS prompt's title and options, or the prompt is re-sent as a fresh card.
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  // What the card actually holds, and what `updateCard` does to it.
  const shown = { title: "🤔 需要你的选择", labels: ["A", "B"] };
  fake.updateCard = async (_messageId, card) => {
    // The case under test: the update is ACCEPTED, but it does not reach the card the user is
    // looking at (the id pointed at a card that was replaced), so the read-back still shows
    // question 1's options.
    void card;
  };
  adapter.readCard = async () => shown;

  const result = adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "🤔 需要你的选择", options: [{ id: "c", label: "C" }, { id: "d", label: "D" }] },
    "om_card_1",
  );
  await waitFor(() => fake.sends.length === 1, "the prompt must be re-sent on the stale card");

  // The card still showed A/B (question 1) after the update, so the prompt must be re-sent rather
  // than left on the stale card.
  assert.equal(fake.sends.length, 1, "a card that did not change must be re-sent, not trusted");
  assert.ok(
    JSON.stringify(fake.sends[0].payload.card).includes('"C"'),
    `the fresh card must show question 2; got ${JSON.stringify(fake.sends[0].payload.card)}`,
  );
  fake.handlers.cardAction({ messageId: fake.sends[0].messageId, chatId: "oc_chat", action: { tag: "button", value: { choice: "d" } } });
  assert.deepEqual(await result, { choice: "d", messageId: fake.sends[0].messageId });
});

test("feishu keeps the in-place update when the read-back confirms it landed", async (t) => {
  // The other half: verification must not turn every normal redraw into a second card.
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  fake.updateCard = async () => {};
  adapter.readCard = async () => ({ title: "🤔 需要你的选择", labels: ["C", "D"] });

  const result = adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "🤔 需要你的选择", options: [{ id: "c", label: "C" }, { id: "d", label: "D" }] },
    "om_card_1",
  );
  // The tap is listened for as soon as the prompt binds (before the redraw), so no wait on
  // `pendingChoices` — that would race the adapter's own bind/update order.
  await tick();
  fake.handlers.cardAction({ messageId: "om_card_1", chatId: "oc_chat", action: { tag: "button", value: { choice: "d" } } });
  assert.deepEqual(await result, { choice: "d", messageId: "om_card_1" });
  assert.equal(fake.sends.length, 0, "a verified in-place update must not post a second card");
});

test("feishu cardAction on a stale card tells the user instead of swallowing the tap", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  // A callback is acted on only for a chat this adapter has served. Establish
  // that known chat with a real prompt, resolve it, then test a stale card.
  const previous = adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "Earlier", options: [{ id: "a", label: "A" }] },
  );
  await waitFor(() => adapter["pendingChoices"].size === 1, "prompt registration");
  const earlierCard = fake.sends[0];
  fake.handlers.cardAction({ messageId: earlierCard.messageId, chatId: "oc_chat", operator: { openId: "ou_sender" }, action: { tag: "button", value: { choice: "a" } } });
  await previous;
  const before = fake.sends.length;
  const tap = () => fake.handlers.cardAction({ messageId: "om_unknown", chatId: "oc_chat", action: { tag: "button", value: { choice: "a" } } });
  tap();
  await tick();
  assert.equal(fake.sends.length, before + 1);
  assert.equal(fake.sends[before].chatId, "oc_chat");
  // An expired/already-handled card must answer with a notice — silence is what
  // makes users re-tap a dead button for a minute.
  assert.equal(fake.sends[before].payload.text, feishuMessages("zh").actionStale);
  assert.deepEqual(fake.sends[before].opts, {}); // a fresh message, not a reply
  // Deduped once per card for 30s so a frustrated user cannot spam the chat.
  tap();
  await tick();
  assert.equal(fake.sends.length, before + 1);
});

test("feishu swallows a tap that lands while the card is being redrawn", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  const result = adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "Pick", options: [{ id: "a", label: "A" }] },
  );
  await waitFor(() => adapter["pendingChoices"].size === 1, "prompt registration");
  const card = fake.sends[0];
  const tap = () => fake.handlers.cardAction({
    messageId: card.messageId,
    chatId: "oc_chat",
    action: { tag: "button", value: { choice: "a" } },
  });
  tap();
  assert.deepEqual(await result, { choice: "a", messageId: card.messageId });
  // The SDK can deliver the same button twice a second apart, and the second
  // tap arrives while the menu chain redraws this very card. Answering a user
  // who is actively driving the menu with "此操作已失效" is the worst possible
  // response, so the redraw window is silent.
  tap();
  await tick();
  assert.equal(fake.sends.length, 1, "no stale notice inside the redraw window");

});



test("feishu closeMenu swallows a tap that lands during the closing redraw", async (t) => {
  // Reported bug: after answering the last question the card was replaced by a
  // summary, and 「⚠️ 此操作已失效」 then arrived *after* the acknowledgement.
  // `closeMenu` updated the card but left no absorber, so a tap still in flight
  // found neither a pending choice nor a redraw window and fell through to the
  // "genuinely stale" branch — telling the user their action failed when it had
  // in fact succeeded.
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  const result = adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "Pick", options: [{ id: "a", label: "A" }] },
  );
  await waitFor(() => adapter["pendingChoices"].size === 1, "prompt registration");
  const card = fake.sends[0];
  fake.handlers.cardAction({ messageId: card.messageId, chatId: "oc_chat", action: { tag: "button", value: { choice: "a" } } });
  await result;

  // The tap that answered the prompt started a 5s absorption window. The bridge
  // then does work before closing the card — in the reported case it sent the
  // acknowledgement first — so by the time `closeMenu` runs that window can have
  // lapsed, which is exactly when a late tap became a 「已失效」 notice.
  adapter["absorbingChoices"].delete(card.messageId);
  const sendsBefore = fake.sends.length;
  await adapter.closeMenu(card.messageId, "done");
  // A stray tap while the closing update is in flight.
  fake.handlers.cardAction({ messageId: card.messageId, chatId: "oc_chat", action: { tag: "button", value: { choice: "a" } } });
  await tick();
  assert.equal(
    fake.sends.length,
    sendsBefore,
    "a tap during the closing redraw must not produce a stale notice",
  );
  assert.ok(
    fake.cardUpdates.some((u) => u.messageId === card.messageId),
    "the card must still be replaced by the summary",
  );
});

test("the close card removes every interactive element the question card had", async (t) => {
  // Reported again: 「已经明确收到 ✅ 已收到你的回答…这时候就应该主动关闭前面那个按钮选择的位置」.
  // The close is ordered before the acknowledgement and does propagate its failures, so
  // the remaining question is whether the card it writes actually takes the buttons away.
  //
  // Feishu replaces the whole card on patch. That only removes the buttons if the patch
  // payload contains none of them — so this asserts the payload directly, rather than
  // trusting that "a close happened" is the same thing as "the buttons are gone".
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  const result = adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "Pick", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] },
  );
  await waitFor(() => adapter["pendingChoices"].size === 1, "prompt registration");
  const card = fake.sends[0];

  // What the question card contained: buttons. Recorded so the comparison is against the
  // real thing rather than a guess about what a choice card holds.
  const questionJson = JSON.stringify(card.payload);
  assert.match(questionJson, /"tag":"button"/, "the question card must actually offer buttons");

  fake.handlers.cardAction({ messageId: card.messageId, chatId: "oc_chat", action: { tag: "button", value: { choice: "a" } } });
  await result;
  await adapter.closeMenu(card.messageId, "done");

  const close = fake.cardUpdates.find((u) => u.messageId === card.messageId);
  assert.ok(close, "the close must redraw the question card");
  const closeJson = JSON.stringify(close.card);
  assert.doesNotMatch(closeJson, /"tag":"button"/, `the close payload must carry no buttons; got ${closeJson}`);
  assert.doesNotMatch(closeJson, /"tag":"action"/, `the close payload must carry no action block; got ${closeJson}`);
  assert.match(closeJson, /done/, "the close must still say what was answered");
});

test("a close whose redraw fails recalls the card instead of leaving its buttons live", async (t) => {
  // Reported across several rounds: 「已经提示收到回答的，能不能主动关闭按钮的菜单选项，避免用户
  // 再次误点」. The answer is submitted and the acknowledgement appears, yet the card keeps
  // its buttons. The ack is sent AFTER closeMenu, so the close definitely ran; what can
  // still fail is the redraw itself.
  //
  // The buttons are the problem, not the text. If the card cannot be rewritten there is no
  // way to keep it AND disarm it, so it is removed — whatever the API's reason for refusing.
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  const result = adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "Pick", options: [{ id: "a", label: "A" }] },
  );
  await waitFor(() => adapter["pendingChoices"].size === 1, "prompt registration");
  const card = fake.sends[0];
  fake.handlers.cardAction({ messageId: card.messageId, chatId: "oc_chat", action: { tag: "button", value: { choice: "a" } } });
  await result;

  fake.failCardUpdate = new Error("230099 card patch refused");
  // The close still rejects — the retry must see the failure — but by then the card is gone.
  await assert.rejects(() => adapter.closeMenu(card.messageId, "answered: A"), /230099/);

  assert.deepEqual(
    fake.recalls,
    [card.messageId],
    "the un-redrawable card must be recalled, or its buttons stay live",
  );
});

test("tapping revive actually brings the question back", async (t) => {
  // Reported: 「我点击显示选项，没有任何反应了。我不知道是什么状态」.
  //
  // The button appeared, the handler ran, and nothing happened — because expiry had ALREADY
  // resolved the prompt's promise, so the revive's resolve() was a silent no-op. A promise
  // settles once. The tap was swallowed with no error and no feedback of any kind.
  //
  // So the assertion is not "a tap was routed" but "the tap produced a real result".
  const { adapter, fake } = await startedAdapter({}, { shortChoiceTimeout: true });
  t.after(() => adapter.stop());

  const first = adapter.promptChoice({ chatKey: "oc_chat", chatType: "p2p" }, {
    title: "Pick",
    options: [{ id: "a", label: "A" }],
  });
  await waitFor(() => fake.sends.length === 1, "the question card");
  const cardId = fake.sends[0].messageId;
  // Let it expire. The promise stays pending by design, so it must NOT be awaited -- that is
  // the very change this test guards.
  await waitFor(() => fake.cardUpdates.length >= 1, "the expired card");

  // Let the expiry work finish before tapping, the way a real user taps seconds later. Without
  // this the tap can win a race against the expiry's own async block, and the test would pass
  // even against the broken version — which is exactly what happened on the first attempt.
  // Wait until the EXPIRY WORK IS FINISHED, not merely started: the expiry block awaits its
  // own card update, and with the old code that is when the prompt gets settled with
  // `undefined`. Tapping before that point would let the revive win a race it must not have to
  // win, and the test would pass against the broken build — which is what happened at first.
  await waitFor(() => adapter["pendingChoices"].size === 0, "the prompt to be retired");

  // Tap the revive button on the expired card.
  fake.handlers.cardAction({ messageId: cardId, chatId: "oc_chat", action: { tag: "button", value: { revive: "1" } } });

  const result = await Promise.race([first, new Promise((r) => setTimeout(() => r({ choice: "TIMEOUT" }), 1_000))]);
  assert.equal(
    result.choice,
    "revive",
    "the revive must settle the ORIGINAL prompt — before this fix the expiry had already settled it, so the tap was a silent no-op",
  );
});

test("a card abandoned after a failed in-place update is disarmed, not left tappable", async (t) => {
  // Reported: after answering, the previous question card kept its buttons. In a
  // multi-question interaction the card is reused — question 2 updates question 1's card in
  // place, so there is normally nothing left behind. The exception is when that update
  // fails: a fresh card is sent and the caller is moved to it, while the OLD card keeps
  // whatever it had, buttons included, and is never rewritten by anyone again.
  //
  // The code used to assert in a comment that "its buttons died the moment we gave up on
  // updating it". They do not — a rejected API call leaves the message exactly as it was.
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());

  const first = adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "First", options: [{ id: "a", label: "A" }] },
  );
  await waitFor(() => adapter["pendingChoices"].size === 1, "first prompt registration");
  const card1 = fake.sends[0];
  fake.handlers.cardAction({ messageId: card1.messageId, chatId: "oc_chat", action: { tag: "button", value: { choice: "a" } } });
  await first;

  // The next question must update card1 in place; make that fail, which is the case under
  // test. Scoped to the in-place update only: the disarm that follows is itself a card
  // update, and a failure that covered it too would be testing the recall path instead.
  const presented = [];
  const updateFailure = new Error("230099 element exceeds limit");
  fake.failCardUpdate = updateFailure;
  const originalUpdate = fake.updateCard;
  let failuresLeft = 1;
  fake.updateCard = async (messageId, payload) => {
    if (failuresLeft > 0) {
      failuresLeft -= 1;
      fake.failCardUpdate = undefined;
      throw updateFailure;
    }
    return originalUpdate.call(fake, messageId, payload);
  };
  const second = adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "Second", options: [{ id: "b", label: "B" }] },
    card1.messageId,
    undefined,
    (id) => presented.push(id),
  );
  await waitFor(() => fake.sends.length === 2, "fresh card after the failed update");

  // The abandoned card must have been rewritten to something non-interactive.
  const disarmed = fake.cardUpdates.find(
    (u) => u.messageId === card1.messageId && /menuExpired|Menu expired|已过期/.test(JSON.stringify(u.card)),
  );
  assert.ok(
    disarmed,
    `the abandoned card must be disarmed; updates for it: ${JSON.stringify(
      fake.cardUpdates.filter((u) => u.messageId === card1.messageId).map((u) => u.card),
    )}`,
  );
  assert.doesNotMatch(JSON.stringify(disarmed.card), /"tag":"button"/, "the disarmed card must carry no buttons");
  // And the caller follows the fresh card, so the next answer closes the one on screen.
  assert.equal(presented[presented.length - 1], fake.sends[1].messageId);

  fake.handlers.cardAction({ messageId: fake.sends[1].messageId, chatId: "oc_chat", action: { tag: "button", value: { choice: "b" } } });
  await second;
});

test("a failed card close propagates, so the outbound retry can act on it", async (t) => {
  // Reported live: the buttons stayed on screen after the answer. The close ended in
  // `.catch(() => undefined)`, which looked defensive and was the defect — it made
  // `closeMenu` unable to fail, and the service wraps this method in `retry()`, so a
  // transient redraw failure was swallowed on the first attempt and never retried.
  //
  // This asserts the contract the retry depends on: a redraw that fails must REJECT.
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  const result = adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "Pick", options: [{ id: "a", label: "A" }] },
  );
  await waitFor(() => adapter["pendingChoices"].size === 1, "prompt registration");
  const card = fake.sends[0];
  fake.handlers.cardAction({ messageId: card.messageId, chatId: "oc_chat", action: { tag: "button", value: { choice: "a" } } });
  await result;
  adapter["absorbingChoices"].delete(card.messageId);

  // Make the redraw fail the way a real API failure does. Two things must happen and they
  // are not in conflict: the close still REJECTS, so the service-layer retry gets its
  // chance; and the card is recalled, so a redraw that never recovers still leaves nothing
  // tappable behind.
  fake.failCardUpdate = new Error("230099 element exceeds limit");
  await assert.rejects(
    () => adapter.closeMenu(card.messageId, "done"),
    /230099/,
    "a failed close must reject so the service-layer retry sees it",
  );
  assert.deepEqual(fake.recalls, [card.messageId], "and the card must be recalled as the last resort");
});

test("feishu re-binding a card cancels its absorption window", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  const first = adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "One", options: [{ id: "a", label: "A" }] },
  );
  await waitFor(() => adapter["pendingChoices"].size === 1, "prompt registration");
  const card = fake.sends[0];
  fake.handlers.cardAction({ messageId: card.messageId, chatId: "oc_chat", action: { tag: "button", value: { choice: "a" } } });
  await first;

  // The next step of the menu reuses the same card. Its first tap must be
  // taken: the absorber covers the redraw gap, not the prompt that replaces it.
  const second = adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "Two", options: [{ id: "b", label: "B" }] },
    card.messageId,
  );
  // The updated card is verified before the old absorber is cleared and the
  // new listener takes over; a tap during that in-flight redraw stays absorbed.
  await waitFor(() => adapter["absorbingChoices"].has(card.messageId) === false, "new prompt binding");
  fake.handlers.cardAction({ messageId: card.messageId, chatId: "oc_chat", operator: { openId: "ou_sender" }, action: { tag: "button", value: { choice: "b" } } });
  assert.deepEqual(await second, { choice: "b", messageId: card.messageId });
});

test("feishu promptChoice refuses to present a card the caller already cancelled", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  const controller = new AbortController();
  controller.abort();
  const result = await adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "Gone", options: [{ id: "a", label: "A" }] },
    "om_card_1",
    controller.signal,
  );
  // A card for a question the host has abandoned is a menu nobody can ever
  // answer, so nothing goes out and nothing is registered. The id is handed
  // back so the caller can still replace or close the card it owns.
  assert.deepEqual(result, { choice: undefined, messageId: "om_card_1" });
  assert.equal(fake.sends.length, 0);
  assert.equal(fake.cardUpdates.length, 0);
  assert.equal(adapter["pendingChoices"].size, 0);
});

test("feishu promptChoice retires the card when the caller aborts", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  const controller = new AbortController();
  const result = adapter.promptChoice(
    { chatKey: "oc_chat", chatType: "p2p" },
    { title: "Pick", options: [{ id: "a", label: "A" }] },
    undefined,
    controller.signal,
  );
  await waitFor(() => adapter["pendingChoices"].size === 1, "prompt registration");
  const card = fake.sends[0];
  controller.abort();
  assert.deepEqual(await result, { choice: undefined, messageId: card.messageId });
  // The entry must not outlive the abort: a leftover would route later taps
  // into a promise nobody is waiting on, and hold its 60s timer open.
  assert.equal(adapter["pendingChoices"].size, 0);
  // The card itself is left alone — the caller is about to replace or close it,
  // so painting "expired" here would fight the caller's own update.
  assert.equal(fake.cardUpdates.length, 0);
});

test("feishu sendText strips the thread suffix and carries the reply target", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  // `oc_chat:thread=om_root` is a DSH session key, not a Feishu id — sending it
  // verbatim would 400. The thread is preserved by the reply target instead.
  await adapter.sendText({ chatKey: "oc_chat:thread=om_root", chatType: "group", replyRef: "om_msg_1" }, "hi there");
  const sent = fake.sends[0];
  assert.equal(sent.chatId, "oc_chat");
  assert.deepEqual(sent.payload, { text: "hi there" });
  assert.deepEqual(sent.opts, { replyTo: "om_msg_1" });
});

test("feishu sendCard renders atUsers as mentions and omits them when empty", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  await adapter.sendCard({ chatKey: "oc_chat", chatType: "group", atUsers: ["ou_a", "ou_b"] }, { markdown: "**done**" });
  assert.deepEqual(fake.sends[0].payload, { markdown: "**done**" });
  // The SDK turns each pair into an <at user_id=…> prefix; that is how a group
  // completion card nudges the requester who asked in the first place.
  assert.deepEqual(fake.sends[0].opts, {
    mentions: [{ key: "ou_a", openId: "ou_a" }, { key: "ou_b", openId: "ou_b" }],
  });
  // An empty list must leave the `mentions` key off entirely rather than send
  // an empty array the SDK would have to interpret.
  await adapter.sendCard({ chatKey: "oc_chat", chatType: "group", atUsers: [] }, { markdown: "plain" });
  assert.deepEqual(fake.sends[1].opts, {});
});

test("feishu sendFile sends images inline and everything else as an attachment", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  await adapter.sendFile({ chatKey: "oc_chat", chatType: "p2p" }, Buffer.from("png"), { filename: "shot.png" });
  // Images render inline; the bytes were read from the verified host handle.
  assert.deepEqual(fake.sends[0].payload, { image: { source: Buffer.from("png") } });
  await adapter.sendFile({ chatKey: "oc_chat", chatType: "p2p" }, Buffer.from("pdf"), { filename: "report.pdf" });
  // Everything else is an attachment labelled with the file's basename.
  assert.deepEqual(fake.sends[1].payload, { file: { source: Buffer.from("pdf"), fileName: "report.pdf" } });
  // An explicit filename wins, so a temp path like 3f9a-1b.dat still shows a
  // readable name to the user.
  await adapter.sendFile({ chatKey: "oc_chat", chatType: "p2p" }, Buffer.from("pdf"), { filename: "月度报告.pdf" });
  assert.equal(fake.sends[2].payload.file.fileName, "月度报告.pdf");
});

test("feishu streamText appends every chunk into one markdown stream", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  async function* chunks() {
    yield "He";
    yield "llo, ";
    yield "world";
  }
  await adapter.streamText({ chatKey: "oc_chat", chatType: "p2p", replyRef: "om_msg_1" }, chunks());
  const streamed = fake.streams[0];
  assert.equal(streamed.chatId, "oc_chat");
  // This transport has no progressive card editing: the SDK's markdown stream
  // controller owns flushing, so the adapter's only job is to hand over every
  // chunk in order — a dropped chunk is a silently truncated answer.
  assert.deepEqual(streamed.appended, ["He", "llo, ", "world"]);
  assert.deepEqual(streamed.opts, { replyTo: "om_msg_1" });
});

test("feishu streamText forwards empty and whitespace-only streams verbatim", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  async function* nothing() {}
  await adapter.streamText({ chatKey: "oc_chat", chatType: "p2p" }, nothing());
  // The adapter invents no content: an exhausted producer appends nothing.
  assert.deepEqual(fake.streams[0].appended, []);
  async function* blanks() {
    yield "\n";
    yield "   ";
  }
  await adapter.streamText({ chatKey: "oc_chat", chatType: "p2p" }, blanks());
  // Unlike the DingTalk adapter, this streamText has no `trim()` guard, so a
  // whitespace-only reply is forwarded as-is and the SDK's controller decides
  // what (if anything) to post. Pinned here so the behaviour is a decision
  // rather than an accident.
  assert.deepEqual(fake.streams[1].appended, ["\n", "   "]);
});

test("feishu promptChoice expires the card, leaving the revive open", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  // The 60s wait is mocked rather than slept through, so this path is actually
  // exercised instead of skipped for being slow.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = adapter.promptChoice({ chatKey: "oc_chat", chatType: "p2p" }, { title: "Late", options: [{ id: "a", label: "A" }] });
  // The pending entry is registered only after the card send resolves; setImmediate
  // drains those microtasks without needing a (now-mocked) timer.
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(adapter["pendingChoices"].size, 1);
  t.mock.timers.tick(60_000);
  // Expiry replaces the card with the "tap to continue" notice...
  assert.equal(fake.cardUpdates[0].messageId, fake.sends[0].messageId);
  assert.equal(fake.cardUpdates[0].card.header.title.content, feishuMessages("zh").menuExpired);
  assert.equal(adapter["pendingChoices"].size, 0);

  // ...but deliberately does NOT resolve the prompt any more.
  //
  // It used to resolve with `undefined`, and that is exactly what broke the revive button: a
  // promise settles once, so the button's later resolve("revive") was a silent no-op — the
  // reported 「点击显示选项，没有任何反应」. Leaving it pending is safe because the bridge races
  // this promise against a 5-second text-answer window, so nothing parks forever; a typed
  // answer still lands (covered by the text-answer tests).
  let settled = false;
  void result.then(() => { settled = true; });
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(settled, false, "expiry must leave the prompt open for the revive button");
  assert.equal(adapter["pendingRevives"].size, 1, "and register the revive handler for the card");
});



test("Feishu card taps accept only the original user, not a colleague or a recycled prompt", async (t) => {
  const { adapter, fake } = await startedAdapter();
  t.after(() => adapter.stop());
  const target = { chatKey: "oc_chat", chatType: "p2p" };
  const prompt = { title: "Approve", options: [{ id: "approval:allow", label: "Allow" }, { id: "approval:reject", label: "Deny" }] };
  const denied = adapter.promptChoice(target, prompt, undefined, undefined, undefined, { id: "first", senderKey: "ou_sender" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adapter["pendingChoices"].size, 1);
  const card = fake.sends.at(-1);
  const tap = (choice, openId = "ou_sender") => fake.handlers.cardAction({ chatId: "oc_chat", messageId: card.messageId, ...(openId === null ? {} : { operator: { openId } }), action: { tag: "button", value: { choice } } });
  tap("approval:allow", "ou_other");
  assert.equal(adapter["pendingChoices"].size, 1, "another colleague cannot retire the prompt");
  tap("approval:allow", null);
  assert.equal(adapter["pendingChoices"].size, 1, "an operator-less event cannot retire the prompt");
  tap("approval:reject");
  assert.equal((await denied).choice, "approval:reject");
  assert.equal(adapter["pendingChoices"].size, 0, "the accepted answer retires the scoped menu");
});

test("feishu reject/error handlers log compact reasons without echoing content", async (t) => {
  const rec = recordingLogger();
  const { adapter, fake } = await startedAdapter({}, { logger: rec.logger });
  t.after(() => adapter.stop());
  fake.handlers.reject({ reason: "no_permission", code: 230003, msg: { chatId: "oc_chat", content: "TOP SECRET" } });
  assert.equal(rec.warn.length, 1);
  assert.match(rec.warn[0], /no_permission/);
  assert.match(rec.warn[0], /230003/);
  assert.match(rec.warn[0], /chat=oc_chat/);
  // The raw event carries message content and sender PII; a log line that
  // dumped the JSON would leak private chat text into the host's log file.
  assert.ok(!rec.warn[0].includes("TOP SECRET"));
  fake.handlers.error(new Error("dispatcher down"));
  assert.match(rec.error[0], /inbound dispatcher error/);
  assert.match(rec.error[0], /dispatcher down/);
});
