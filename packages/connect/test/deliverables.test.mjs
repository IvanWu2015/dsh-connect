import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { collectPresentedFiles } from "../lib/deliverables.js";
import { readDeliverableFile } from "../lib/files.js";
import { makeBridge, waitFor } from "./bridge-harness.mjs";

test("collectPresentedFiles picks only this turn's valid, unique declarations", () => {
  const events = [
    { seq: 1, type: "deliverables/presented", data: { files: [{ path: "old.pdf" }] } },
    { seq: 2, type: "deliverables/presented", data: { files: [
      { path: "report.pdf", description: "Final report" },
      { path: "report.pdf", description: "duplicate path is delivered once" },
      { path: "   " },
      { description: "no path" },
      null,
    ] } },
    { seq: 3, type: "assistant/message", data: {} },
    { seq: 4, type: "deliverables/presented", data: { files: [{ path: "chart.png" }] } },
    { seq: 5, type: "deliverables/presented", data: { files: "not an array" } },
  ];
  assert.deepEqual(collectPresentedFiles(events, 1), [
    { path: "report.pdf", description: "Final report" },
    { path: "chart.png" },
  ]);
  // Older callers/tests may pass events without seq: they are still considered.
  assert.deepEqual(collectPresentedFiles([{ type: "deliverables/presented", data: { files: [{ path: "x" }] } }], 0), [{ path: "x" }]);
  assert.deepEqual(collectPresentedFiles(undefined ?? [], 0), []);
});

test("readDeliverableFile refuses a model-declared host file outside the workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-connect-deliverable-read-"));
  try {
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const outside = join(root, "outside.txt");
    writeFileSync(join(workspace, "inside.txt"), "workspace bytes", "utf8");
    writeFileSync(outside, "model-selected host bytes", "utf8");
    const denied = await readDeliverableFile(outside, workspace);
    assert.equal("error" in denied && denied.error, "outside");
    assert.equal("data" in denied, false);
    assert.equal(isAbsolute(root), true);
    const allowed = await readDeliverableFile(join(workspace, "inside.txt"), workspace);
    assert.equal("error" in allowed, false);
    assert.equal(allowed.data.toString(), "workspace bytes");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a completed turn sends workspace files once and refuses a model-declared outside file", async () => {
  const work = mkdtempSync(join(tmpdir(), "dsh-connect-deliverables-"));
  const outside = mkdtempSync(join(tmpdir(), "dsh-connect-deliverables-outside-"));
  const previous = process.cwd();
  process.chdir(work);
  writeFileSync(join(work, "report.txt"), "quarterly numbers", "utf8");
  writeFileSync(join(outside, "chart.png"), "fake-png", "utf8");
  const bridge = await makeBridge({
    stateDir: join(work, "state"),
    language: "en",
    planFor: {
      presentedFiles: [
        { path: "report.txt", description: "Quarterly report" },
        { path: join(outside, "chart.png") },
      ],
    },
  });
  try {
    const adapter = bridge.addAdapter("feishu");
    await bridge.inbound({ channel: "feishu", chatKey: "dm", senderKey: "user", text: "make the report", replyRef: "m1" });
    assert.ok(await waitFor(() => adapter.sent.some((entry) => entry.kind === "text" && entry.text.includes("chart.png") && entry.text.includes("Could not deliver")), 3000), "the outside file was not refused visibly");
    const files = adapter.sent.filter((entry) => entry.kind === "file");
    assert.deepEqual(files.map((entry) => entry.filename), ["report.txt"], "bytes from a model-selected host file outside the workspace were uploaded");
    assert.equal(files[0].data.toString(), "quarterly numbers");
    const texts = adapter.sent.filter((entry) => entry.kind === "text").map((entry) => entry.text);
    assert.ok(texts.some((text) => text.includes("Delivered:") && text.includes("report.txt") && text.includes("Quarterly report")));
    assert.equal(texts.some((text) => text.includes(outside)), false, "the rejected absolute host path leaked into chat");
    assert.equal(texts.some((text) => text.includes("fake-png")), false);
  } finally {
    await bridge.dispose();
    process.chdir(previous);
    rmSync(work, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a missing presented file is reported, not silently dropped, and other files still deliver", async () => {
  const work = mkdtempSync(join(tmpdir(), "dsh-connect-deliverables-missing-"));
  const previous = process.cwd();
  process.chdir(work);
  writeFileSync(join(work, "good.txt"), "good", "utf8");
  const bridge = await makeBridge({
    stateDir: join(work, "state"),
    language: "en",
    planFor: { presentedFiles: [{ path: "gone.txt" }, { path: "good.txt" }] },
  });
  try {
    const adapter = bridge.addAdapter("feishu");
    await bridge.inbound({ channel: "feishu", chatKey: "dm", senderKey: "user", text: "go", replyRef: "m1" });
    assert.ok(await waitFor(() => adapter.sent.some((entry) => entry.kind === "file" && entry.filename === "good.txt"), 3000));
    const texts = adapter.sent.filter((entry) => entry.kind === "text").map((entry) => entry.text);
    assert.ok(texts.some((text) => text.includes("Could not deliver file") && text.includes("gone.txt")), "missing file was not reported");
  } finally {
    await bridge.dispose();
    process.chdir(previous);
    rmSync(work, { recursive: true, force: true });
  }
});
