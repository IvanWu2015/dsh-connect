import { test } from "node:test";
import assert from "node:assert/strict";

import {
  firstWorkspaceDirectory,
  workspaceDirectory,
  workspaceRows,
} from "../lib/workspace-path.js";
import { listWorkspaces } from "../lib/menus.js";
import { messages } from "../lib/i18n.js";

test("DSH 0.3 Workspace.path remains readable", () => {
  const registry = { list: () => [{ title: "Old", path: "C:/old" }] };
  assert.equal(workspaceDirectory(registry, registry.list()[0]), "C:/old");
  assert.equal(firstWorkspaceDirectory(registry), "C:/old");
  assert.deepEqual(workspaceRows(registry), [{ title: "Old", path: "C:/old" }]);
});

test("DSH 0.4 resolves the directory through the default environment", () => {
  const environments = new Map([
    ["env-a", "C:/work/a"],
    ["env-b", "C:/work/b"],
  ]);
  const registry = {
    list: () => [
      { id: "w1", title: "A", defaultEnvironmentId: "env-a", sessionIds: ["s1"] },
      { id: "w2", title: "B", defaultEnvironmentId: "env-b", sessionIds: [] },
    ],
    environments: { mainDirectory: (id) => environments.get(id) ?? (() => { throw new Error("unknown env"); })() },
  };
  assert.equal(workspaceDirectory(registry, registry.list()[0]), "C:/work/a");
  assert.equal(firstWorkspaceDirectory(registry), "C:/work/a");
  assert.deepEqual(workspaceRows(registry), [
    { path: "C:/work/a", title: "A", sessionIds: ["s1"] },
    { path: "C:/work/b", title: "B", sessionIds: [] },
  ]);

  // The chat-side workspace list feeds the same resolved path, not a missing field.
  const rows = listWorkspaces({ registry, workDir: "C:/chat", currentDirLabel: messages("en").currentDir, workspaces: [] });
  assert.deepEqual(rows.map((row) => row.path), ["C:/chat", "C:/work/a", "C:/work/b"]);
});

test("a Workspace whose environment disappeared is skipped rather than crashing a chat", () => {
  const registry = {
    list: () => [{ title: "Gone", defaultEnvironmentId: "env-missing" }],
    environments: { mainDirectory: () => { throw new Error("EnvironmentUnknownError"); } },
  };
  assert.equal(workspaceDirectory(registry, registry.list()[0]), "");
  assert.equal(firstWorkspaceDirectory(registry), undefined);
  assert.deepEqual(workspaceRows(registry), []);
});

test("the first valid workspace is used when an earlier workspace lost its environment", () => {
  const registry = {
    list: () => [
      { title: "Gone", defaultEnvironmentId: "env-missing" },
      { title: "Usable", defaultEnvironmentId: "env-good" },
    ],
    environments: { mainDirectory: (id) => (id === "env-good" ? "C:/usable" : (() => { throw new Error("gone"); })()) },
  };
  assert.equal(firstWorkspaceDirectory(registry), "C:/usable");
  assert.deepEqual(workspaceRows(registry).map((row) => row.path), ["C:/usable"]);
});

test("a new 0.4 Workspace without a legacy path still works when create() returns a title", () => {
  const registry = {
    list: () => [],
    environments: { mainDirectory: (id) => (id === "e1" ? "C:/new" : "") },
  };
  assert.equal(
    workspaceDirectory(registry, { title: "New", defaultEnvironmentId: "e1" }),
    "C:/new",
  );
});
