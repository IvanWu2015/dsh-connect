/**
 * `dsh-connect` — the single all-in-one plugin that bridges DeepSeek Harness to
 * chat platforms. It bundles the channel-agnostic `connect` service (adapter
 * registry, inbound routing, authorization, proactive notify), every channel
 * adapter (Feishu/Lark, Telegram, DingTalk, Web mirror), and the web-settings
 * stack (host RPC + credential store + settings pane) into one package.
 *
 * Install one plugin, write one `dsh-connect` config block, and enable exactly
 * the channels you use via `channels`.
 *
 * @module dsh-connect
 */
import { dirname, join } from "node:path";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import type { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { ConnectService } from "./service.js";
import type { ConnectConfig } from "./runner.js";
import { resolveStateDir } from "./state-dir.js";
import {
  CHANNELS,
  extractConfigSecrets,
  injectSecrets,
  type ChannelApply,
  type ChannelName,
  type ChannelsConfig,
} from "./settings/channels.js";
import { ChannelRuntime } from "./settings/channel-runtime.js";
import { composeChannelStatus } from "./settings/channel-status.js";
import {
  CONNECT_PRESENTATION,
  installConnectSection,
  materializeConfig,
  paneConfigFields,
  sectionOf,
  type LiveConnectSection,
  type SettingsProviderLike,
} from "./settings/namespace.js";
import { importLegacySection } from "./settings/legacy-import.js";
import { installSettingsRpc } from "./settings/settings-rpc.js";
import { createSettingsService } from "./settings/settings-service.js";
import { createFeishuOnboarding, enableFeishuConfig, type FeishuOnboardingRegistry } from "./settings/feishu-onboarding.js";
import { setEventSubscription } from "./settings/app-config.js";
import {
  CHANNEL_SECRET_KEYS,
  createCredentialStore,
  type CredentialStore,
  type CredentialsProvider,
} from "./settings/credential-store.js";
import { register as feishuRegister, loadCredentials, onboardFeishu, saveCredentials as saveFeishuCredentials } from "./channels/feishu/index.js";
import { register as telegramRegister } from "./channels/telegram/index.js";
import { register as dingtalkRegister } from "./channels/dingtalk/index.js";
import { register as webRegister } from "./channels/web/index.js";
import { buildDoctorReport, type DirectoryProbe, type DoctorReport } from "./doctor.js";
import { firstWorkspaceDirectory, type WorkspaceRegistryLike } from "./workspace-path.js";

export { ConnectService } from "./service.js";
export { AgentRunner, resolveConnectConfig } from "./runner.js";
export { MenuController } from "./menu-controller.js";
export type { MenuHost } from "./menu-controller.js";
export type { ConnectConfig, ResolvedConnectConfig } from "./runner.js";
export { applyStreamChunk, applyToolCall, classifyError, isResumableFailure, questionTextOf, showsLiveStatus, summarizeTurn, toolCallSummary } from "./stream.js";
export type { ErrorCategory, NotifyLevel, StreamChunkLike, StreamState } from "./stream.js";
export { InteractionBridge, decodeTextAnswer } from "./interaction.js";
export type { AskQuestionLike } from "./interaction.js";
export { BindingStore } from "./binding.js";
export type { ChatBinding, ChatSessionRecord } from "./binding.js";
export { createAsyncQueue } from "./stream.js";
export { menuTitle, rootMenuSections, reasonLabel, goalPhaseLabel, listWorkspaces, menuRender } from "./menus.js";
export type { MenuId, MenuItem } from "./menus.js";
export { InboundDedup } from "./dedup.js";
export { retry, withOutboundRetry } from "./retry.js";
export type { RetryOptions } from "./retry.js";
export { TeamStore, dayKey, generateInviteCode, normalizeInviteCode } from "./team.js";
export type { InviteCreated, RedeemResult, TeamInvite, TeamMember, TeamMutationResult, TeamRole, UsageDay, UsageTotals } from "./team.js";
export { buildDoctorReport, doctorReady } from "./doctor.js";
export type { DirectoryProbe, DoctorCheck, DoctorCheckId, DoctorReport, DoctorStatus } from "./doctor.js";
export { acquire as acquireLock, canWrite as lockCanWrite, isLockTimedOut, release as releaseLockState, DEFAULT_LOCK_TIMEOUT_MS } from "./mirror-lock.js";
export type { LockState, QueuedMessage } from "./mirror-lock.js";
export { ReminderStore, formatRemindAt, parseRemindTime } from "./scheduler.js";
export type { ScheduledReminder } from "./scheduler.js";
export { parseCommand, helpText } from "./commands.js";
export type { Command } from "./commands.js";
export { messages } from "./i18n.js";
export type { Language, Messages } from "./i18n.js";
export type {
  ChatType,
  ChoiceOption,
  ChoicePrompt,
  ChoiceResult,
  InboundMessage,
  OutboundTarget,
  SummaryCard,
  TurnReason,
  TurnOutcome,
  AsyncQueue,
  ChannelAdapter,
} from "./types.js";

// Channel adapters (exposed as namespaces so each channel's Config/apply/register
// never collide with the merged plugin's own top-level exports).
export * as feishu from "./channels/feishu/index.js";
export * as telegram from "./channels/telegram/index.js";
export * as dingtalk from "./channels/dingtalk/index.js";
export * as web from "./channels/web/index.js";

// Web-settings stack (host RPC + credential store + persistence + client model).
export * as settings from "./settings/index.js";

/**
 * Backward-compat: on boot, seed the credential store from secrets a channel
 * config already carries (e.g. `feishu.appId`/`appSecret` written into the
 * profile before the web-settings pane existed). Keeps the pane's presence
 * reporting honest — an upgraded user whose channels work via config-file
 * secrets sees them as "已配置" instead of "未配置凭据".
 *
 * Non-destructive by design: a ref the store already holds is never re-written
 * (pane-saved credentials always win), and only refs present in the config
 * (non-empty string, at their real flat/nested location) are migrated. Secrets
 * still never reach the settings state file — they only move into the store.
 */
async function seedCredentialRefs(
  provider: CredentialsProvider,
  secretKeys: Record<string, string>,
  secrets: Record<string, string>,
): Promise<void> {
  for (const [configKey, ref] of Object.entries(secretKeys)) {
    const value = secrets[configKey];
    if (value === undefined) continue;
    let alreadyConfigured = false;
    try {
      alreadyConfigured = (await provider.describe(ref)).configured === true;
    } catch {
      alreadyConfigured = false;
    }
    if (alreadyConfigured) continue;
    try {
      await provider.set(ref, value);
    } catch {
      // Per-ref migration failure should never block activation.
    }
  }
}

/**
 * Fold credentials left behind by the legacy one-click onboarding file into the
 * store. Feishu's onboarding predates the credential store and wrote its own
 * JSON, which nothing but the adapter read — so a user who onboarded before the
 * store existed had a working bot that the settings pane reported as
 * 「未配置凭据」 forever. Migration is idempotent and never overwrites a value the
 * store already holds.
 */
async function migrateOnboardedSecrets(
  provider: CredentialsProvider,
  enabled: readonly ChannelName[],
): Promise<void> {
  if (!enabled.includes("feishu")) return;
  let onboarded: { appId: string; appSecret: string } | null = null;
  try {
    onboarded = loadCredentials();
  } catch {
    return;
  }
  if (onboarded === null) return;
  await seedCredentialRefs(provider, CHANNEL_SECRET_KEYS.feishu, {
    appId: onboarded.appId,
    appSecret: onboarded.appSecret,
  });
}

async function migrateConfigSecrets(
  provider: CredentialsProvider,
  cfg: ConnectSettingsConfig,
  enabled: readonly ChannelName[],
): Promise<void> {
  for (const ch of enabled) {
    const secretKeys = CHANNEL_SECRET_KEYS[ch] ?? {};
    if (Object.keys(secretKeys).length === 0) continue;
    const raw = (cfg as Record<string, unknown>)[ch] as Record<string, unknown> | undefined;
    const secrets = extractConfigSecrets(raw, ch, secretKeys);
    if (Object.keys(secrets).length === 0) continue;
    await seedCredentialRefs(provider, secretKeys, secrets);
  }
  await migrateOnboardedSecrets(provider, enabled);
}

/**
 * The profile entry id this instance was loaded from (`connect`).
 *
 * This — not the package name — is what `SettingsForms.replace()` addresses:
 * its own jsdoc calls the first argument "Profile entry id". It comes from the
 * loader entry, which is attached to the fiber at runtime but *typed* only in
 * `cordis-plugin-loader`'s `declare module` augmentation; that package is the
 * host's loader, not a dependency of this plugin, so importing the type is not
 * an option and the narrow cast below is the whole of the compromise. Returns
 * `undefined` outside a loader (`new Context().plugin(...)` in a test), which
 * `installConnectSection` reports and degrades on rather than failing.
 */
function entryId(ctx: Context): string | undefined {
  const fiber = (ctx as { fiber?: { entry?: { options?: { id?: unknown } } } }).fiber;
  const id = fiber?.entry?.options?.id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/**
 * The Harness home as the host resolved it, when it told us.
 *
 * `profileContext.home` is the authoritative answer (it also covers a home
 * configured outside the environment); `undefined` hands the question to
 * `resolveHarnessHome()`, which repeats the `$DSH_HOME` → `~/.dsh` precedence on
 * its own. The pre-0.2 settings document lived in the *home*, not in the
 * profile directory, which is why this is not derived from the state dir.
 */
function harnessHome(ctx: Context): string | undefined {
  const profile = (ctx as { get?: (name: string) => unknown }).get?.("profileContext") as
    | { home?: unknown }
    | undefined;
  return typeof profile?.home === "string" ? profile.home : undefined;
}

/**
 * The active profile's patch file — `~/.dsh/profiles/<profile>/cordis.patch.yml`.
 *
 * Same `profileContext` service as above (`profileContext.patchPath`), and the
 * same reason for going through `ctx.get`: the field is the host's, not ours.
 * The one-shot legacy import anchors its marker on this path, because the
 * marker means "this profile entry has already consumed the legacy document" and
 * a profile is the only unit that can move without that staying true.
 */
function profilePatchPath(ctx: Context): string | undefined {
  const profile = (ctx as { get?: (name: string) => unknown }).get?.("profileContext") as
    | { patchPath?: unknown }
    | undefined;
  return typeof profile?.patchPath === "string" ? profile.patchPath : undefined;
}

/** One-line error text for a warning line; `String()` for a thrown non-Error. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Cordis plugin name used by loader diagnostics. */
export const name = "connect";

/**
 * Host-plane services this plugin must wait for before `apply` runs. All four
 * are rows in the always-loaded `@deepseek-ai/dsh-base` bundle — the shared core
 * of every base-backed profile — so requiring them cannot stall the plugin in
 * any profile that can load `dsh-connect` at all.
 *
 * `credentials` must be listed here, not read lazily inside `apply`: a
 * `ctx.get("credentials")` at apply time returns `undefined`, because this
 * plugin activates before the credentials row does. That silently disabled the
 * whole credential path — `migrateConfigSecrets` never seeded the store (so an
 * upgraded user's working channels displayed "未配置凭据"), `injectSecrets`
 * never merged store-backed secrets into a channel config, and
 * `settings.saveCredentials` threw `not-configured` for every pane save. Note
 * cordis v4 has no `?` optional-inject marker, so `"credentials?"` would be read
 * as a required service literally named `"credentials?"` — that is a syntax
 * hazard, not a reason the service itself is unavailable.
 */
export const inject = ["agents", "sessions", "agentDefaultModel", "credentials"];

/**
 * Full plugin config: the channel-agnostic core fields plus the channel
 * selector (`channels`), shared `channelDefaults`, per-channel config, and the
 * web-settings state path. Each channel's own `Config` schema is also exported
 * (as `feishu.Config`, etc.) for reference; the merged entry validates loosely.
 *
 * Two families of key carry `.volatile()`, and *only* these two:
 *
 * - the **general settings** below (`language`, `workDir`, `allowUsers`, …) —
 *   the values the pane's 通用设置 view edits, which the chat commands set;
 * - the **pane fields** spread from `paneConfigFields()` at the bottom.
 *
 * `.volatile()` is what makes a field hot-committable: the loader replaces the
 * reference in place when the profile entry changes, and `sectionOf` is what
 * projects it back out on a write. A general key left non-volatile would still
 * be *stored* by `replace()` — and then silently dropped by the next write,
 * because only volatile paths survive the reset. Keep the two lists in step.
 *
 * The declaration stays end-to-end on the leaves; no container is volatile (a
 * volatile container would copy `appSecret` into the profile). `stateDir`,
 * `visionModel` and `settingsStatePath` are deliberately *not* volatile: they
 * are advanced or non-scalar, and the pane does not offer them.
 */
export const Config = z.object({
  /** Agent preset id composed into each bound session; omit for the roster default. */
  agentPreset: z.string().volatile(),
  /** Absolute working directory per agent; defaults to the process cwd. */
  workDir: z.string().volatile(),
  /** Optional workspace directories offered by the `/dir` chooser. */
  workspaces: z.array(z.string()).volatile(),
  /** Vision-capable model used to describe images when the main model can't see them. */
  visionModel: z.object({ provider: z.string(), model: z.string() }),
  /** User-facing message language: `zh` (default) or `en`. */
  language: z.union([z.const("zh"), z.const("en")]).volatile(),
  /** Sender allowlist; empty = all senders allowed. */
  allowUsers: z.array(z.string()).volatile(),
  /** Chat allowlist; empty = all chats allowed. */
  allowChats: z.array(z.string()).volatile(),
  /**
   * Opt-in team mode: configured allowUsers become owners; invited members and
   * admins are persisted under stateDir/team.json. Off by default.
   */
  teamMode: z.boolean().volatile(),
  /**
   * Group conversation granularity: `shared` (default) or `per-user` (one DSH
   * session + binding per group sender). Takes effect on next restart.
   */
  groupSessionMode: z.union([z.const("shared"), z.const("per-user")]).volatile(),
  /**
   * Per-channel access control. Identifiers are channel-specific — a Feishu
   * `ou_…` open id is meaningless to Telegram, whose user ids are numeric — so a
   * single global list cannot be correct for two channels at once. A channel
   * declared here overrides `allowUsers`/`allowChats` for itself.
   */
  // `z.any()` rather than `z.dict(z.object(...))`: the per-channel shape is
  // resolved and validated in `resolveConnectConfig`, and a nested `z.dict` here
  // leaks a cosmokit type into the `Config` export (TS2742 — the declaration
  // stops being nameable). `paneConfigFields` uses the same convention for its
  // nested objects.
  channelAccess: z.any().volatile(),
  /** Directory for the bindings.json routing store. */
  stateDir: z.string(),
  /** Automatically create a Web mirror for new sessions (default: true). */
  autoMirror: z.boolean().volatile(),
  /** Liveness heartbeat interval ms for the streaming card; 0 disables it (default: 60000). */
  streamHeartbeatMs: z.number().volatile(),
  /** Default notification level for streaming replies. Default 'result' (final answer only) keeps cards short. */
  notifyLevel: z.union([z.const("full"), z.const("important"), z.const("result")]).volatile(),
  /** Proactive progress-notice interval ms when a turn stays silent (default: 300000 = 5 min; 0 disables). */
  progressTimeoutMs: z.number().volatile(),
  /** Compact the session automatically when context usage crosses `autoCompactThresholdPct` (default: false). */
  autoCompact: z.boolean().volatile(),
  /**
   * Context-window usage (`inputTokens / contextWindow`, as a percentage) at
   * which `autoCompact` fires (default: 80).
   */
  autoCompactThresholdPct: z.number().volatile(),
  /**
   * Retry a turn that stopped on a transient network/provider failure (default: false).
   *
   * Volatile like the other pane fields: a non-volatile general key would still save, but the
   * projection on the next write would reset it.
   */
  autoResume: z.boolean().volatile(),
  /** Interval between automatic resume attempts, in ms (default: 120000). */
  autoResumeIntervalMs: z.number().volatile(),
  /**
   * Channels to activate, shared `channelDefaults`, and the per-channel options
   * the settings pane edits. Spread from `paneConfigFields()` rather than
   * restated: those are exactly the fields a profile entry is allowed to
   * hot-commit, so declaring them here as `volatile` leaves is what turns a pane
   * save into a live change instead of a remount (see `settings/namespace.ts`).
   * Each channel's `appSecret`/`appId`/`botToken` stays *outside* this set on
   * purpose — a volatile container would copy the secret into the profile.
   */
  ...paneConfigFields(),
  /** Optional path to persist web-settings edits (non-secret). */
  settingsStatePath: z.string(),
});

/** The merged plugin's config type (core fields + channel selector + settings). */
export interface ConnectSettingsConfig extends ConnectConfig {
  /** Channels to activate; default: all built-in channels. */
  channels?: ChannelName[];
  /** Keys applied to every channel that doesn't set its own (e.g. a shared `language`). */
  channelDefaults?: Record<string, unknown>;
  feishu?: Record<string, unknown>;
  telegram?: Record<string, unknown>;
  dingtalk?: Record<string, unknown>;
  web?: Record<string, unknown>;
  /** Optional path to persist web-settings edits (non-secret). */
  settingsStatePath?: string;
}

/** Convenience alias for the settings stack's channel-orchestration config. */
export type { ChannelsConfig, ChannelApply } from "./settings/channels.js";

declare module "@deepseek-ai/cordis" {
  interface Context {
    connect: ConnectService;
  }
}

/**
 * Register the `connect` service and start the enabled channel adapters, then
 * expose the web-settings RPC. `connect` is constructed first and passed *by
 * instance* into each channel's `register` — never resolved via
 * `ctx.get("connect")`, which returns undefined inside this plugin's own
 * `apply` (the fiber is still LOADING until this function resolves).
 */
export async function apply(ctx: Context, config: ConnectSettingsConfig | null = {}): Promise<void> {
  // `config` as the loader resolved it. The pane-editable field set is declared
  // `volatile` (see `Config` above), so those fields arrive here as *references*
  // (`{ get() }`) whose value the loader replaces in place, while ordinary
  // fields arrive as plain data. Both are kept: every consumer below works on a
  // materialized plain-data copy (`cfg`, and nothing mutates the caller's
  // object — `materializeConfig` copies as it walks), and the references stay
  // behind in `rawConfig` so a pane save can be read back without re-running
  // `apply`.
  const rawConfig = (config ?? {}) as ConnectSettingsConfig;
  const cfg: ConnectSettingsConfig = materializeConfig(rawConfig);
  const connect = new ConnectService(ctx, cfg);

  // DSH credentials store: report presence + inject secrets into each channel
  // config so store-backed secrets reach the adapter without the config file
  // carrying them. `credentials` is a declared inject (see `inject` above), so
  // it is guaranteed present by the time `apply` runs; the optional `ctx.get()`
  // read is kept only so a bare context (unit tests) degrades to "no store"
  // rather than throwing.
  const credentialsProvider = (ctx as { get?: (name: string) => unknown }).get?.("credentials") as CredentialsProvider | undefined;
  let credentialStore: CredentialStore | undefined;
  if (credentialsProvider) {
    try { credentialStore = createCredentialStore(credentialsProvider); } catch { credentialStore = undefined; }
  }
  const wanted = cfg.channels ?? CHANNELS;
  // Migrate config-file secrets into the store before activation, so an upgraded
  // user's already-working channels report as configured (and the store becomes
  // the single source of truth). Best-effort: never blocks the plugin load.
  if (credentialStore && credentialsProvider) {
    try {
      await migrateConfigSecrets(credentialsProvider, cfg, wanted);
    } catch {
      // Ignore a migration failure; activation continues with existing config.
    }
  }
  const finalCfg = credentialStore
    ? await injectSecrets(cfg, wanted, (name) => credentialStore.get(name))
    : cfg;

  // Each channel's register receives the connect instance directly.
  const channels: Record<string, ChannelApply<Context>> = {
    // Feishu additionally gets the credential store so a completed one-click
    // onboarding lands in the DSH store (and not only in its own legacy file).
    feishu: (_ctx, channelConfig) => feishuRegister(connect, channelConfig, _ctx, { credentialStore }),
    telegram: (_ctx, channelConfig) => telegramRegister(connect, channelConfig, _ctx),
    dingtalk: (_ctx, channelConfig) => dingtalkRegister(connect, channelConfig, _ctx),
    web: (_ctx, channelConfig) => webRegister(connect, channelConfig, _ctx),
  };

  // Channel lifecycle is owned by a runtime, not a one-shot activation: once
  // the channel list is user-editable, dropping a channel has to *stop* its
  // adapter (a live Feishu long connection would otherwise outlive its config)
  // and a reconfigured channel has to restart before the old transport is
  // still delivering. See `settings/channel-runtime.ts`.
  const runtime = new ChannelRuntime<Context>({
    ctx,
    channels,
    teardown: (name) => connect.unregisterAdapter(name),
    getSecrets: credentialStore ? (name) => credentialStore.get(name) : undefined,
  });
  await runtime.apply(finalCfg);

  // Web-settings pane state. The pane's store is the profile entry itself (see
  // the namespace block below); this path backs only the *fallback* store, used
  // by a host that has no settings service. (The one-shot legacy import used to
  // record itself here too; it is anchored on the profile entry now, see
  // `profilePatchPath` — this path is user-relocatable and deletable, which made
  // it the wrong place to remember that a migration had run.) Resolved through
  // the shared helper and off the *merged* config, so the state file lands beside
  // `bindings.json` and can't disagree with the stores. This used to read the raw `cfg.stateDir`,
  // which made the path `undefined` for every profile that never set
  // `stateDir` — and an undefined path made the settings service degrade to
  // in-memory, so a pane save silently vanished.
  const settingsStatePath = finalCfg.settingsStatePath
    ?? join(resolveStateDir(finalCfg), "dsh-connect-settings.json");

  // One projection, two triggers. A change reaches the adapters either through
  // a write (the settings pane, or the legacy import) or through the loader
  // committing new values into the volatile references behind `rawConfig`, and
  // both must hand the runtime the *same* shape: `ChannelRuntime` restarts an
  // adapter whose config it reads as different, so a mismatch here would bounce
  // a live channel on every commit.
  // Returns the runtime's promise rather than dropping it, so a caller that is
  // *answering the user* — the settings pane — can wait for the apply before
  // reading back whether it worked. `ChannelRuntime.apply` already settles when
  // that apply's reconcile finished (and applies are chained, so this waits for
  // any queued apply too). It never rejects: a bad channel is logged and the
  // others still start. Dropping the promise here is what made a channel start
  // failure unreportable — the save had already succeeded and answered by then.
  const reconcile = (): Promise<void> => {
    return runtime.apply(sectionOf(materializeConfig(rawConfig)) as ChannelsConfig);
  };

  // Register the `connect` profile entry's pane fields with the host, so the
  // channel selection and the per-channel non-secret options become
  // user-editable and *effective*: the pane writes them onto the entry, the
  // loader commits them into the volatile references `rawConfig` carries, and
  // every change re-reconciles the running adapters through `reconcile`. The
  // panel's own RPC (`settings/settings-rpc.ts`) is a separate transport onto
  // the same service and is kept for the pane's compatibility path.
  //
  // Deferred through `inject` for the same reason as the RPC below: `settings`
  // is a `dsh-base` row loaded after a user plugin's `apply` runs, so a plain
  // optional read would see `undefined` and never register anything. If the
  // host never provides it the callback never runs and the plugin config
  // stands on its own — which is exactly what `installConnectSection` falls
  // back to.
  //
  // Set once the seam is live; read lazily by the settings service below, which
  // is built before the deferred callback runs.
  let liveSection: LiveConnectSection | undefined;
  const installNamespace = (scopeCtx: Context): void => {
    const settings = (scopeCtx as { get?: (name: string) => unknown }).get?.("settings") as
      | SettingsProviderLike
      | undefined;
    // Suppress the host's automatic Plugins-page form for this entry: this
    // plugin ships its own client pane, and two generated editors of the same
    // fields is how a save silently reverts. `owner` must be *our* fiber — the
    // method's default is the settings service's own fiber, which would attach
    // the policy to the service and leave this entry's page alone.
    if (typeof settings?.configure === "function") {
      try {
        const release = settings.configure(CONNECT_PRESENTATION, ctx.fiber);
        if (typeof release === "function") ctx.effect(() => release);
      } catch (error) {
        scopeCtx.logger?.warn?.(`connect: could not suppress the automatic settings page (${errorText(error)})`);
      }
    }
    const installed = installConnectSection<Context>({
      owner: scopeCtx,
      settings,
      config: rawConfig,
      ns: entryId(ctx),
      onChange: () => reconcile(),
    });
    liveSection = installed.handle;
    // One-shot: fold a pre-0.2 `$DSH_HOME/settings.yaml` `dsh-connect:` section
    // into the entry. The host's own legacy import renames that document and
    // then drops this section — it has no entry by that name — so on an
    // upgraded install this is the only remaining copy of the user's pane
    // choices. Nothing happens when there is no such document, and `current` is
    // the section in force, so the write cannot clear a field the legacy
    // document does not mention.
    const handle = installed.handle;
    if (handle !== undefined) {
      void importLegacySection({
        home: harnessHome(scopeCtx),
        write: (section) => handle.write(section),
        current: installed.section,
        statePath: settingsStatePath,
        entryPath: profilePatchPath(scopeCtx),
        logger: scopeCtx.logger,
      });
    }
  };
  if (typeof (ctx as { inject?: unknown }).inject === "function") {
    (ctx as Context).inject(["settings"], installNamespace);
  } else {
    // Bare context (unit tests): no inject-scope API, install directly.
    installNamespace(ctx);
  }

  // A pane save is not the only writer: editing a running profile's patch (or
  // reloading the plugin entry) commits volatile paths without re-running
  // `apply`. The host announces that here, so the adapters follow the config
  // they were started from.
  // Fire-and-forget here, unlike the save paths: nobody asked for this one and
  // there is no response to make accurate, so the listener must not hold up the
  // loader's dispatch (which would also make a slow apply look like a hang).
  ctx.on("loader/volatile-update", () => {
    void reconcile();
  });

  // Expose the web-settings RPC. The host `connection`/`webServer` services are
  // loaded as base plugins AFTER this user plugin's apply runs, so a plain
  // optional inject would see `ctx.connection === undefined` and mount nothing
  // (the settings pane then hangs on "加载中"). Instead defer the registration
  // into a nested injection scope that waits for both to be ready — the same
  // pattern dsh-api-gateway uses for its `/api` route. If the host never
  // provides them (non-web runtime), the callback never runs and the RPC is
  // simply absent.
  //
  // Both services are required in the injected set: `installSettingsRpc` mounts
  // the channel as a `prefix` route on `webServer` itself (see its doc for why
  // `connection.rpc.handle` cannot be used for a third-party channel), and it
  // reads `connection.requestRejection` for the Host/Origin + browser-auth
  // fence.
  //
  // Web settings pane state. When the namespace above is live, that registration
  // *is* the store: the pane reads and writes this plugin's entry in the active
  // profile patch (`cordis.patch.yml`) through `liveSection`, a save reconciles
  // the adapters immediately (via the same `onChange`) and survives a restart.
  // The JSON file below is then only a fallback for a host with no settings
  // service, which is why the service takes the handle as a getter, not a value.
  // Credentials are a second call, and a secret is not config: `onCredentialsSaved`
  // is the reconcile trigger for that plane, since no config write happens.
  //
  // Seeded from the live plugin config so the pane reflects the channels
  // actually enabled; only NON-SECRET *declared* fields (secrets live in the
  // credential store, never in either store this file touches), which is
  // exactly the projection `sectionOf` performs — the same one the write path
  // applies, so the fallback store cannot drift from the entry.
  // Connection health: one function feeds both `/doctor` in chat and the
  // settings-pane button. It observes the running config/runtime, not a fresh
  // speculative load, so a check cannot describe a state the user is not in.
  const probeDirectory = (path: string): DirectoryProbe => {
    try {
      if (!statSync(path).isDirectory()) return "unwritable";
      accessSync(path, fsConstants.W_OK);
      return "writable";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        // A missing stateDir is created on first write only if its nearest
        // existing ancestor is a writable directory. Do not report a green
        // result for e.g. /tmp/readonly-parent/new-state.
        let parent = dirname(path);
        for (;;) {
          try {
            if (!statSync(parent).isDirectory()) return "unwritable";
            accessSync(parent, fsConstants.W_OK);
            return "missing";
          } catch (parentError) {
            const parentCode = (parentError as NodeJS.ErrnoException).code;
            if (parentCode !== "ENOENT") return "unwritable";
            const up = dirname(parent);
            if (up === parent) return "unknown";
            parent = up;
          }
        }
      }
      if (code === "EACCES" || code === "EPERM" || code === "ENOTDIR" || code === "EROFS") return "unwritable";
      return "unknown";
    }
  };
  const runDoctor = async (workDirOverride?: string): Promise<DoctorReport> => {
    const current = sectionOf(materializeConfig(rawConfig)) as ChannelsConfig & Record<string, unknown>;
    const wanted = (Array.isArray(current.channels) ? current.channels : [...CHANNELS])
      .filter((name): name is ChannelName => CHANNELS.includes(name as ChannelName));
    const enabled = [...new Set(wanted)];
    const active = runtime.active();
    const failures: Record<string, string> = { ...runtime.failures() };
    // A registration that caught its own constructor/start error is marked
    // active by ChannelRuntime but has no adapter. That channel is dead, not a
    // healthy "running, unverified" endpoint.
    for (const id of enabled) {
      if (active.includes(id) && connect.getAdapter(id) === undefined && failures[id] === undefined) failures[id] = "not-initialized";
    }
    const channelStatus = composeChannelStatus({
      channels: CHANNELS,
      enabled,
      active,
      failures,
      probe: (id) => {
        try {
          return connect.getAdapter(id)?.connectionStatus?.();
        } catch (error) {
          ctx.logger?.warn?.(`connect: doctor probe for ${id} failed: ${String(error)}`);
          return undefined;
        }
      },
    });
    let teamOwnerCount = 0;
    const teamChannelsWithoutOwner: string[] = [];
    if (connect.config.teamMode) {
      const owners = new Set<string>();
      for (const channel of enabled) {
        const users = connect.config.channelAccess[channel]?.allowUsers ?? connect.config.allowUsers;
        const present = users.filter((user) => user !== "");
        if (present.length === 0) teamChannelsWithoutOwner.push(channel);
        for (const user of present) owners.add(user);
      }
      teamOwnerCount = owners.size;
    }
    let model: { provider?: string; model?: string } | undefined;
    let modelRegistered: boolean | undefined;
    try {
      const selection = (ctx.get("agentDefaultModel") as
        | { currentSelection?: () => { provider?: string; model?: string } }
        | undefined)?.currentSelection?.();
      if (selection !== undefined) model = { provider: selection.provider, model: selection.model };
      const llm = ctx.get("llm") as { listProviders?: () => readonly { id?: string }[] } | undefined;
      if (model?.provider !== undefined && typeof llm?.listProviders === "function") {
        const providers = llm.listProviders();
        if (Array.isArray(providers)) modelRegistered = providers.some((entry) => entry.id === model?.provider);
      }
    } catch {
      model = undefined;
    }
    let workDir = workDirOverride ?? connect.config.workDir;
    if (workDir === undefined || workDir.trim() === "") {
      try {
        const registry = ctx.get("workspaceRegistry") as WorkspaceRegistryLike | undefined;
        workDir = firstWorkspaceDirectory(registry) ?? process.cwd();
      } catch {
        workDir = process.cwd();
      }
    }
    const stateDir = resolveStateDir(connect.config);
    return buildDoctorReport({
      enabled,
      active,
      failures,
      channelStatus,
      teamMode: connect.config.teamMode,
      teamOwnerCount,
      teamChannelsWithoutOwner,
      ...(model === undefined ? {} : { model }),
      ...(modelRegistered === undefined ? {} : { modelRegistered }),
      workDir,
      workDirProbe: probeDirectory(workDir),
      stateDir,
      stateDirProbe: probeDirectory(stateDir),
    });
  };
  connect.doctor = runDoctor;
  const settingsSeed: Record<string, unknown> = { ...sectionOf(finalCfg) };
  // A box rather than a `let`: the service takes the registry as a getter (its
  // three `onboarding.*` endpoints forward to it) while the registry needs the
  // service to save — see the block below, which fills this in.
  const onboarding: { registry?: FeishuOnboardingRegistry } = {};
  const settingsService = createSettingsService({
    statePath: settingsStatePath,
    credentialStore,
    initialConfig: settingsSeed,
    live: () => liveSection,
    // A rotated secret is inert until the adapters are re-applied, and the
    // namespace's `onChange` only fires for a config write — the pane saves
    // credentials as a second, separate call. Without this the user pastes a
    // new appSecret, is told 「已保存」, and the bot stays broken until restart.
    onCredentialsSaved: () => reconcile(),
    // A channel whose adapter threw on start is logged and skipped, so the
    // write still commits and the pane would answer 「已保存」 over a channel
    // that is not running. Read after the reconcile above (`write`/the hook are
    // both awaited now), so this describes the config the user just saved.
    channelFailures: () => runtime.failures(),
    // The second badge: whether each channel is switched on, up, and actually
    // connected. Deliberately *not* the credentials badge's question — perfect
    // credentials over a socket that keeps dropping is 「已配置凭据」+
    // 「重连中」, and a single badge would have to call that working.
    //
    // `active()`/`failures()` are the runtime's own account of itself, so a
    // channel with no probe still gets a true answer; the probe only refines
    // 「运行中」 into a real transport state where the channel can report one
    // (Feishu's websocket). `enabled` arrives from the service, which is the
    // same array its snapshot reports, so the badge and the checkbox agree.
    channelStatus: (enabled) => composeChannelStatus({
      channels: CHANNELS,
      enabled,
      active: runtime.active(),
      failures: runtime.failures(),
      probe: (id) => connect.getAdapter(id)?.connectionStatus?.(),
    }),
    // Read per call, so the registry below can be built after this service
    // (it saves *through* it) without the service ever seeing a partial object.
    onboarding: () => onboarding.registry,
    // The DSH-wide default model, for the pane's read-only row. Deliberately a
    // read: `agentDefaultModel.saveSelection()` exists (the `/model` and
    // `/reasoning` chat commands drive it) but that selection is shared with
    // every other session and plugin, so a settings pane writing it would move
    // other people's runs as a side effect of editing this bridge. Resolved
    // through `ctx.get` because property access is fiber-scoped and rejected
    // from a callback; a missing service yields no row rather than an empty one.
    agentModel: () => {
      const service = ctx.get("agentDefaultModel") as
        | { currentSelection?: () => { provider?: string; model?: string } }
        | undefined;
      return service?.currentSelection?.();
    },
    // Keys a `dsh.shared.config.json` on this machine overrides, so the pane can
    // say why editing them would appear to do nothing. Read from the service
    // instance rather than re-reading the file: the merge that decides the
    // answer lives in its constructor, and a second read could disagree.
    sharedOverrideKeys: () => connect.sharedOverrideKeys(),
    doctor: runDoctor,
  });

  // One-click Feishu bot creation, driven by the pane's button. The whole flow
  // lives here rather than in the browser: the device-authorization link is
  // issued minutes before the result, the credentials are only ever handled by
  // the host, and the last two steps write config + credentials that the pane
  // has no access to. See `settings/feishu-onboarding.ts` for why a single RPC
  // call cannot span it — and for the rule that the HTTP request's abort signal
  // must never reach the flow (a refresh would burn the single-use link).
  onboarding.registry = createFeishuOnboarding({
    // The same flow the CLI path uses, and the same fake in tests.
    onboard: onboardFeishu,
    credentialStore,
    // Legacy plaintext mirror, matching `channels/feishu/index.ts` — older
    // builds read it, and it is not the source of truth.
    legacySave: (credentials) => saveFeishuCredentials(credentials),
    // Best effort, reported verbatim. The API may refuse an app created through
    // the bot-assistant flow, and a 200 does not mean the mode is live — so the
    // outcome carries the four-state verdict and the API's own words.
    applySubscription: (credentials) => setEventSubscription(credentials),
    requestEnable: async () => {
      // Read the section in force now, compose the complete write (see
      // `enableFeishuConfig` — a fragment here is a deletion), then take the
      // same `save` path a pane save takes, so the live plane's write/reconcile
      // and the fallback file behave identically to a user's own save.
      const current = sectionOf(materializeConfig(rawConfig)) as Record<string, unknown>;
      await settingsService.save(enableFeishuConfig(current, CHANNELS));
    },
    // Re-apply the running adapters so the credentials just stored take effect
    // now rather than at the next restart. A failure is `applied: "no"`.
    reconcile,
    language: cfg.language ?? "zh",
    logger: ctx.logger,
  });
  if (typeof (ctx as { inject?: unknown }).inject === "function") {
    (ctx as Context).inject(["connection", "webServer"], (scopeCtx) => {
      installSettingsRpc(scopeCtx, { service: settingsService });
    });
  } else {
    // Fallback for a bare context without the inject-scope API: try directly.
    installSettingsRpc(ctx, { service: settingsService });
  }
}

// The DSH loader (cordis-plugin-loader) resolves a plugin entry to the module's
// DEFAULT export via `unwrapExports()` (`exports.default ?? exports`), then
// hands it to `ctx.registry.plugin()`. An object `{ apply, name, inject, Config }`
// makes the loader route through `apply` — the function that activates the
// channel adapters and installs the web-settings RPC — and read `Config` off
// *that same object*.
//
// Both halves of this line have now each caused a silent, field-reported bug,
// and neither showed up in a unit test that calls `apply` on a bare context:
//
// 1. `apply` must be reachable. The default export used to be the
//    `ConnectService` class. That "worked" on the surface (the class was
//    constructed, no error) but `apply` was never called, so `activateChannels`
//    and `installSettingsRpc` were silently skipped: no channel was bound and
//    no `/dsh-connect` RPC route was mounted (the web settings pane hung on
//    "加载中").
//
// 2. `Config` must be a property of *this object*, not merely a named export of
//    the module. cordis copies it onto the runtime as `runtime.Config =
//    plugin.Config`, and that one field is what the host reads to decide a
//    plugin is configurable at all (`settings/plugin.ts` resolves an entry's
//    schema as `entry.fiber?.runtime?.Config`). Because the named `Config`
//    export above was dropped by `unwrapExports` (a `default` exists, so the
//    namespace is not the plugin), `runtime.Config` was `undefined` and every
//    write was refused with `No configurable plugin entry "connect"`: a pane
//    save threw before it could store the credentials the user had just typed,
//    so the channel stayed "未设置" and no 接入状态 ever rendered.
//
// It is also what makes the `.volatile()` declarations do anything. The loader
// hot-commits a pane edit only when `equalExceptVolatile(legacy, next,
// runtime.Config)` recognises the change as volatile-only, and `_commitVolatile`
// walks the refs `resolveConfig` produced — with no schema it returns the raw
// config unchanged, finds no references, and every save degrades to a full
// remount. Declaring `.volatile()` without exporting `Config` from the plugin
// object is therefore a no-op.
export default { apply, name, inject, Config };
