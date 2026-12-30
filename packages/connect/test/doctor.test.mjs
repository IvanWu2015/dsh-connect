import { test } from "node:test";
import assert from "node:assert/strict";

import { buildDoctorReport, doctorReady } from "../lib/doctor.js";

function healthy(overrides = {}) {
  return {
    enabled: ["feishu"],
    active: ["feishu"],
    failures: {},
    channelStatus: { feishu: { state: "connected" } },
    teamMode: false,
    teamOwnerCount: 0,
    model: { provider: "deepseek", model: "chat" },
    workDir: "/tmp/workspace",
    workDirProbe: "writable",
    stateDir: "/tmp/state",
    stateDirProbe: "writable",
    now: 123,
    ...overrides,
  };
}

test("a healthy single-channel setup has no blocking failures", () => {
  const report = buildDoctorReport(healthy());
  assert.equal(report.checkedAt, 123);
  assert.equal(doctorReady(report), true);
  assert.equal(report.checks.find((check) => check.id === "channel")?.status, "pass");
  assert.equal(report.checks.find((check) => check.id === "model")?.detail, "deepseek/chat");
  assert.equal(report.checks.some((check) => check.id === "team"), false);
});

test("a failed channel keeps its raw failure reason as the actionable detail", () => {
  const report = buildDoctorReport(healthy({
    active: [],
    failures: { feishu: "Error: appId and appSecret are required" },
    channelStatus: { feishu: { state: "failed" } },
  }));
  const channel = report.checks.find((check) => check.id === "channel");
  assert.equal(channel?.status, "fail");
  assert.equal(channel?.detail, "Error: appId and appSecret are required");
  assert.equal(doctorReady(report), false);
});

test("no enabled channel, no model, missing workspace and unwritable state are failures", () => {
  const report = buildDoctorReport(healthy({
    enabled: [],
    active: [],
    channelStatus: {},
    model: undefined,
    workDirProbe: "missing",
    stateDirProbe: "unwritable",
  }));
  const status = (id) => report.checks.find((check) => check.id === id)?.status;
  assert.equal(status("channels"), "fail");
  assert.equal(status("model"), "fail");
  assert.equal(status("workspace"), "fail");
  assert.equal(status("stateDir"), "fail");
  assert.equal(doctorReady(report), false);
});

test("a default model naming an unregistered provider is a failed check", () => {
  const report = buildDoctorReport(healthy({ modelRegistered: false }));
  const model = report.checks.find((check) => check.id === "model");
  assert.equal(model?.status, "fail");
  assert.match(model?.detail ?? "", /unregistered provider/);
  assert.equal(doctorReady(report), false);
});

test("a missing state directory is only a warning because it is created on first write", () => {
  const report = buildDoctorReport(healthy({ stateDirProbe: "missing" }));
  assert.equal(report.checks.find((check) => check.id === "stateDir")?.status, "warn");
  assert.equal(doctorReady(report), true);
});

test("channel transport states map honestly: connected/running pass, connecting warns, stopped fails", () => {
  const report = buildDoctorReport(healthy({
    enabled: ["feishu", "telegram", "dingtalk"],
    active: ["feishu", "telegram", "dingtalk"],
    channelStatus: {
      feishu: { state: "connected" },
      telegram: { state: "reconnecting", attempts: 2 },
      dingtalk: { state: "stopped" },
    },
  }));
  const channels = Object.fromEntries(report.checks.filter((check) => check.id === "channel").map((check) => [check.subject, check]));
  assert.equal(channels.feishu.status, "pass");
  assert.equal(channels.telegram.status, "warn");
  assert.equal(channels.telegram.detail, "reconnecting (2)");
  assert.equal(channels.dingtalk.status, "fail");
  assert.equal(doctorReady(report), false);
});

test("team mode fails when any enabled channel has no configured owner", () => {
  const report = buildDoctorReport(healthy({
    enabled: ["feishu", "telegram"],
    active: ["feishu", "telegram"],
    teamMode: true,
    teamOwnerCount: 1,
    teamChannelsWithoutOwner: ["telegram"],
    channelStatus: { feishu: { state: "running" }, telegram: { state: "running" } },
  }));
  const team = report.checks.find((check) => check.id === "team");
  assert.equal(team?.status, "fail");
  assert.equal(team?.detail, "telegram");
  const ok = buildDoctorReport(healthy({ teamMode: true, teamOwnerCount: 1 }));
  assert.equal(ok.checks.find((check) => check.id === "team")?.status, "pass");
});

test("a channel without a transport probe that is active is a warning, never a green connected pass", () => {
  const report = buildDoctorReport(healthy({ channelStatus: {} }));
  const channel = report.checks.find((check) => check.id === "channel");
  assert.equal(channel?.status, "warn");
  assert.equal(channel?.detail, "running-unverified");
  // A warning does not block, but it must not be shown as verified either.
  assert.equal(doctorReady(report), true);
  const running = buildDoctorReport(healthy({ channelStatus: { feishu: { state: "running" } } }));
  assert.equal(running.checks.find((check) => check.id === "channel")?.status, "warn");
  assert.equal(running.checks.find((check) => check.id === "channel")?.detail, "running-unverified");
});
