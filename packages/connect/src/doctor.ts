/**
 * Connection health report shared by the `/doctor` chat command and the
 * settings-pane "run check" button.
 *
 * The builder is pure so the diagnosis logic is unit-testable. It reports facts
 * rather than guesses: a channel with no transport probe is `running`, never
 * "connected"; an unreadable workspace is a failure, not a silent pass.
 * @module dsh-connect/doctor
 */
import type { ChannelConnectionStatus } from "./settings/channel-status.js";

export type DoctorStatus = "pass" | "warn" | "fail" | "unknown";
export type DoctorCheckId = "channels" | "channel" | "team" | "model" | "workspace" | "stateDir";
export type DirectoryProbe = "writable" | "missing" | "unwritable" | "unknown";

/** One check. `subject` is the channel id / path / model — shown next to the label. */
export interface DoctorCheck {
  id: DoctorCheckId;
  status: DoctorStatus;
  subject?: string;
  /** Technical detail (state, raw failure, model id or path). Never a secret. */
  detail?: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  checkedAt: number;
}

export interface DoctorInput {
  enabled: readonly string[];
  active: readonly string[];
  failures: Record<string, string>;
  channelStatus?: Record<string, ChannelConnectionStatus>;
  teamMode: boolean;
  /** Number of static owner identifiers configured via allowUsers. */
  teamOwnerCount: number;
  /** Enabled channels whose effective allowUsers list is empty. */
  teamChannelsWithoutOwner?: readonly string[];
  model?: { provider?: string; model?: string };
  /** False when the host's LLM registry exists but has no such provider. */
  modelRegistered?: boolean;
  workDir: string;
  workDirProbe: DirectoryProbe;
  stateDir: string;
  stateDirProbe: DirectoryProbe;
  now?: number;
}

function dirCheck(
  id: "workspace" | "stateDir",
  path: string,
  probe: DirectoryProbe,
): DoctorCheck {
  if (probe === "writable") return { id, status: "pass", detail: path };
  if (probe === "missing") {
    // stateDir is created on first write, so missing is not a failure — a
    // workDir that does not exist, however, is where every Agent would fail.
    return { id, status: id === "stateDir" ? "warn" : "fail", detail: path };
  }
  if (probe === "unwritable") return { id, status: "fail", detail: path };
  return { id, status: "unknown", detail: path };
}

export function buildDoctorReport(input: DoctorInput): DoctorReport {
  const checks: DoctorCheck[] = [];
  const enabled = [...new Set(input.enabled)];
  checks.push(
    enabled.length === 0
      ? { id: "channels", status: "fail", detail: "none" }
      : { id: "channels", status: "pass", detail: enabled.join(", ") },
  );
  if (input.teamMode) {
    const uncovered = input.teamChannelsWithoutOwner ?? [];
    checks.push(
      input.teamOwnerCount > 0 && uncovered.length === 0
        ? { id: "team", status: "pass" }
        : { id: "team", status: "fail", detail: uncovered.length > 0 ? uncovered.join(", ") : "no-owner" },
    );
  }
  for (const channel of enabled) {
    const failure = input.failures[channel];
    const status = input.channelStatus?.[channel];
    if (failure !== undefined) {
      checks.push({ id: "channel", subject: channel, status: "fail", detail: failure });
      continue;
    }
    if (status === undefined) {
      checks.push({
        id: "channel",
        subject: channel,
        status: input.active.includes(channel) ? "warn" : "unknown",
        ...(input.active.includes(channel) ? { detail: "running-unverified" } : {}),
      });
      continue;
    }
    if (status.state === "connected") {
      checks.push({ id: "channel", subject: channel, status: "pass" });
    } else if (status.state === "running") {
      // Runtime "running" means start() returned; only a transport probe can
      // say the connection is actually up. Do not colour that green.
      checks.push({ id: "channel", subject: channel, status: "warn", detail: "running-unverified" });
    } else if (status.state === "failed" || status.state === "stopped") {
      checks.push({ id: "channel", subject: channel, status: "fail", detail: status.state });
    } else if (status.state === "connecting" || status.state === "reconnecting" || status.state === "idle") {
      checks.push({
        id: "channel",
        subject: channel,
        status: "warn",
        detail: status.attempts === undefined ? status.state : `${status.state} (${status.attempts})`,
      });
    } else {
      checks.push({ id: "channel", subject: channel, status: "unknown", detail: status.state });
    }
  }
  const provider = input.model?.provider ?? "";
  const model = input.model?.model ?? "";
  checks.push(
    provider === "" || model === ""
      ? { id: "model", status: "fail", detail: "none" }
      : input.modelRegistered === false
        ? { id: "model", status: "fail", detail: `unregistered provider: ${provider}/${model}` }
        : { id: "model", status: "pass", detail: `${provider}/${model}` },
  );
  checks.push(dirCheck("workspace", input.workDir, input.workDirProbe));
  checks.push(dirCheck("stateDir", input.stateDir, input.stateDirProbe));
  return { checks, checkedAt: input.now ?? Date.now() };
}

/** True when no check is a hard failure (warnings and unknowns do not block). */
export function doctorReady(report: DoctorReport): boolean {
  return report.checks.every((check) => check.status !== "fail");
}
