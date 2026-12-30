/**
 * Minimal user-facing string tables for `dsh-connect`. Every message a user
 * can see (menus, command replies, status lines, hints) lives here in both
 * `zh` and `en`; the configured `language` picks the active table. Keep this
 * file free of imports from the runner so it can be shared by any module.
 * @module dsh-connect/i18n
 */
import type { DoctorCheck } from "./doctor.js";

export type Language = "zh" | "en";

/** All user-visible strings, as template functions where they interpolate. */
export interface Messages {
  // Turn-reason labels (used on "task ended" cards).
  reasonCompleted: string;
  reasonAborted: string;
  reasonBlocked: string;
  reasonError: string;
  reasonMaxTokens: string;
  reasonInterrupted: string;
  reasonUnknown: string;

  // Menu titles.
  menuRoot: string;
  menuWorkspace: string;
  menuChat: string;
  menuSettings: string;
  menuModel: string;
  menuReasoning: string;
  menuNotify: string;

  // Root-menu section titles (4, in display order).
  rootSectionWorkspace: string;
  rootSectionChat: string;
  rootSectionTask: string;
  rootSectionSystem: string;
  rootMenuFooter: string;

  thinkingHint: string;
  toolCalling(name: string, summary: string | undefined): string;
  processingHeartbeat(minutes: number): string;
  processingFailed(detail: string): string;

  // Processing-start acknowledgment + proactive progress notices.
  processingStarted(preview: string): string;
  /**
   * Said when this message spent time queued behind an earlier turn.
   *
   * Without it a queued message looks identical to one answered immediately, which reads as if
   * the message had been dropped while the previous task ran.
   */
  /**
   * The message had been queued and is only NOW getting its turn.
   *
   * Deliberately does not open with 「已收到」: that phrasing is for a message that starts
   * immediately, and using it here made a queued message look as though it had been handled at
   * send time.
   */
  processingResumed(preview: string, waitedSeconds: number, stillQueued: number): string;
  progressReminder(minutes: number, status: string): string;
  progressThinking: string;
  /** Tool-free milestone for the progress reminder: how much work happened, not which tools. */
  toolProgress(count: number): string;
  progressMenuTitle: string;
  progressOff: string;
  progressMinutes(n: number): string;
  progressSet(label: string): string;
  progressSetting(label: string): string;
  menuSettingsProgress: string;
  helpProgress: string;
  /** `/autocompact` help line. */
  helpAutocompact: string;
  /** Auto-compaction turned on for this chat. */
  autocompactOn(pct: string): string;
  /** Auto-compaction turned off for this chat. */
  autocompactOff: string;
  /** Threshold changed. */
  autocompactThresholdSet(pct: string): string;
  /** The argument was not a usable percentage. */
  autocompactUsage: string;
  /** Current state, reported by a bare `/autocompact`. */
  autocompactStatus(on: boolean, pct: string): string;

  // Compact feedback: immediate start notice, then the outcome.
  compactStarted: string;
  compactDone: string;

  // Interactive user choices (ask_user_question) and permission requests.
  questionCardTitle: string;
  questionCardHint: string;
  questionMultiHint: string;
  questionStep(index: number, total: number): string;
  questionTextHint(question: string): string;
  questionWaiting(question: string): string;
  approvalCardTitle: string;
  approvalAsk(toolName: string, reason: string | undefined): string;
  approveLabel: string;
  rejectLabel: string;
  answerReceived: string;
  /** Header of the closed question card, once every question has been answered. */
  answersSubmitted(summary: string): string;
  /** Placeholder in the recap for a question that was answered with nothing. */
  answerNotProvided: string;
  /** Shown when a tap cannot be matched to any option of the question on screen. */
  answerNotRecognised: string;
  questionToolCall(text: string): string;
  /** Card summary shown after an approval decision was accepted. */
  approvalDone(outcome: "allowed-once" | "rejected", toolName: string): string;
  /** Card summary shown when the approval is no longer actionable (stale / already handled). */
  approvalStale: string;
  /** Shown when answering an interactive question failed (e.g. it was already answered elsewhere). */
  questionStale: string;
  /** Shown on a question card whose request was withdrawn before it was answered. */
  questionWithdrawn: string;

  // First-time welcome card (sent once per chat).
  welcomeTitle: string;
  welcomeBody(workdir: string): string;

  // Error classification + actionable advice.
  errorAdvicePermission: string;
  errorAdviceNetwork: string;
  errorAdviceModel: string;
  errorAdviceGeneric: string;
  processingFailedAdvice(detail: string, advice: string): string;

  // Destructive-action confirmation.
  confirmTitle: string;
  confirmYes: string;
  confirmNo: string;
  confirmClearText: string;
  confirmNewText: string;
  actionCancelled: string;

  // Progress enhancement.
  toolStepLabel(n: number, name: string): string;
  queuedHint(n: number): string;
  /** The stored session could not be resumed, so this turn starts a new one. */
  resumeFallback(reason: string): string;

  // Append-to-running-task (`/ps`) + proactive context-high nudge.
  psUsage: string;
  psReceived(text: string): string;
  psNoActiveSession: string;
  psAppendLabel(text: string): string;
  /**
   * Sent the moment an incoming message is QUEUED behind a running turn.
   *
   * It must say "queued", not "the previous request is still running": the user's own request
   * is the subject here, and the one thing they need to know is whether it was accepted and
   * when it will run. Reported: 「我在乎的是需要明确告诉用户进入队列，而不是说开始处理」.
   */
  busyHint(text: string): string;
  contextHighPrompt(pct: number): string;
  contextHighTitle: string;
  compactQueued: string;

  // Notification levels (streaming reply detail).
  notifyFull: string;
  notifyImportant: string;
  notifyResult: string;
  notifyFullDesc: string;
  notifyImportantDesc: string;
  notifyResultDesc: string;
  notifySet(level: string, description: string): string;

  // Task-end stats card.
  taskStatsHeader(duration: string): string;
  taskStatsModel(providerModel: string): string;
  taskStatsTokensIn(tokens: string, cached: string | undefined): string;
  taskStatsTokensOut(tokens: string): string;
  taskStatsSteps(count: number): string;
  taskStatsContext(usedPct: string, window: string): string;
  /** Context size in tokens when the window is unknown, so the row is never silently absent. */
  taskStatsContextUnknown(tokens: string): string;
  taskStatsCompactOk: string;
  taskStatsCompactSuggest: string;
  /** Auto-compaction is on and armed; `pct` is the configured threshold. */
  taskStatsAutocompactArmed(pct: string): string;
  /** Auto-compaction is on and this turn reached the threshold. */
  taskStatsAutocompactDue(pct: string): string;
  /** The turn failed on a transient error and is being retried automatically. */
  autoResuming(attempt: number, max: number): string;
  /** Automatic resume gave up after `max` attempts. */
  autoResumeGaveUp(max: number): string;
  taskDuration(ms: number): string;
  imageDownloadFailed(imageError: string): string;
  fileDownloadFailed(fileError: string): string;
  imagesStaged(locations: string, description: string): string;
  visionPrompt: string;
  filesStaged(count: number, locations: string): string;
  taskEnded(reasonLabel: string): string;
  errorCode(code: string): string;
  reasonMessage(message: string): string;
  produced(text: string): string;

  newChatDone: string;
  chatCleared: string;
  stopRequested: string;
  sessionSwitched(title: string): string;
  sessionAccessDenied: string;
  modelSet(name: string): string;
  reasoningSet(name: string): string;
  languageAlready(name: string): string;
  dirUsage: string;
  dirNotExists(path: string): string;
  dirNotExistsHint(path: string): string;
  dirUnreadable(path: string): string;
  dirSwitched(path: string): string;
  workspaceUsage: string;
  menuClosed: string;
  menuExit: string;
  menuBack: string;

  menuWorkspaceAction: string;
  menuChatAction: string;
  menuStatusAction: string;
  menuTaskAction: string;
  menuHistoryAction: string;
  menuGoalsAction: string;
  menuScheduleAction: string;
  menuCompactAction: string;
  menuPluginsAction: string;
  menuSettingsAction: string;
  menuNewChat: string;
  menuSettingsModel: string;
  menuSettingsReasoning: string;
  menuSettingsNotify: string;
  menuSettingsOverview: string;
  menuSettingsLanguage: string;
  languageZh: string;
  languageEn: string;
  languageSet(lang: string): string;

  statusNoSession(workdir: string): string;
  /**
   * A session is bound to this chat, but this process is not the one holding it.
   *
   * Reported instead of 「无活动会话」 when the bound session was last driven elsewhere (the
   * desktop GUI) or this host restarted: claiming there is no session would be false.
   */
  statusBoundElsewhere(sessionId: string, workdir: string): string;
  statusRunning: string;
  statusIdle: string;
  statusExecuting: string;
  /** Reported when the session holds a turn this process never drove (restart mid-task). */
  statusOrphaned: string;
  statusWaiting: string;
  statusField(status: string): string;
  modelField(model: string): string;
  workdirField(workdir: string): string;
  queuedField(n: number): string;
  queueEmpty: string;
  queueDetail(n: number): string;
  lastTurnReason(reason: string): string;
  lastTurnTime(time: string): string;
  noTurnHistory: string;
  sessionField(id: string): string;
  contextField(total: number, surface: number): string;

  noTodos: string;
  currentTodos(n: number, list: string): string;
  /** The line under a subtask list saying when it was last accurate. */
  subtasksUpdatedAt(at: string): string;
  settingsHeader: string;
  modelSetting(model: string): string;
  reasoningSetting(effort: string): string;
  agentPresetSetting(preset: string): string;
  workdirSetting(workdir: string): string;
  workspacesSetting: string;
  notConfigured: string;
  chatCountField(n: number): string;
  allowUsersField(n: number, all: boolean): string;
  allowChatsField(n: number, all: boolean): string;
  stateDirField(dir: string): string;

  noModelsFound: string;
  defaultLabel: string;
  modelName(name: string, provider: string): string;
  effortLow: string;
  effortMedium: string;
  effortHigh: string;
  effortDefault: string;

  noPlugins: string;
  pluginDisabled: string;
  pluginEnabled: string;
  pluginsTruncated(all: number, shown: number): string;
  pluginsCount(n: number): string;
  workspaceServiceUnavailable: string;
  workspaceCreated(title: string, path: string): string;
  createFailed(error: string): string;
  noActiveSessionCompact: string;
  sessionRunning: string;
  compactionUnavailable: string;
  nothingToCompact: string;
  compactFailed(message: string): string;

  noActiveSession: string;
  noMessagesYet: string;
  recentMessages(n: number, list: string): string;
  noActiveGoals: string;
  goalPhaseActive: string;
  goalPhasePaused: string;
  goalPhaseBlocked: string;
  goalPhaseComplete: string;
  goalObjective(objective: string): string;
  goalStatus(status: string): string;
  goalRounds(started: number, max: number): string;
  goalAutoRun(armed: boolean): string;
  goalBlockedReason(message: string): string;

  noReminders: string;
  reminderDue: string;
  reminderClock: string;
  reminderEvery(minutes: number): string;
  reminderOnce: string;
  reminderLine(state: string, id: string, prompt: string, kind: string, when: string): string;
  remindersCount(n: number, list: string): string;
  reminderFired(text: string): string;
  reminderSet(atDisplay: string, text: string): string;
  /** Appended to a reminder confirmation whose store write failed. */
  reminderNotPersisted: string;
  reminderNoText: string;
  reminderParseFailed(arg: string): string;
  reminderPersistedHeader: string;
  broadcastUsage: string;
  broadcastNotAdmin: string;
  broadcastDisabled: string;
  broadcastSent(n: number): string;
  broadcastUnsupported: string;
  sendUsage: string;
  sendNotFound(path: string): string;
  sendOutside(path: string): string;
  sendIsDir(path: string): string;
  sendTooLarge(path: string): string;
  sendUnsupported: string;
  sendSent(path: string): string;
  sendFailed(detail: string): string;
  noWorkspaces: string;
  workspaceSessions(n: number): string;
  workspacesCount(n: number, list: string): string;
  noSessionsInWorkdir(workdir: string): string;
  historySessions(n: number, list: string): string;

  currentDir: string;

  // Mirror / session sharing.
  mirrorCreated(sessionId: string): string;
  mirrorNotConfigured: string;
  sessionLockedBy(channel: string): string;
  lockTimeoutReleased(minutes: number): string;
  unlockSuccess: string;
  unlockNoLock: string;
  lockRenewed(minutes: number): string;
  messageQueued(position: number): string;
  queueProcessed(count: number): string;
  exportMarkdown(path: string): string;
  exportNoSession: string;
  exportFailed(error: string): string;
  mirrorStatus(sessionId: string, lockedBy?: string, timeoutMin?: number, queuedCount?: number): string;
  webMirrorIndicator: string;

  // `/help` command lines.
  helpHeader: string;
  helpMenu: string;
  helpSettings: string;
  helpStatus: string;
  helpTask: string;
  helpChat: string;
  helpDir: string;
  helpWorkspace: string;
  helpPlugins: string;
  helpCompact: string;
  helpHistory: string;
  helpGoals: string;
  helpSchedule: string;
  helpModel: string;
  helpNotify: string;
  helpWorkspaces: string;
  helpNew: string;
  helpClear: string;
  helpStop: string;
  helpOther: string;
  // These eight were previously hardcoded English inside `helpText`, so a Chinese
  // user saw a half-translated command list — the one place a user goes to discover
  // what is available, and the worst place to look unfinished.
  helpMirror: string;
  helpUnlock: string;
  helpRenew: string;
  helpExport: string;
  helpPs: string;
  helpRemind: string;
  helpSend: string;
  helpBroadcast: string;

  // Team mode (`/invite`, `/join`, `/members`, `/usage`, `/quota`).
  teamRoleOwner: string;
  teamRoleAdmin: string;
  teamRoleMember: string;
  teamDisabled: string;
  teamUnavailable: string;
  teamAdminOnly: string;
  teamOwnerOnly: string;
  teamNotPersisted: string;
  teamInviteFailed: string;
  teamInviteUsage: string;
  teamInviteCreated(code: string, minutes: number, role: string): string;
  teamJoinUsage: string;
  teamJoinInvalid: string;
  teamJoinSuccess(role: string): string;
  teamMembersEmpty: string;
  teamMembersHeader(count: number): string;
  teamMemberLine(role: string, user: string, tokens: string, turns: number, limit?: string): string;
  teamMemberLineRoster(role: string, user: string): string;
  teamKickUsage: string;
  teamConfigOwned(user: string): string;
  teamNotMember(user: string): string;
  teamKicked(user: string): string;
  teamRoleUsage: string;
  teamRoleChanged(user: string, role: string): string;
  teamUsageUsage: string;
  teamUsageEmpty(days: number): string;
  teamUsageHeader(days: number, count: number): string;
  teamUsageLine(user: string, tokens: string, turns: number, limit?: string): string;
  teamQuotaUsage: string;
  teamQuotaLine(user: string, tokens: string, turns: number, limit?: string): string;
  teamQuotaSet(user: string, limit: string): string;
  teamQuotaCleared(user: string): string;
  teamOwnerNoQuota(user: string): string;
  teamQuotaExceeded(used: string, limit: string): string;
  presentedFileSent(path: string, description?: string): string;
  presentedFileFailed(path: string, detail: string): string;
  presentedFilesUnsupported(list: string): string;
  actionCardVerbEnable: string;
  actionCardVerbApprove: string;
  actionCardVerbCreate: string;
  actionCardVerbRetry: string;
  actionCardVerbUndo: string;
  actionCardVerbRestore: string;
  actionCardVerbCancel: string;
  actionCardDismiss: string;
  actionCardFooter: string;
  actionCardWebOnly(title: string, brief: string): string;
  actionCardAdminOnly(title: string): string;
  actionCardAccepted(title: string): string;
  actionCardSettled(title: string, phase: string): string;
  actionCardRestartRequired: string;
  actionCardRefused(title: string, reason: string): string;
  actionCardUnconfirmed(title: string, reason: string): string;
  actionCardFailed(title: string, detail: string): string;
  actionCardPhase(phase: string): string;
  helpInvite: string;
  helpInviteAdmin: string;
  helpJoin: string;
  helpMembers: string;
  helpKick: string;
  helpRole: string;
  helpUsage: string;
  helpQuota: string;

  // `/doctor` + the settings-pane connection health check.
  doctorHeader: string;
  doctorUnavailable: string;
  doctorSummaryOk: string;
  doctorSummaryProblems(count: number): string;
  doctorChannelUnverified: string;
  doctorLine(check: DoctorCheck): string;
  helpDoctor: string;
}

const zh: Messages = {
  reasonCompleted: "✅ 完成",
  reasonAborted: "⏹️ 已中止",
  reasonBlocked: "🚫 阻塞",
  reasonError: "❌ 出错",
  reasonMaxTokens: "⚠️ 达到输出上限",
  reasonInterrupted: "⚠️ 被中断",
  reasonUnknown: "❓ 未知",

  menuRoot: "主菜单",
  menuWorkspace: "切换工作区",
  menuChat: "切换对话",
  menuSettings: "设置",
  menuModel: "切换模型",
  menuReasoning: "推理强度",
  menuNotify: "通知设置",

  rootSectionWorkspace: "📁 工作区",
  rootSectionChat: "💬 会话",
  rootSectionTask: "📋 任务",
  rootSectionSystem: "🛠️ 系统",
  rootMenuFooter: "轻触按钮选择 · 操作后自动返回主菜单 · 60 秒无操作自动关闭",

  thinkingHint: "🤔 深度思考中…\n\n",
  toolCalling: (name, summary) => `🔧 调用工具 \`${name}\`${summary === undefined || summary === "" ? "" : ` — ${summary}`}`,
  processingHeartbeat: (minutes) => `⏳ 仍在处理中（已运行约 ${minutes} 分钟）…`,
  processingFailed: (detail) => `⚠️ 处理失败：${detail}`,
  processingStarted: (preview) =>
    preview === "" ? "✅ 已收到，开始处理…" : `✅ 已收到，开始处理：\n「${preview}」`,
  processingResumed: (preview, waitedSeconds, stillQueued) => {
    const waited = waitedSeconds < 60 ? `${waitedSeconds} 秒` : `${Math.round(waitedSeconds / 60)} 分钟`;
    const behind = stillQueued > 0 ? `\n（还有 ${stillQueued} 条消息在排队）` : "";
    return `▶️ 出队开始处理（等了 ${waited}）：\n「${preview}」${behind}`;
  },
  progressReminder: (minutes, status) =>
    `⏳ 任务仍在处理中（已进行 ${minutes} 分钟）\n最近进展：${status}\n可发送 /status 查看详情，或 /stop 停止当前任务`,
  progressThinking: "🤔 思考中",
  toolProgress: (count) => `🔧 已完成 ${count} 步操作`,
  progressMenuTitle: "进度提醒间隔",
  progressOff: "关闭",
  progressMinutes: (n) => `${n} 分钟`,
  progressSet: (label) => `进度提醒间隔已设置为：${label}`,
  progressSetting: (label) => `进度提醒：${label}`,
  menuSettingsProgress: "⏱️ 进度提醒",
  helpProgress: "设置长时间无进展时的主动进度提醒间隔（默认 5 分钟）",
  helpAutocompact: "开关上下文自动压缩并设置阈值（默认 80%）：/autocompact on | off | 80",
  autocompactOn: (pct) => `🤖 已开启上下文自动压缩：达到 ${pct}% 时自动压缩。`,
  autocompactOff: "已关闭上下文自动压缩。达到阈值时仍会在任务结束卡片中提示。",
  autocompactThresholdSet: (pct) => `自动压缩阈值已设置为 ${pct}%。`,
  autocompactUsage: "用法：/autocompact on | off | <1-99 的百分比>",
  autocompactStatus: (on, pct) =>
    on ? `上下文自动压缩：已开启（阈值 ${pct}%）` : `上下文自动压缩：已关闭（阈值 ${pct}%）`,
  compactStarted: "🔄 正在压缩上下文…（可能需要一点时间）",
  compactDone: "✅ 上下文压缩完成，可继续对话。",
  questionCardTitle: "🤔 需要你的选择",
  questionCardHint: "点击按钮回答，或直接回复文字（编号或选项内容）",
  questionMultiHint: "（可多选：回复多个编号或选项内容，用逗号分隔，如 1,3）",
  questionTextHint: (question) => `✍️ 请直接回复文字回答：${question}`,
  questionWaiting: (question) => `⏳ 仍在等待你的回答：${question}`,
  questionStep: (index, total) => `（问题 ${index}/${total}）`,
  approvalCardTitle: "🔐 需要你的授权",
  approvalAsk: (toolName, reason) =>
    `工具 \`${toolName}\` 请求执行需要你授权的操作${reason === undefined || reason === "" ? "" : `：\n${reason}`}\n是否允许？`,
  approveLabel: "✅ 允许一次",
  rejectLabel: "❌ 拒绝",
  answerReceived: "✅ 已收到你的回答，继续处理…",
  answersSubmitted: (summary) => `✅ 已提交你的选择\n\n${summary}`,
  answerNotProvided: "（未填写）",
  answerNotRecognised: "⚠️ 这次点击没有匹配到任何选项（卡片可能已过期）。请直接回复选项编号或内容，或重新发起提问。",
  questionToolCall: (text) => `🤔 需要你的选择 — ${text}`,
  approvalDone: (outcome, toolName) =>
    outcome === "allowed-once" ? `✅ 已同意授权：\`${toolName}\`` : `已拒绝授权：\`${toolName}\``,
  approvalStale: "⚠️ 此授权请求已失效（可能已被处理或已过期），本次操作未生效。",
  questionStale: "⚠️ 此问题已失效（可能已被处理或已过期），本次回答未生效。",
  questionWithdrawn: "⚠️ 这个提问已取消（对应的任务已停止或已结束），无需再回答。你现在发的消息会作为新的消息处理。",
  welcomeTitle: "👋 欢迎使用 dsh-connect",
  welcomeBody: (workdir) =>
    [
      `我是接入 DeepSeek Harness 的飞书助手。当前工作区：\`${workdir}\``,
      "直接发消息即可开始任务，也可以使用这些命令：",
      "- `/menu` 打开主菜单（工作区 / 会话 / 设置 / 压缩等）",
      "- `/help` 查看全部命令",
      "- `/status` 查看会话状态与上下文占用",
      "- `/compact` 上下文占用高时压缩",
      "任务进行中会推送进度；需要你选择或授权时会出现带按钮的卡片，点选或直接回复即可。",
    ].join("\n"),
  errorAdvicePermission:
    "可能是权限不足。请检查：飞书应用的权限（开发者后台 → 权限管理，修改后需重新发布版本）、DSH 沙箱与工作区的访问权限。",
  errorAdviceNetwork: "可能是网络问题。请检查本机网络连接与代理设置，稍后重试。",
  errorAdviceModel: "可能是模型或配额问题。请检查模型配置 / API 额度，或用 /model 切换模型后重试。",
  errorAdviceGeneric: "可发送 /status 查看会话状态，或 /stop 停止当前任务后重试。",
  processingFailedAdvice: (detail, advice) => `⚠️ 处理失败：${detail}\n\n💡 建议：${advice}`,
  confirmTitle: "请确认操作",
  confirmYes: "✅ 确认",
  confirmNo: "↩️ 取消",
  confirmClearText: "清空当前会话将删除本会话的全部历史消息，确定继续吗？",
  confirmNewText: "新建会话将丢弃当前对话上下文（历史仍保留在会话列表中），确定继续吗？",
  actionCancelled: "已取消，未执行任何操作。",
  toolStepLabel: (n, name) => `🔧 第 ${n} 次工具调用 \`${name}\``,
  queuedHint: (n) => `（还有 ${n} 条消息排队中）`,
  resumeFallback: (reason) =>
    `⚠️ 无法恢复上次的会话，已为你开启一个新会话继续（旧会话仍可在 Web 端查看）。\n原因：${reason}`,
  psUsage: "用法：`/ps <补充信息>`，向正在执行的任务追加说明。",
  psReceived: (text) => `✅ 已向当前任务追加：${text}`,
  psNoActiveSession: "当前没有活动会话，无法追加。可发送消息开始新对话。",
  psAppendLabel: (text) => `[用户通过 /ps 追加的说明]\n${text}`,
  busyHint: (text) =>
    `📥 已进入队列：\n「${text}」\n` +
    `当前任务还在进行，这条消息会在它结束后自动开始，不需要重新发送。\n` +
    `想并入正在跑的任务：发 \`/ps <补充说明>\`；想中止当前任务：发 \`/stop\`。`,
  contextHighPrompt: (pct) => `⚠️ 上下文占用已达 ${pct}%，接近上限。是否现在压缩上下文？\n（压缩可减少 token 占用，但会概括早期对话内容）`,
  contextHighTitle: "上下文压缩建议",
  compactQueued: "✅ 已确认，当前任务结束后将自动压缩上下文。",
  notifyFull: "尽量输出过程",
  notifyImportant: "输出重要节点",
  notifyResult: "只输出结果",
  notifyFullDesc: "实时推送思考过程、工具调用和最终回答",
  notifyImportantDesc: "只推送关键节点：思考开始、工具调用、最终回答",
  notifyResultDesc: "只在任务结束后发送最终结果",
  notifySet: (level, description) => `通知级别已设置为：${level}\n${description}`,
  taskStatsHeader: (duration) => `📊 任务完成 · 耗时 ${duration}`,
  taskStatsModel: (providerModel) => `模型：\`${providerModel}\``,
  taskStatsTokensIn: (tokens, cached) => `输入：${tokens} tokens${cached === undefined ? "" : `（缓存 ${cached}）`}`,
  taskStatsTokensOut: (tokens) => `输出：${tokens} tokens`,
  taskStatsSteps: (count) => `步骤：${count}`,
  taskStatsContext: (usedPct, window) => `上下文占用：${usedPct}%（窗口 ${window}）`,
  taskStatsContextUnknown: (tokens) => `上下文占用：${tokens} tokens（窗口大小未知）`,
  taskStatsCompactOk: "上下文占用正常，暂无需压缩",
  taskStatsCompactSuggest: "⚠️ 上下文占用较高，建议发送 /compact 压缩上下文",
  taskStatsAutocompactArmed: (pct) => `🤖 自动压缩已开启（达到 ${pct}% 时自动执行）`,
  taskStatsAutocompactDue: (pct) => `🤖 已达自动压缩阈值 ${pct}%`,
  autoResuming: (attempt, max) => `🌐 网络中断，任务已中止。正在自动重试（第 ${attempt}/${max} 次）…`,
  autoResumeGaveUp: (max) => `❌ 已自动重试 ${max} 次仍未成功，任务停止。请检查网络后重新发送。`,
  taskDuration: (ms) =>
    ms < 60_000 ? `${Math.round(ms / 1000)} 秒` : `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1000)} 秒`,
  imageDownloadFailed: (imageError) => `[用户发送了图片，但下载失败：${imageError}]`,
  fileDownloadFailed: (fileError) => `[用户发送了文件，但下载失败：${fileError}]`,
  imagesStaged: (locations, description) =>
    description !== ""
      ? `[用户发送了图片，图片已保存到以下路径（可用工具查看）：\n${locations}\n图片内容说明：\n${description}]`
      : `[用户发送了图片，图片已保存到以下路径（可用工具查看）：\n${locations}\n（未能自动分析图片内容，请用文件/终端工具查看这些图片。）]`,
  visionPrompt:
    "请详细描述这些图片的内容（物体、场景、文字、布局、氛围等），供一个无法直接查看图片的主模型理解。",
  filesStaged: (count, locations) => `[用户发送了 ${count} 个文件，已保存到以下路径（可用工具查看）：\n${locations}]`,
  taskEnded: (reasonLabel) => `**任务结束**：${reasonLabel}`,
  errorCode: (code) => `错误码：\`${code}\``,
  reasonMessage: (message) => `原因：${message}`,
  produced: (text) => `已产出：${text}`,

  newChatDone: "已开启新会话。",
  chatCleared: "会话已清空。",
  stopRequested: "已请求停止当前任务。",
  sessionSwitched: (title) => `✅ 已切换到会话：${title}`,
  sessionAccessDenied: "⛔ 该会话不属于你在这个聊天中的独立会话范围，不能切换。",
  modelSet: (name) => `✅ 已切换模型：${name}`,
  reasoningSet: (name) => `✅ 已设置推理强度：${name}`,
  languageAlready: (name) => `当前已是${name}，无需切换。`,
  dirUsage: "请输入绝对路径，例如 `/dir D:\\projects\\my-app`。",
  dirNotExists: (path) => `目录不存在或不是文件夹：${path}`,
  dirNotExistsHint: (path) => `目录不存在或不是文件夹：${path}\n（请先创建该目录，再执行 /workspace）`,
  dirUnreadable: (path) => `无法访问目录：${path}`,
  dirSwitched: (path) => `已切换到工作区：\n${path}\n（已开启新会话）`,
  workspaceUsage: "用法：`/workspace <绝对路径>`，例如 `/workspace D:\\projects\\new-app`。",
  menuClosed: "菜单已关闭。",
  menuExit: "❌ 退出",
  menuBack: "🔙 返回",

  menuWorkspaceAction: "📁 切换工作区",
  menuChatAction: "💬 切换对话",
  menuStatusAction: "📊 查看状态",
  menuTaskAction: "📋 查看任务",
  menuHistoryAction: "🗒️ 历史消息",
  menuGoalsAction: "🎯 目标",
  menuScheduleAction: "⏰ 定时提醒",
  menuCompactAction: "🗜️ 压缩上下文",
  menuPluginsAction: "🔌 查看插件",
  menuSettingsAction: "⚙️ 设置",
  menuNewChat: "➕ 新建对话",
  menuSettingsModel: "🤖 切换模型",
  menuSettingsReasoning: "🧠 推理强度",
  menuSettingsNotify: "🔔 通知设置",
  menuSettingsOverview: "📄 配置总览",
  menuSettingsLanguage: "🌐 语言",
  languageZh: "中文",
  languageEn: "English",
  languageSet: (lang) => `语言已切换为 ${lang}。`,

  statusNoSession: (workdir) => `状态：无活动会话\n当前工作区：${workdir}`,
  statusBoundElsewhere: (sessionId, workdir) =>
    `状态：会话已绑定，但当前没有在本渠道进行中的任务\n` +
    `会话：\`${sessionId}\`\n当前工作区：${workdir}\n` +
    `说明：这个会话可能正在桌面端进行，或刚经历过重启。从这边发一条消息即可接管。`,
  statusRunning: "🟢 执行中",
  statusIdle: "⚪ 空闲",
  statusExecuting: "🔄 正在处理任务",
  statusOrphaned: "⚠️ 上次任务已中断（宿主重启或进程退出），没有任务在运行",
  statusWaiting: "⏳ 等待新消息",
  statusField: (status) => `状态：${status}`,
  modelField: (model) => `模型：${model}`,
  workdirField: (workdir) => `当前工作区：${workdir}`,
  queuedField: (n) => `待处理消息：${n}`,
  queueEmpty: "（队列空）",
  queueDetail: (n) => `${n} 条消息排队中`,
  lastTurnReason: (reason) => `上次任务：${reason}`,
  lastTurnTime: (time) => `完成时间：${time}`,
  noTurnHistory: "（尚无任务历史）",
  sessionField: (id) => `会话：${id}`,
  contextField: (total, surface) => `上下文：${total} tokens（会话 ${surface}）`,

  noTodos: "当前没有任务清单。",
  currentTodos: (n, list) => `当前任务（${n} 项）：\n${list}`,
  subtasksUpdatedAt: (at) => `_更新于 ${at}（以智能体最近一次汇报为准）_`,
  settingsHeader: "⚙️ 设置：",
  modelSetting: (model) => `模型：${model}`,
  reasoningSetting: (effort) => `推理强度：${effort}`,
  agentPresetSetting: (preset) => `Agent 预设：${preset}`,
  workdirSetting: (workdir) => `当前工作区：${workdir}`,
  workspacesSetting: "工作区列表：",
  notConfigured: "（未配置）",
  chatCountField: (n) => `对话数：${n}`,
  allowUsersField: (n, all) => `发送者白名单：${all ? "全部放行" : `${n} 人`}`,
  allowChatsField: (n, all) => `会话白名单：${all ? "全部放行" : `${n} 个`}`,
  stateDirField: (dir) => `状态目录：${dir}`,

  noModelsFound: "（未发现可用模型）",
  defaultLabel: "默认",
  modelName: (name, provider) => `${name}（${provider}）`,
  effortLow: "低 (low)",
  effortMedium: "中 (medium)",
  effortHigh: "高 (high)",
  effortDefault: "默认（跟随模型）",

  noPlugins: "未获取到插件清单。",
  pluginDisabled: "⛔ 禁用",
  pluginEnabled: "✅ 启用",
  pluginsTruncated: (all, shown) => `… 共 ${all} 个，仅显示前 ${shown} 个`,
  pluginsCount: (n) => `插件（${n}）：`,
  workspaceServiceUnavailable: "工作区服务不可用。",
  workspaceCreated: (title, path) => `工作区已创建：\n${title}  (${path})`,
  createFailed: (error) => `创建失败：${error}`,
  noActiveSessionCompact: "当前没有活动会话，无法压缩。",
  sessionRunning: "当前会话正在运行，请稍后再试（或先 /stop）。",
  compactionUnavailable: "压缩服务不可用（当前预设未挂载压缩后端）。",
  nothingToCompact: "没有可压缩的历史。",

  compactFailed: (message) => `压缩失败：${message}`,

  noActiveSession: "当前没有活动会话。",
  noMessagesYet: "会话里还没有消息。",
  recentMessages: (n, list) => `最近 ${n} 条消息：\n${list}`,
  noActiveGoals: "当前没有进行中的目标。",
  goalPhaseActive: "🟢 进行中",
  goalPhasePaused: "⏸️ 已暂停",
  goalPhaseBlocked: "🚫 受阻",
  goalPhaseComplete: "✅ 已完成",
  goalObjective: (objective) => `🎯 目标：${objective}`,
  goalStatus: (status) => `状态：${status}`,
  goalRounds: (started, max) => `轮次：${started}/${max}`,
  goalAutoRun: (armed) => `自动续跑：${armed ? "已武装" : "已解除"}`,
  goalBlockedReason: (message) => `受阻原因：${message}`,

  noReminders:
    "本会话没有定时提醒。可对 Agent 说「5 分钟后提醒我…」来创建（需在配置里挂载 schedule 插件）。",
  reminderDue: "⚠️ 已到期",
  reminderClock: "⏰",
  reminderEvery: (minutes) => `每 ${minutes} 分钟`,
  reminderOnce: "一次性",
  reminderLine: (state, id, prompt, kind, when) => `${state} [${id}] ${prompt}（${kind}，${when}）`,
  remindersCount: (n, list) => `定时提醒（${n}）：\n${list}`,
  reminderFired: (text) => `⏰ 提醒：${text}`,
  reminderSet: (atDisplay, text) => `⏰ 已设置提醒（${atDisplay}）：${text}`,
  reminderNotPersisted: "⚠️ 但提醒文件写入失败，本次运行期间仍会按时提醒，重启 dsh 后这条提醒会丢失。",
  reminderNoText: "用法：/remind <时间> <内容>，例如 /remind 10分钟 提醒我喝水",
  reminderParseFailed: (arg) => `无法解析时间「${arg}」。支持「10分钟」「2小时」「14:30」`,
  reminderPersistedHeader: "— 持久化提醒 —",
  broadcastUsage: "用法：/broadcast <内容>，向所有已绑定的会话发送消息",
  broadcastNotAdmin: "只有管理员（allowUsers 中配置的用户）才能广播",
  broadcastDisabled: "广播未启用：请先在配置里设置 allowUsers",
  broadcastSent: (n) => `📢 已广播给 ${n} 个会话`,
  broadcastUnsupported: "广播服务不可用",
  sendUsage: "用法：/send <路径>，发送工作区内的文件（图片/文件/音视频）",
  sendNotFound: (path) => `文件不存在：${path}`,
  sendOutside: (path) => `只允许发送当前工作区内的文件：${path}`,
  sendIsDir: (path) => `${path} 是目录，请指定文件`,
  sendTooLarge: (path) => `文件过大（> 20MB）：${path}`,
  sendUnsupported: "当前通道不支持发送文件，已改为发送文件路径",
  sendSent: (path) => `📎 已发送：${path}`,
  sendFailed: (detail) => `❌ 发送文件失败：${detail}`,
  noWorkspaces: "还没有工作区。可用 `/workspace <绝对路径>` 新建。",
  workspaceSessions: (n) => `  · ${n} 会话`,
  workspacesCount: (n, list) => `工作区（${n}）：\n${list}`,
  noSessionsInWorkdir: (workdir) => `当前工作区下暂无历史会话：\n${workdir}\n\n可发送消息开始新对话，或 /dir 切换工作区。`,
  historySessions: (n, list) => `当前工作区的历史会话（${n}）：\n${list}\n\n点开主菜单「💬 切换对话」可选择并切换到对应会话。`,

  currentDir: "当前工作区",

  mirrorCreated: (sessionId) => `✅ Web 镜像会话已创建：${sessionId}\n在 DSH Web 中打开此会话即可查看飞书对话历史。`,
  mirrorNotConfigured: "当前会话未配置 Web 镜像。使用 /mirror 命令创建。",
  sessionLockedBy: (channel) => `⚠️ 会话正被 ${channel === "feishu" ? "飞书" : "Web"} 占用，当前为只读模式`,
  lockTimeoutReleased: (minutes) => `⏰ 会话锁已超时（${minutes} 分钟无活动），自动释放`,
  unlockSuccess: "🔓 会话锁已手动释放",
  unlockNoLock: "当前没有活跃的会话锁",
  lockRenewed: (minutes) => `🔄 会话锁已续期 ${minutes} 分钟`,
  messageQueued: (position) => `📥 消息已加入队列（第 ${position} 位），等待锁释放后自动执行`,
  queueProcessed: (count) => `✅ 已处理队列中的 ${count} 条消息`,
  exportMarkdown: (path) => `📄 对话历史已导出为 Markdown：\n${path}`,
  exportNoSession: "当前没有活动会话，无法导出",
  exportFailed: (error) => `❌ 导出失败：${error}`,
  mirrorStatus: (sessionId, lockedBy, timeoutMin, queuedCount) => {
    const lockInfo = lockedBy ? `\n锁定方：${lockedBy === "feishu" ? "飞书" : "Web"}` : "";
    const timeoutInfo = timeoutMin !== undefined ? `\n超时时间：${timeoutMin} 分钟` : "";
    const queueInfo = queuedCount && queuedCount > 0 ? `\n排队消息：${queuedCount} 条` : "";
    return `Web 镜像会话：${sessionId}${lockInfo}${timeoutInfo}${queueInfo}`;
  },
  webMirrorIndicator: "🌐",

  helpHeader: "可用命令（本地执行，不消耗模型）：",
  helpMenu: "打开主菜单（层级点选，可返回）",
  helpSettings: "设置：模型 / 推理强度 / 通知 / 配置总览",
  helpStatus: "查看会话状态、模型、当前工作区、排队数",
  helpTask: "查看当前任务清单（todo）",
  helpChat: "列出对话，点选切换或新建",
  helpDir: "列出工作区，点选切换（或 `/dir <绝对路径>` 手动指定）",
  helpWorkspace: "新建工作区",
  helpPlugins: "查看插件清单",
  helpCompact: "压缩当前会话上下文",
  helpHistory: "查看最近会话消息",
  helpGoals: "查看当前目标",
  helpSchedule: "查看本会话的定时提醒",
  helpModel: "查看 / 切换模型",
  helpNotify: "选择通知程度（完整过程 / 重要节点 / 仅结果）",
  helpWorkspaces: "列出所有工作区",
  helpNew: "开启新对话",
  helpClear: "清空当前对话",
  helpStop: "停止当前任务",
  helpOther: "其他文本将作为任务发送给 DSH Agent",
  helpMirror: "创建 Web 镜像会话（可选 --timeout N 指定超时分钟数）",
  helpUnlock: "手动释放会话锁",
  helpRenew: "续期当前会话锁的超时时间",
  helpExport: "导出对话历史为 Markdown",
  helpPs: "给正在运行的任务追加一条说明",
  helpRemind: "设置定时提醒（例如 /remind 10m 休息一下）",
  helpSend: "发送工作区里的文件（图片 / 文件 / 音频 / 视频）",
  helpBroadcast: "向所有已绑定的会话群发一条消息（仅管理员）",
  teamRoleOwner: "所有者（配置）",
  teamRoleAdmin: "管理员",
  teamRoleMember: "成员",
  teamDisabled: "团队模式未开启。请在 dsh-connect 的通用设置里打开「团队模式」（或配置 teamMode: true），重启 dsh 后使用。",
  teamUnavailable: "团队状态存储不可用。请检查 stateDir/team.json 是否可读写。",
  teamAdminOnly: "只有管理员或所有者可以执行这个操作。",
  teamOwnerOnly: "只有所有者（allowUsers 中配置的用户）可以执行这个操作。",
  teamNotPersisted: "⚠️ 团队状态尚未写入文件，目前只在内存中生效。存储恢复后的后续保存可能一并写入；若在那之前退出进程，本次变更会丢失。",
  teamInviteFailed: "无法创建邀请码：团队状态文件不可写或不可读。",
  teamInviteUsage: "用法：/invite [分钟] 或 /invite-admin [分钟]；分钟数必须是正整数。",
  teamInviteCreated: (code, minutes, role) =>
    `🎟️ 邀请码：${code}\n有效期 ${minutes} 分钟，仅可使用一次。新成员在机器人会话里发送 /join ${code} 即可加入（身份：${role}）。`,
  teamJoinUsage: "用法：/join <邀请码>",
  teamJoinInvalid: "❌ 邀请码无效、已过期或已使用。请向管理员要一个新的邀请码。",
  teamJoinSuccess: (role) => `✅ 已加入团队，你的身份是：${role}。现在可以直接发消息了。`,
  teamMembersEmpty: "还没有配置成员。",
  teamMembersHeader: (count) => `👥 团队成员（${count}）：`,
  teamMemberLine: (role, user, tokens, turns, limit) =>
    `- ${role} · ${user} · 今日 ${tokens} tokens / ${turns} 轮${limit === undefined ? "" : ` · 每日上限 ${limit}`}`,
  teamMemberLineRoster: (role, user) => `- ${role} · ${user}`,
  teamKickUsage: "用法：/kick <用户 ID>（仅所有者可用）",
  teamConfigOwned: (user) => `${user} 是配置中的所有者，只能通过配置的 allowUsers 移除。`,
  teamNotMember: (user) => `${user} 不是已加入的团队成员。`,
  teamKicked: (user) => `✅ 已移除成员 ${user}。`,
  teamRoleUsage: "用法：/role <用户 ID> <admin|member>",
  teamRoleChanged: (user, role) => `✅ 已将 ${user} 设为${role}。`,
  teamUsageUsage: "用法：/usage [1-90 天]",
  teamUsageEmpty: (days) => `最近 ${days} 天没有用量记录。`,
  teamUsageHeader: (days, count) => `📊 用量（最近 ${days} 天，${count} 人，按输入+输出 token 计）：`,
  teamUsageLine: (user, tokens, turns, limit) =>
    `- ${user} · ${tokens} tokens · ${turns} 轮${limit === undefined ? "" : ` · 每日上限 ${limit}`}`,
  teamQuotaUsage: "用法：/quota 查看自己；/quota <用户> 查看他人；/quota <用户> <tokens|off> 设置每日上限（管理员）。",
  teamQuotaLine: (user, tokens, turns, limit) =>
    `📚 ${user} 今日已用 ${tokens} tokens（${turns} 轮），${limit === undefined ? "未设置每日上限" : `每日上限 ${limit}`}。`,
  teamQuotaSet: (user, limit) => `✅ ${user} 的每日 token 上限已设为 ${limit}。`,
  teamQuotaCleared: (user) => `✅ 已取消 ${user} 的每日 token 上限。`,
  teamOwnerNoQuota: (user) => `${user} 是配置中的所有者，不受每日 token 上限约束；额度只对通过 /invite 加入的成员生效。`,
  teamQuotaExceeded: (used, limit) => `🚫 今日用量已达上限：${used} / ${limit} tokens。管理员可以用 /quota 调整额度，或明天再试。`,
  presentedFileSent: (path, description) => `📎 已交付：${path}${description === undefined || description === "" ? "" : ` — ${description}`}`,
  presentedFileFailed: (path, detail) => `❌ 交付文件失败（${path}）：${detail}`,
  presentedFilesUnsupported: (list) => `当前通道不能发送文件，以下是 Agent 交付的文件：\n${list}`,
  actionCardVerbEnable: "启用",
  actionCardVerbApprove: "允许构建脚本并重试",
  actionCardVerbCreate: "创建",
  actionCardVerbRetry: "重试",
  actionCardVerbUndo: "撤销",
  actionCardVerbRestore: "恢复",
  actionCardVerbCancel: "取消",
  actionCardDismiss: "暂不",
  actionCardFooter: "点击按钮执行；操作由 DSH 宿主校验并记录。",
  actionCardWebOnly: (title, brief) =>
    `🧩 可选操作：${title}\n${brief}\n\n这是 DSH 的操作卡片；聊天端暂不支持这类操作，请在 DSH Web 中查看并操作。`,
  actionCardAdminOnly: (title) => `🛡️ 操作卡片「${title}」涉及宿主配置，只有团队所有者或管理员可以在聊天里执行；请联系管理员或在 DSH Web 中处理。`,
  actionCardAccepted: (title) => `✅ 已开始「${title}」。它会在后台继续，结果可在 DSH Web 的操作卡片中查看。`,
  actionCardSettled: (title, phase) => `✅ 「${title}」：${phase}`,
  actionCardRestartRequired: "应用这个变更需要重启 dsh 才会生效。",
  actionCardRefused: (title, reason) => `⚠️ 「${title}」未执行：${reason}`,
  actionCardUnconfirmed: (title, reason) => `⚠️ 「${title}」的结果尚未确认：${reason}。可在 DSH Web 中重试。`,
  actionCardFailed: (title, detail) => `❌ 「${title}」执行失败：${detail}`,
  actionCardPhase: (phase) => {
    switch (phase) {
      case "enabled": return "已启用";
      case "already-enabled": return "已经是启用状态";
      case "failed": return "失败";
      case "unconfirmed": return "结果未确认";
      case "creating": return "创建中";
      case "installing": return "安装中";
      case "cancelled": return "已取消";
      case "installed":
      case "kept": return "已安装";
      case "removed": return "已移除";
      case "interrupted": return "已中断";
      case "dismissed": return "已忽略";
      default: return phase;
    }
  },
  helpInvite: "生成一个一次性、限时的入群邀请码（管理员，默认 30 分钟，可设 1–10080 分钟）",
  helpInviteAdmin: "生成一个管理员邀请码（仅所有者可用）",
  helpJoin: "用邀请码加入团队（新成员可用）",
  helpMembers: "查看团队成员、角色与今日用量",
  helpKick: "移除一个已加入的成员（仅所有者）",
  helpRole: "设置成员角色（仅所有者）：/role <用户> admin|member",
  helpUsage: "查看团队或个人用量（管理员看所有人，成员只看自己）",
  helpQuota: "查看或设置每日 token 上限（管理员可设置）",
  helpDoctor: "运行连接体检：渠道、模型、工作目录与状态",
  doctorHeader: "🩺 连接体检：",
  doctorUnavailable: "连接体检暂不可用（宿主尚未接入探针）。",
  doctorSummaryOk: "✅ 没有发现阻断问题。",
  doctorSummaryProblems: (count) => `⚠️ 发现 ${count} 项需要处理的问题。`,
  doctorChannelUnverified: "运行中（无连接探针，未验证）",
  doctorLine: (check) => {
    const icon = check.status === "pass" ? "✅" : check.status === "warn" ? "⚠️" : check.status === "fail" ? "❌" : "❓";
    const labels: Record<string, string> = {
      channels: "已启用渠道",
      team: "团队所有者",
      model: "默认模型",
      workspace: "工作目录",
      stateDir: "状态目录",
    };
    if (check.id === "team" && check.detail === "no-owner") {
      return `${icon} 团队所有者 — 未在 allowUsers 中配置所有者（团队模式需要）`;
    }
    if (check.id === "channels" && check.detail === "none") {
      return `${icon} 已启用渠道 — 没有启用任何渠道`;
    }
    if (check.id === "team" && check.detail !== undefined && check.detail !== "") {
      return `${icon} 团队所有者 — 以下渠道没有所有者：${check.detail}`;
    }
    const label = check.id === "channel" ? `渠道 ${check.subject ?? ""}` : labels[check.id] ?? check.id;
    const shownDetail = check.detail === "running-unverified" ? "运行中（无连接探针，未验证）" : check.detail;
    const detail = shownDetail !== undefined && shownDetail !== ""
      ? ` — ${shownDetail}`
      : check.id === "channel" && check.status === "pass" ? " — 运行中" : "";
    return `${icon} ${label}${detail}`;
  },
};

const en: Messages = {
  reasonCompleted: "✅ Done",
  reasonAborted: "⏹️ Aborted",
  reasonBlocked: "🚫 Blocked",
  reasonError: "❌ Error",
  reasonMaxTokens: "⚠️ Output limit reached",
  reasonInterrupted: "⚠️ Interrupted",
  reasonUnknown: "❓ Unknown",

  menuRoot: "Main menu",
  menuWorkspace: "Switch workspace",
  menuChat: "Switch conversation",
  menuSettings: "Settings",
  menuModel: "Switch model",
  menuReasoning: "Reasoning effort",
  menuNotify: "Notifications",

  rootSectionWorkspace: "📁 Workspace",
  rootSectionChat: "💬 Session",
  rootSectionTask: "📋 Tasks",
  rootSectionSystem: "🛠️ System",
  rootMenuFooter: "Tap a button · returns to the main menu after an action · auto-closes after 60 s idle",

  thinkingHint: "🤔 Deep thinking…\n\n",
  toolCalling: (name, summary) => `🔧 Calling tool \`${name}\`${summary === undefined || summary === "" ? "" : ` — ${summary}`}`,
  processingHeartbeat: (minutes) => `⏳ Still processing (~${minutes} min)…`,
  processingFailed: (detail) => `⚠️ Processing failed: ${detail}`,
  processingStarted: (preview) =>
    preview === "" ? "✅ Received — starting to process…" : `✅ Received — starting to process:\n“${preview}”`,
  processingResumed: (preview, waitedSeconds, stillQueued) => {
    const waited = waitedSeconds < 60 ? `${waitedSeconds}s` : `${Math.round(waitedSeconds / 60)} min`;
    const behind = stillQueued > 0 ? `\n(${stillQueued} more message(s) still queued)` : "";
    return `▶️ Starting now — after waiting ${waited}:\n“${preview}”${behind}`;
  },
  progressReminder: (minutes, status) =>
    `⏳ Still working on the task (${minutes} min so far)\nLatest progress: ${status}\nSend /status for details, or /stop to cancel`,
  progressThinking: "🤔 Thinking",
  toolProgress: (count) => `🔧 ${count} step(s) completed`,
  progressMenuTitle: "Progress reminder interval",
  progressOff: "Off",
  progressMinutes: (n) => `${n} min`,
  progressSet: (label) => `Progress reminder interval set to: ${label}`,
  progressSetting: (label) => `Progress reminder: ${label}`,
  menuSettingsProgress: "⏱️ Progress reminder",
  helpProgress: "set the proactive progress-notice interval when a task stays silent (default 5 minutes)",
  helpAutocompact: "turn automatic context compaction on/off and set its threshold (default 80%): /autocompact on | off | 80",
  autocompactOn: (pct) => `🤖 Automatic context compaction is on: it runs at ${pct}%.`,
  autocompactOff: "Automatic context compaction is off. The task-end card still warns when the threshold is reached.",
  autocompactThresholdSet: (pct) => `Auto-compaction threshold set to ${pct}%.`,
  autocompactUsage: "Usage: /autocompact on | off | <1-99>",
  autocompactStatus: (on, pct) =>
    on ? `Automatic context compaction: on (threshold ${pct}%)` : `Automatic context compaction: off (threshold ${pct}%)`,
  compactStarted: "🔄 Compacting context… (this may take a moment)",
  compactDone: "✅ Context compaction complete — you can continue chatting.",
  questionCardTitle: "🤔 Your input is needed",
  questionCardHint: "Tap a button to answer, or reply with text (number or option label)",
  questionMultiHint: "(multi-select: reply with several numbers or labels, comma-separated, e.g. 1,3)",
  questionTextHint: (question) => `✍️ Please reply with text: ${question}`,
  questionWaiting: (question) => `⏳ Still waiting for your answer: ${question}`,
  questionStep: (index, total) => `(Question ${index}/${total})`,
  approvalCardTitle: "🔐 Permission required",
  approvalAsk: (toolName, reason) =>
    `Tool \`${toolName}\` is requesting an action that needs your authorization${reason === undefined || reason === "" ? "" : `:\n${reason}`}\nAllow it?`,
  approveLabel: "✅ Allow once",
  rejectLabel: "❌ Deny",
  answerReceived: "✅ Got your answer — continuing…",
  answersSubmitted: (summary) => `✅ Your choices were submitted\n\n${summary}`,
  answerNotProvided: "(left blank)",
  answerNotRecognised: "⚠️ That tap did not match any option (the card may have expired). Reply with the option number or text, or start the question again.",
  questionToolCall: (text) => `🤔 Your input is needed — ${text}`,
  approvalDone: (outcome, toolName) =>
    outcome === "allowed-once" ? `✅ Approved: \`${toolName}\`` : `Rejected: \`${toolName}\``,
  approvalStale: "⚠️ This approval request is no longer active (already handled or expired) — this action had no effect.",
  questionStale: "⚠️ This question is no longer active (already handled or expired) — this answer had no effect.",
  questionWithdrawn: "⚠️ This question was cancelled (the task it belonged to was stopped or has finished) — you do not need to answer it. Anything you send now starts a new message.",
  welcomeTitle: "👋 Welcome to dsh-connect",
  welcomeBody: (workdir) =>
    [
      `I'm a Feishu assistant powered by DeepSeek Harness. Current workspace: \`${workdir}\``,
      "Just send a message to start a task, or use these commands:",
      "- `/menu` open the main menu (workspace / sessions / settings / compact…)",
      "- `/help` list all commands",
      "- `/status` session status and context usage",
      "- `/compact` compact the context when it's getting full",
      "While a task runs you'll get progress updates; when your input or approval is needed, a card with buttons appears — just tap or reply.",
    ].join("\n"),
  errorAdvicePermission:
    "This looks like a permission problem. Check the Feishu app permissions (Developer Console → Permissions; release a new version after changes) and the DSH sandbox / workspace access.",
  errorAdviceNetwork: "This looks like a network problem. Check your connection / proxy settings and retry later.",
  errorAdviceModel: "This looks like a model or quota problem. Check the model config / API quota, or switch models with /model and retry.",
  errorAdviceGeneric: "You can run /status to inspect the session, or /stop to cancel the current task and retry.",
  processingFailedAdvice: (detail, advice) => `⚠️ Processing failed: ${detail}\n\n💡 Suggestion: ${advice}`,
  confirmTitle: "Please confirm",
  confirmYes: "✅ Confirm",
  confirmNo: "↩️ Cancel",
  confirmClearText: "Clearing this conversation deletes all of its history. Continue?",
  confirmNewText: "A new conversation discards the current context (history stays in the session list). Continue?",
  actionCancelled: "Cancelled — nothing was changed.",
  toolStepLabel: (n, name) => `🔧 Tool call #${n}: \`${name}\``,
  queuedHint: (n) => `(${n} more message(s) queued)`,
  resumeFallback: (reason) =>
    `⚠️ Could not resume the previous session, so this turn continues in a new one (the old one is still viewable in the Web GUI).\nReason: ${reason}`,
  psUsage: "Usage: `/ps <note>` — append a note to the running task.",
  psReceived: (text) => `✅ Note appended to the current task: ${text}`,
  psNoActiveSession: "No active session to append to. Send a message to start a new conversation.",
  psAppendLabel: (text) => `[Note appended by the user via /ps]\n${text}`,
  busyHint: (text) =>
    `📥 Queued:\n“${text}”\n` +
    `A task is already running; this message will start automatically when it finishes — no need to resend.\n` +
    `To add to the running task: \`/ps <note>\`. To stop it: \`/stop\`.`,
  contextHighPrompt: (pct) => `⚠️ Context usage is at ${pct}%, close to the limit. Compact now?\n(Compaction reduces token usage but summarizes earlier conversation content)`,
  contextHighTitle: "Context compaction suggestion",
  compactQueued: "✅ Confirmed — the context will be compacted automatically once the current task finishes.",
  notifyFull: "Full process",
  notifyImportant: "Key milestones",
  notifyResult: "Result only",
  notifyFullDesc: "Stream reasoning, tool calls and the final answer live",
  notifyImportantDesc: "Only key milestones: thinking start, tool calls, final answer",
  notifyResultDesc: "Only the final result when the task finishes",
  notifySet: (level, description) => `Notification level set to: ${level}\n${description}`,
  taskStatsHeader: (duration) => `📊 Task done · took ${duration}`,
  taskStatsModel: (providerModel) => `Model: \`${providerModel}\``,
  taskStatsTokensIn: (tokens, cached) => `Input: ${tokens} tokens${cached === undefined ? "" : ` (cached ${cached})`}`,
  taskStatsTokensOut: (tokens) => `Output: ${tokens} tokens`,
  taskStatsSteps: (count) => `Steps: ${count}`,
  taskStatsContext: (usedPct, window) => `Context usage: ${usedPct}% (window ${window})`,
  taskStatsContextUnknown: (tokens) => `Context usage: ${tokens} tokens (window size unknown)`,
  taskStatsCompactOk: "Context usage is fine — no compaction needed",
  taskStatsCompactSuggest: "⚠️ Context usage is high — consider sending /compact",
  taskStatsAutocompactArmed: (pct) => `🤖 Auto-compaction is on (runs at ${pct}%)`,
  taskStatsAutocompactDue: (pct) => `🤖 Reached the auto-compaction threshold of ${pct}%`,
  autoResuming: (attempt, max) => `🌐 The network dropped and the task stopped. Retrying automatically (attempt ${attempt}/${max})…`,
  autoResumeGaveUp: (max) => `❌ Still failing after ${max} automatic retries, so the task has stopped. Check your connection and send it again.`,
  taskDuration: (ms) =>
    ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`,
  imageDownloadFailed: (imageError) => `[The user sent an image, but download failed: ${imageError}]`,
  fileDownloadFailed: (fileError) => `[The user sent a file, but download failed: ${fileError}]`,
  imagesStaged: (locations, description) =>
    description !== ""
      ? `[The user sent images, saved to the following paths (viewable with tools):\n${locations}\nImage description:\n${description}]`
      : `[The user sent images, saved to the following paths (viewable with tools):\n${locations}\n(No image analysis available — inspect the files with the file/terminal tools.)]`,
  visionPrompt:
    "Describe these images in detail (objects, scene, text, layout, atmosphere, etc.) for a main model that cannot view images directly.",
  filesStaged: (count, locations) => `[The user sent ${count} file(s), saved to the following paths (viewable with tools):\n${locations}]`,
  taskEnded: (reasonLabel) => `**Task ended** — ${reasonLabel}`,
  errorCode: (code) => `Error code: \`${code}\``,
  reasonMessage: (message) => `Reason: ${message}`,
  produced: (text) => `Output: ${text}`,

  newChatDone: "New conversation started.",
  chatCleared: "Conversation cleared.",
  stopRequested: "Stop requested for the current task.",
  sessionSwitched: (title) => `✅ Switched to session: ${title}`,
  sessionAccessDenied: "⛔ That session is outside your own session scope for this chat.",
  modelSet: (name) => `✅ Model switched: ${name}`,
  reasoningSet: (name) => `✅ Reasoning effort set: ${name}`,
  languageAlready: (name) => `Already set to ${name}; no change needed.`,
  dirUsage: "Enter an absolute path, e.g. `/dir D:\\projects\\my-app`.",
  dirNotExists: (path) => `Directory does not exist or is not a folder: ${path}`,
  dirNotExistsHint: (path) => `Directory does not exist or is not a folder: ${path}\n(create the directory first, then run /workspace)`,
  dirUnreadable: (path) => `Cannot access directory: ${path}`,
  dirSwitched: (path) => `Switched to workspace:\n${path}\n(new conversation started)`,
  workspaceUsage: "Usage: `/workspace <absolute path>`, e.g. `/workspace D:\\projects\\new-app`.",
  menuClosed: "Menu closed.",
  menuExit: "❌ Exit",
  menuBack: "🔙 Back",

  menuWorkspaceAction: "📁 Switch workspace",
  menuChatAction: "💬 Switch conversation",
  menuStatusAction: "📊 Status",
  menuTaskAction: "📋 Tasks",
  menuHistoryAction: "🗒️ History",
  menuGoalsAction: "🎯 Goals",
  menuScheduleAction: "⏰ Reminders",
  menuCompactAction: "🗜️ Compact context",
  menuPluginsAction: "🔌 Plugins",
  menuSettingsAction: "⚙️ Settings",
  menuNewChat: "➕ New conversation",
  menuSettingsModel: "🤖 Switch model",
  menuSettingsReasoning: "🧠 Reasoning effort",
  menuSettingsNotify: "🔔 Notifications",
  menuSettingsOverview: "📄 Config overview",
  menuSettingsLanguage: "🌐 Language",
  languageZh: "中文",
  languageEn: "English",
  languageSet: (lang) => `Language switched to ${lang}.`,

  statusNoSession: (workdir) => `Status: no active session\nCurrent workspace: ${workdir}`,
  statusBoundElsewhere: (sessionId, workdir) =>
    `Status: a session is bound, but no task is running on this channel\n` +
    `Session: \`${sessionId}\`\nCurrent workspace: ${workdir}\n` +
    `Note: it may be running in the desktop app, or this host has just restarted. Send a message here to take it over.`,
  statusRunning: "🟢 Executing",
  statusIdle: "⚪ Idle",
  statusExecuting: "🔄 Processing task",
  statusOrphaned: "⚠️ The previous task was cut off (host restart or process exit); nothing is running",
  statusWaiting: "⏳ Waiting for messages",
  statusField: (status) => `Status: ${status}`,
  modelField: (model) => `Model: ${model}`,
  workdirField: (workdir) => `Current workspace: ${workdir}`,
  queuedField: (n) => `Queued messages: ${n}`,
  queueEmpty: "(queue empty)",
  queueDetail: (n) => `${n} message(s) queued`,
  lastTurnReason: (reason) => `Last turn: ${reason}`,
  lastTurnTime: (time) => `Completed: ${time}`,
  noTurnHistory: "(no turn history yet)",
  sessionField: (id) => `Session: ${id}`,
  contextField: (total, surface) => `Context: ${total} tokens (session ${surface})`,

  noTodos: "No task list.",
  currentTodos: (n, list) => `Current tasks (${n}):\n${list}`,
  subtasksUpdatedAt: (at) => `_Updated ${at} (as of the agent's last report)_`,
  settingsHeader: "⚙️ Settings:",
  modelSetting: (model) => `Model: ${model}`,
  reasoningSetting: (effort) => `Reasoning effort: ${effort}`,
  agentPresetSetting: (preset) => `Agent preset: ${preset}`,
  workdirSetting: (workdir) => `Current workspace: ${workdir}`,
  workspacesSetting: "Workspaces:",
  notConfigured: "(not configured)",
  chatCountField: (n) => `Conversations: ${n}`,
  allowUsersField: (n, all) => `Sender allowlist: ${all ? "allow all" : `${n} user(s)`}`,
  allowChatsField: (n, all) => `Chat allowlist: ${all ? "allow all" : `${n} chat(s)`}`,
  stateDirField: (dir) => `State dir: ${dir}`,

  noModelsFound: "(no usable models found)",
  defaultLabel: "Default",
  modelName: (name, provider) => `${name} (${provider})`,
  effortLow: "Low (low)",
  effortMedium: "Medium (medium)",
  effortHigh: "High (high)",
  effortDefault: "Default (follow model)",

  noPlugins: "Could not fetch the plugin list.",
  pluginDisabled: "⛔ Disabled",
  pluginEnabled: "✅ Enabled",
  pluginsTruncated: (all, shown) => `… ${all} total, showing the first ${shown}`,
  pluginsCount: (n) => `Plugins (${n}):`,
  workspaceServiceUnavailable: "Workspace service unavailable.",
  workspaceCreated: (title, path) => `Workspace created:\n${title}  (${path})`,
  createFailed: (error) => `Creation failed: ${error}`,
  noActiveSessionCompact: "No active session to compact.",
  sessionRunning: "The session is running — try again later (or `/stop` first).",
  compactionUnavailable: "Compaction service unavailable (the current preset does not mount a compaction backend).",
  nothingToCompact: "Nothing to compact.",
  compactFailed: (message) => `Compaction failed: ${message}`,

  noActiveSession: "No active session.",
  noMessagesYet: "No messages in the session yet.",
  recentMessages: (n, list) => `Recent ${n} message(s):\n${list}`,
  noActiveGoals: "No goal in progress.",
  goalPhaseActive: "🟢 Active",
  goalPhasePaused: "⏸️ Paused",
  goalPhaseBlocked: "🚫 Blocked",
  goalPhaseComplete: "✅ Completed",
  goalObjective: (objective) => `🎯 Goal: ${objective}`,
  goalStatus: (status) => `Status: ${status}`,
  goalRounds: (started, max) => `Rounds: ${started}/${max}`,
  goalAutoRun: (armed) => `Auto-continue: ${armed ? "armed" : "disarmed"}`,
  goalBlockedReason: (message) => `Blocked reason: ${message}`,

  noReminders:
    "No scheduled reminders in this session. Tell the agent “remind me in 5 minutes…” to create one (requires the schedule plugin mounted in the profile).",
  reminderDue: "⚠️ Due",
  reminderClock: "⏰",
  reminderEvery: (minutes) => `every ${minutes} min`,
  reminderOnce: "one-time",
  reminderLine: (state, id, prompt, kind, when) => `${state} [${id}] ${prompt} (${kind}, ${when})`,
  remindersCount: (n, list) => `Scheduled reminders (${n}):\n${list}`,
  reminderFired: (text) => `⏰ Reminder: ${text}`,
  reminderSet: (atDisplay, text) => `⏰ Reminder set (${atDisplay}): ${text}`,
  reminderNotPersisted: "⚠️ But the reminder file could not be written — it will still fire while dsh runs, and will be lost when dsh restarts.",
  reminderNoText: "Usage: /remind <time> <text>, e.g. /remind 10m drink water",
  reminderParseFailed: (arg) => `Cannot parse time "${arg}". Try "10m", "2h" or "14:30"`,
  reminderPersistedHeader: "— persistent reminders —",
  broadcastUsage: "Usage: /broadcast <text> — send a message to every bound chat",
  broadcastNotAdmin: "Only admins (users listed in allowUsers) can broadcast",
  broadcastDisabled: "Broadcast is disabled: configure allowUsers first",
  broadcastSent: (n) => `📢 Broadcast to ${n} chat(s)`,
  broadcastUnsupported: "Broadcast service unavailable",
  sendUsage: "Usage: /send <path> — send a file from the workspace (image/file/audio/video)",
  sendNotFound: (path) => `File not found: ${path}`,
  sendOutside: (path) => `Only files inside the allowed workspace may be sent: ${path}`,
  sendIsDir: (path) => `${path} is a directory; pick a file`,
  sendTooLarge: (path) => `File too large (> 20MB): ${path}`,
  sendUnsupported: "This channel cannot send files; sending the file path instead",
  sendSent: (path) => `📎 Sent: ${path}`,
  sendFailed: (detail) => `❌ Failed to send file: ${detail}`,
  noWorkspaces: "No workspaces yet. Create one with `/workspace <absolute path>`.",
  workspaceSessions: (n) => `  · ${n} session(s)`,
  workspacesCount: (n, list) => `Workspaces (${n}):\n${list}`,
  noSessionsInWorkdir: (workdir) => `No historical sessions in the current workspace:\n${workdir}\n\nSend a message to start a new conversation, or use /dir to switch workspaces.`,
  historySessions: (n, list) => `Historical sessions in the current workspace (${n}):\n${list}\n\nOpen the main menu → "Switch conversation" to pick and switch to a session.`,

  currentDir: "Current workspace",

  mirrorCreated: (sessionId) => `✅ Web mirror session created: ${sessionId}\nOpen this session in DSH Web to view the Feishu conversation history.`,
  mirrorNotConfigured: "No Web mirror configured for this session. Use /mirror to create one.",
  sessionLockedBy: (channel) => `⚠️ Session is locked by ${channel === "feishu" ? "Feishu" : "Web"}, currently in read-only mode`,
  lockTimeoutReleased: (minutes) => `⏰ Session lock timed out (${minutes} minutes of inactivity), auto-released`,
  unlockSuccess: "🔓 Session lock manually released",
  unlockNoLock: "No active session lock",
  lockRenewed: (minutes) => `🔄 Session lock renewed for ${minutes} minutes`,
  messageQueued: (position) => `📥 Message queued (position ${position}), will execute after lock release`,
  queueProcessed: (count) => `✅ Processed ${count} queued message(s)`,
  exportMarkdown: (path) => `📄 Conversation history exported to Markdown:\n${path}`,
  exportNoSession: "No active session to export",
  exportFailed: (error) => `❌ Export failed: ${error}`,
  mirrorStatus: (sessionId, lockedBy, timeoutMin, queuedCount) => {
    const lockInfo = lockedBy ? `\nLocked by: ${lockedBy === "feishu" ? "Feishu" : "Web"}` : "";
    const timeoutInfo = timeoutMin !== undefined ? `\nTimeout: ${timeoutMin} minutes` : "";
    const queueInfo = queuedCount && queuedCount > 0 ? `\nQueued messages: ${queuedCount}` : "";
    return `Web mirror session: ${sessionId}${lockInfo}${timeoutInfo}${queueInfo}`;
  },
  webMirrorIndicator: "🌐",

  helpHeader: "Available commands (run locally, no model tokens):",
  helpMenu: "open the main menu (hierarchical, back supported)",
  helpSettings: "settings: model / reasoning effort / notifications / config overview",
  helpStatus: "session status, model, current workspace, queue length",
  helpTask: "show the current task list (todo)",
  helpChat: "list conversations; tap to switch or create",
  helpDir: "list workspaces; tap to switch (or `/dir <absolute path>` to set manually)",
  helpWorkspace: "create a workspace",
  helpPlugins: "list installed plugins",
  helpCompact: "compact the current session context",
  helpHistory: "show recent session messages",
  helpGoals: "show current goals",
  helpSchedule: "show scheduled reminders for this session",
  helpModel: "view / switch the model",
  helpNotify: "choose notification level (full process / key milestones / result only)",
  helpWorkspaces: "list all workspaces",
  helpNew: "start a new conversation",
  helpClear: "clear the current conversation",
  helpStop: "stop the current task",
  helpOther: "any other text is sent to the DSH agent as a task",
  helpMirror: "create a Web mirror session (optional --timeout N in minutes)",
  helpUnlock: "manually release the session lock",
  helpRenew: "renew the current session lock timeout",
  helpExport: "export the conversation history as Markdown",
  helpPs: "append a note to the running task",
  helpRemind: "schedule a reminder (e.g. /remind 10m take a break)",
  helpSend: "send a file from the workspace (image / file / audio / video)",
  helpBroadcast: "send a message to every bound chat (admins only)",
  teamRoleOwner: "Owner (configured)",
  teamRoleAdmin: "Admin",
  teamRoleMember: "Member",
  teamDisabled: "Team mode is off. Turn on “Team mode” in dsh-connect general settings (or set teamMode: true in config) and restart dsh to use it.",
  teamUnavailable: "Team state is unavailable. Check that stateDir/team.json is readable and writable.",
  teamAdminOnly: "Only an admin or owner can do that.",
  teamOwnerOnly: "Only an owner (a user listed in allowUsers) can do that.",
  teamNotPersisted: "⚠️ The team state has not been written to disk and is live only in memory. A later save after storage recovers may commit it too; if the process exits before then, this change will be lost.",
  teamInviteFailed: "Could not create an invite: the team state file is not writable or not readable.",
  teamInviteUsage: "Usage: /invite [minutes] or /invite-admin [minutes]; minutes must be a positive integer.",
  teamInviteCreated: (code, minutes, role) =>
    `🎟️ Invite code: ${code}\nValid for ${minutes} minute(s), single use. A new member sends /join ${code} in a bot chat to join (role: ${role}).`,
  teamJoinUsage: "Usage: /join <code>",
  teamJoinInvalid: "❌ That invite is invalid, expired, or already used. Ask an admin for a new code.",
  teamJoinSuccess: (role) => `✅ You joined the team as ${role}. You can send messages now.`,
  teamMembersEmpty: "No members configured yet.",
  teamMembersHeader: (count) => `👥 Team members (${count}):`,
  teamMemberLine: (role, user, tokens, turns, limit) =>
    `- ${role} · ${user} · today ${tokens} tokens / ${turns} turns${limit === undefined ? "" : ` · daily limit ${limit}`}`,
  teamMemberLineRoster: (role, user) => `- ${role} · ${user}`,
  teamKickUsage: "Usage: /kick <user id> (owners only)",
  teamConfigOwned: (user) => `${user} is a configured owner; remove them from the configured allowUsers instead.`,
  teamNotMember: (user) => `${user} is not a joined team member.`,
  teamKicked: (user) => `✅ Removed member ${user}.`,
  teamRoleUsage: "Usage: /role <user id> <admin|member>",
  teamRoleChanged: (user, role) => `✅ ${user} is now ${role}.`,
  teamUsageUsage: "Usage: /usage [1-90 days]",
  teamUsageEmpty: (days) => `No usage recorded in the last ${days} day(s).`,
  teamUsageHeader: (days, count) => `📊 Usage (last ${days} day(s), ${count} user(s), input + output tokens):`,
  teamUsageLine: (user, tokens, turns, limit) =>
    `- ${user} · ${tokens} tokens · ${turns} turns${limit === undefined ? "" : ` · daily limit ${limit}`}`,
  teamQuotaUsage: "Usage: /quota shows yours; /quota <user> shows one user; /quota <user> <tokens|off> sets a daily limit (admins).",
  teamQuotaLine: (user, tokens, turns, limit) =>
    `📚 ${user} used ${tokens} tokens today (${turns} turns); ${limit === undefined ? "no daily limit" : `daily limit ${limit}`}.`,
  teamQuotaSet: (user, limit) => `✅ Daily token limit for ${user} is now ${limit}.`,
  teamQuotaCleared: (user) => `✅ Daily token limit for ${user} cleared.`,
  teamOwnerNoQuota: (user) => `${user} is a configured owner and is exempt from daily token limits; limits apply only to invited members.`,
  teamQuotaExceeded: (used, limit) => `🚫 Daily limit reached: ${used} / ${limit} tokens. An admin can adjust it with /quota, or try again tomorrow.`,
  presentedFileSent: (path, description) => `📎 Delivered: ${path}${description === undefined || description === "" ? "" : ` — ${description}`}`,
  presentedFileFailed: (path, detail) => `❌ Could not deliver file (${path}): ${detail}`,
  presentedFilesUnsupported: (list) => `This channel cannot send files. Files declared by the agent:\n${list}`,
  actionCardVerbEnable: "Enable",
  actionCardVerbApprove: "Allow build scripts and retry",
  actionCardVerbCreate: "Create",
  actionCardVerbRetry: "Retry",
  actionCardVerbUndo: "Undo",
  actionCardVerbRestore: "Restore",
  actionCardVerbCancel: "Cancel",
  actionCardDismiss: "Not now",
  actionCardFooter: "Tap a button to act; DSH validates and records the operation.",
  actionCardWebOnly: (title, brief) =>
    `🧩 Optional action: ${title}\n${brief}\n\nThis is a DSH action card. The chat bridge does not support this kind of action yet; open it in DSH Web to continue.`,
  actionCardAdminOnly: (title) => `🛡️ Action card “${title}” changes host configuration and can be acted on in chat only by a team owner or admin. Contact an admin or use DSH Web.`,
  actionCardAccepted: (title) => `✅ Started “${title}”. It continues in the background; follow the result in DSH Web's action card.`,
  actionCardSettled: (title, phase) => `✅ “${title}”: ${phase}`,
  actionCardRestartRequired: "This change takes effect after dsh is restarted.",
  actionCardRefused: (title, reason) => `⚠️ “${title}” was not performed: ${reason}`,
  actionCardUnconfirmed: (title, reason) => `⚠️ The outcome of “${title}” is unconfirmed: ${reason}. You can retry it in DSH Web.`,
  actionCardFailed: (title, detail) => `❌ “${title}” failed: ${detail}`,
  actionCardPhase: (phase) => {
    switch (phase) {
      case "enabled": return "enabled";
      case "already-enabled": return "already enabled";
      case "failed": return "failed";
      case "unconfirmed": return "unconfirmed";
      case "creating": return "creating";
      case "installing": return "installing";
      case "cancelled": return "cancelled";
      case "installed":
      case "kept": return "installed";
      case "removed": return "removed";
      case "interrupted": return "interrupted";
      case "dismissed": return "dismissed";
      default: return phase;
    }
  },
  helpInvite: "create a single-use, expiring invite code (admins; default 30 min, 1–10080 allowed)",
  helpInviteAdmin: "create an admin invite code (owners only)",
  helpJoin: "join the team with an invite code (new members)",
  helpMembers: "list team members, roles and today's usage",
  helpKick: "remove a joined member (owners only)",
  helpRole: "set a member's role (owners only): /role <user> admin|member",
  helpUsage: "show team or personal usage (admins see everyone, members only themselves)",
  helpQuota: "show or set the daily token limit (admins can set it)",
  helpDoctor: "run a connection check: channels, model, workspace and state",
  doctorHeader: "🩺 Connection check:",
  doctorUnavailable: "Connection check is unavailable (the host has not wired a probe yet).",
  doctorSummaryOk: "✅ No blocking problems found.",
  doctorSummaryProblems: (count) => `⚠️ ${count} problem(s) need attention.`,
  doctorChannelUnverified: "Running (no transport probe; unverified)",
  doctorLine: (check) => {
    const icon = check.status === "pass" ? "✅" : check.status === "warn" ? "⚠️" : check.status === "fail" ? "❌" : "❓";
    const labels: Record<string, string> = {
      channels: "Enabled channels",
      team: "Team owners",
      model: "Default model",
      workspace: "Workspace",
      stateDir: "State directory",
    };
    if (check.id === "team" && check.detail === "no-owner") {
      return `${icon} Team owners — no owner configured in allowUsers (team mode requires one)`;
    }
    if (check.id === "channels" && check.detail === "none") {
      return `${icon} Enabled channels — none enabled`;
    }
    if (check.id === "team" && check.detail !== undefined && check.detail !== "") {
      return `${icon} Team owners — these channels have no owner: ${check.detail}`;
    }
    const label = check.id === "channel" ? `Channel ${check.subject ?? ""}` : labels[check.id] ?? check.id;
    const shownDetail = check.detail === "running-unverified" ? "Running (no transport probe; unverified)" : check.detail;
    const detail = shownDetail !== undefined && shownDetail !== ""
      ? ` — ${shownDetail}`
      : check.id === "channel" && check.status === "pass" ? " — running" : "";
    return `${icon} ${label}${detail}`;
  },
};

export function messages(lang: Language): Messages {
  return lang === "en" ? en : zh;
}
