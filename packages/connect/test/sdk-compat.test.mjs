import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as zlib from "node:zlib";
import * as connect from "../lib/index.js";
import { cards, recordingAdapter, waitFor } from "./bridge-harness.mjs";
import { makeSdkRuntime } from "./sdk-runtime.mjs";

// Built plugin + target AgentLoop/SessionStore/Cordis; only chat and model are local.
test("target SDK registers the plugin and completes a bridge turn", { timeout: 30000 }, async (t) => {
  // DSH's 0.3 JSONL persistence imports Node's zstd API. That fixture cannot
  // even be imported on Node 20; skip only this full-SDK integration there.
  if (typeof zlib.createZstdCompress !== "function") {
    t.skip("DSH 0.3 persisted-session fixture requires Node.js zlib zstd support (Node >= 22.15)");
    return;
  }
  const sdk = await makeSdkRuntime();
  const previousCwd = process.cwd();
  // ConnectService deliberately lets a dsh.shared.config.json in the current
  // directory override workDir/stateDir. This repository's checked-in shared
  // config names the maintainer's Windows workspace, so running from the repo
  // root on Linux made the SDK reject that drive path as non-absolute. Isolate
  // this live-host test in its temporary directory just like the real host.
  process.chdir(sdk.workDir);
  const stateDir = mkdtempSync(join(tmpdir(), "connect-sdk-state-"));
  const adapter = recordingAdapter("target");
  const app = { channel: "target", chatKey: "compat", chatType: "p2p", senderKey: "user" };
  t.after(async () => {
    process.chdir(previousCwd);
    for (const runner of sdk.root.get("connect")?.["runners"]?.values() ?? []) await runner.dispose();
    await sdk.teardown();
    sdk.cleanup();
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });
  sdk.root.provide("credentials", { resolve: async () => null, describe: async () => ({ configured: false }), set: async () => {}, unset: async () => {} });
  const bridge = await sdk.connect(connect.default ?? connect, { channels: [], stateDir, language: "en", workDir: sdk.workDir, notifyLevel: "full", allowUsers: [app.senderKey], allowChats: [app.chatKey] });
  const service = bridge.get("connect");
  assert.ok(service);
  service.registerAdapter(adapter);
  await service.handleInbound({ ...app, text: "target-runtime-echo", replyRef: "target-runtime-1" });
  const completed = await waitFor(() => sdk.store.list().some(session => session.seq > 0) && adapter.sent.some(m => m.kind === "stream"), 15000);
  if (!completed) {
    const diagnostic = {
      sessions: sdk.store.list().map(session => ({ seq: session.seq })),
      sent: adapter.sent.map(m => ({ kind: m.kind, text: (m.text ?? m.markdown ?? "").slice(0, 500) })),
      logs: sdk.logs,
    };
    assert.fail(`the real target loop must write a turn and stream to the bridge: ${JSON.stringify(diagnostic)}`);
  }
  assert.ok(cards(adapter).some(m => m.markdown.includes("target-runtime-echo")), `expected reply excerpt, got ${JSON.stringify(adapter.sent.map(m => m.text ?? m.markdown))}`);
  const rejected = sdk.logs.find(line => /readEvents|snapshotEvents/.test(line));
  assert.equal(rejected, undefined, "the bridge must read and settle the committed turn without calling deprecated Session reads");
});
