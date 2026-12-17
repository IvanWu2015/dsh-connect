/** Target SDK protocol fixture: real AgentLoop, SessionStore and Cordis; a local LLM adapter. */
import { Context } from "@deepseek-ai/cordis";
import { AgentDefaultModelConfig } from "@deepseek-ai/dsh-agent-default-model";
import { AgentRegistry } from "@deepseek-ai/dsh-agent";
import { LlmAdapter, LlmRuntime } from "@deepseek-ai/dsh-llm";
import { PersistedSessionDataService } from "@deepseek-ai/dsh-session-data-persisted";
import { SessionStore } from "@deepseek-ai/dsh-session-store";
import { Session } from "@deepseek-ai/dsh-session-store";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import * as NativeTools from "@deepseek-ai/dsh-tool-registry-native";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Use the shipped persisted-data adapter, not a fresh in-memory fake Session.

class EchoAdapter extends LlmAdapter {
  providerInfo(provider) { return { id: provider, name: "Local protocol test adapter" }; }
  async *stream(options) {
    const text = options.messages.filter(m => m.role === "user").at(-1)?.content.filter(b => b.type === "text").map(b => b.text).join("") ?? "";
    yield { type: "text-delta", index: 0, text };
    yield { type: "finish", reason: "stop" };
  }
}

export async function makeSdkRuntime() {
  // Loaded only when the full SDK integration runs. Its JSONL persistence
  // dependency imports Node's zstd API, which is absent on Node 20; leaving
  // this static let merely importing this fixture crash the Node 20 test job
  // before its feature check could skip that integration.
  const JsonlPersistence = await import("@deepseek-ai/dsh-session-persistence-jsonl");
  const root = new Context();
  const workDir = mkdtempSync(join(tmpdir(), "connect-sdk-"));
  const logs = [];
  root.provide("logger", { info() {}, warn() {}, error: (...args) => logs.push(args.map(String).join(" ")), debug() {} });
  const store = new SessionStore(root);
  const llm = new LlmRuntime(root);
  llm.registerAdapter(["target-provider"], new EchoAdapter());
  await root.plugin({ name: "target-persisted-data", apply(ctx) { new PersistedSessionDataService(ctx); } });
  await root.plugin({ name: "target-projections", inject: ["sessionData"], apply(ctx) { new SessionProjectionRegistry(ctx); } });
  await root.plugin(JsonlPersistence, { root: join(workDir, 'sessions'), compression: 'none' });
  // The target SDK still exposes the deprecated helper internally. Run the
  // integration test against the consumer-facing async read contract instead.
  // Permit only SDK-internal calls; the bridge may not use this method.
  const deprecatedSnapshot = Session.prototype.snapshotEvents;
  Object.defineProperty(Session.prototype, "snapshotEvents", {
    configurable: true,
    value: function (...args) {
      const stack = new Error().stack;
      if (stack.includes("packages/connect/lib/runner.js") || stack.includes("packages\\connect\\lib\\runner.js")) {
        throw new TypeError("snapshotEvents is not available to plugins; use readEvents()");
      }
      return deprecatedSnapshot.apply(this, args);
    },
  });
  await root.plugin(SystemPrompt);
  await root.plugin(ToolsService);
  await root.plugin(NativeTools);
  await root.plugin(AgentRegistry);
  const defaultModel = Object.create(AgentDefaultModelConfig.prototype);
  let selection = { provider: "target-provider", model: "target-model", reasoningEffort: "high" };
  defaultModel.currentSelection = () => selection;
  defaultModel.saveSelection = async (next) => { selection = next; };
  defaultModel.ctx = root;
  root.provide("agentDefaultModel", defaultModel);
  root.provide("skills", {});
  const { AgentLoop } = await import("@deepseek-ai/dsh-agent-loop");
  await root.plugin(AgentLoop, { maxParallelToolCalls: 1 });
  return {
    root, store, workDir, logs,
    async connect(plugin, config) {
      await root.plugin(plugin, config);
      return root;
    },
    teardown: async () => {
      await root.fiber.dispose();
      Session.prototype.snapshotEvents = deprecatedSnapshot;
      for (const session of store.list()) {
        try { await store.flush(session); } catch {}
      }
    },
    cleanup: () => rmSync(workDir, { recursive: true, force: true, retries: 5, retryDelay: 150 }),
  };
}
