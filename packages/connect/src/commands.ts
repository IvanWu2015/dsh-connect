/**
 * Slash-command parsing for chat control. Commands run without waking the
 * agent, so they stay fast and side-effect-free for the model.
 * @module dsh-connect/commands
 */
import type { Messages } from "./i18n.js";

export type Command =
  | { readonly kind: "new" }
  | { readonly kind: "clear" }
  | { readonly kind: "stop" }
  | { readonly kind: "status" }
  | { readonly kind: "task" }
  | { readonly kind: "dir"; readonly path?: string }
  | { readonly kind: "chat" }
  | { readonly kind: "menu" }
  | { readonly kind: "settings" }
  | { readonly kind: "plugins" }
  | { readonly kind: "workspace"; readonly path?: string }
  | { readonly kind: "compact" }
  | { readonly kind: "history"; readonly limit?: number }
  | { readonly kind: "goals" }
  | { readonly kind: "schedule" }
  | { readonly kind: "model" }
  | { readonly kind: "notify" }
  | { readonly kind: "progress" }
  | { readonly kind: "autocompact"; readonly arg?: string }
  | { readonly kind: "workspaces" }
  | { readonly kind: "mirror"; readonly timeoutMin?: number }
  | { readonly kind: "unlock" }
  | { readonly kind: "renew" }
  | { readonly kind: "export"; readonly format?: "markdown" }
  | { readonly kind: "ps"; readonly text: string }
  | { readonly kind: "remind"; readonly text: string }
  | { readonly kind: "send"; readonly path: string }
  | { readonly kind: "broadcast"; readonly text: string }
  | { readonly kind: "invite"; readonly admin: boolean; readonly minutes?: number; readonly invalid?: true }
  | { readonly kind: "join"; readonly code: string }
  | { readonly kind: "members" }
  | { readonly kind: "kick"; readonly userKey: string }
  | { readonly kind: "role"; readonly userKey: string; readonly role: string }
  | { readonly kind: "usage"; readonly days?: number; readonly invalid?: true }
  | { readonly kind: "quota"; readonly arg: string }
  | { readonly kind: "doctor" }
  | { readonly kind: "help" }
  | { readonly kind: "message"; readonly text: string };

export function parseCommand(raw: string): Command {
  const text = raw.trim();
  const space = text.indexOf(" ");
  const head = space === -1 ? text : text.slice(0, space);
  const arg = space === -1 ? undefined : text.slice(space + 1).trim();

  switch (head) {
    case "/new":
    case "/reset":
      return { kind: "new" };
    case "/clear":
      return { kind: "clear" };
    case "/stop":
    case "/cancel":
      return { kind: "stop" };
    case "/status":
      return { kind: "status" };
    case "/task":
    case "/tasks":
    case "/todo":
      return { kind: "task" };
    case "/dir":
    case "/cd":
    case "/pwd":
      return arg === undefined || arg === "" ? { kind: "dir" } : { kind: "dir", path: arg };
    case "/chat":
    case "/session":
    case "/sessions":
    case "/conversations":
      return { kind: "chat" };
    case "/menu":
    case "/m":
      return { kind: "menu" };
    case "/settings":
    case "/set":
      return { kind: "settings" };
    case "/plugins":
    case "/plugin":
      return { kind: "plugins" };
    case "/workspace":
    case "/ws":
      return arg === undefined || arg === "" ? { kind: "workspace" } : { kind: "workspace", path: arg };
    case "/compact":
      return { kind: "compact" };
    case "/history":
    case "/hist":
      return arg !== undefined && /^\d+$/.test(arg) ? { kind: "history", limit: Number(arg) } : { kind: "history" };
    case "/goals":
    case "/goal":
      return { kind: "goals" };
    case "/schedule":
    case "/reminders":
      return { kind: "schedule" };
    case "/model":
      return { kind: "model" };
    case "/notify":
    case "/notice":
      return { kind: "notify" };
    case "/progress":
    case "/remind-interval":
      return { kind: "progress" };
    case "/autocompact":
    case "/autocompact-threshold":
      return arg === undefined || arg === "" ? { kind: "autocompact" } : { kind: "autocompact", arg };
    case "/workspaces":
    case "/wslist":
      return { kind: "workspaces" };
    case "/mirror":
    case "/web": {
      // Parse optional --timeout N parameter
      if (arg !== undefined && arg !== "") {
        const timeoutMatch = arg.match(/--timeout\s+(\d+)/);
        if (timeoutMatch) {
          const timeoutMin = parseInt(timeoutMatch[1], 10);
          return { kind: "mirror", timeoutMin };
        }
      }
      return { kind: "mirror" };
    }
    case "/unlock":
    case "/release":
      return { kind: "unlock" };
    case "/renew":
    case "/renew-lock":
      return { kind: "renew" };
    case "/export": {
      // Parse optional format parameter: /export markdown. "pdf" was never
      // implemented — it falls back to the markdown export instead of
      // replying "not supported".
      if (arg === "markdown" || arg === "md" || arg === "pdf") {
        return { kind: "export", format: "markdown" };
      }
      return { kind: "export" };
    }
    case "/ps":
    case "/append":
      return { kind: "ps", text: arg ?? "" };
    case "/remind":
    case "/remindme":
    case "/alert":
      return { kind: "remind", text: arg ?? "" };
    case "/send":
    case "/file":
      return { kind: "send", path: arg ?? "" };
    case "/broadcast":
    case "/announce":
      return { kind: "broadcast", text: arg ?? "" };
    case "/invite":
    case "/invite-admin": {
      if (arg === undefined || arg === "") return { kind: "invite", admin: head === "/invite-admin" };
      const raw = /^\d+$/.test(arg) ? Number(arg) : Number.NaN;
      return Number.isSafeInteger(raw) && raw > 0
        ? { kind: "invite", admin: head === "/invite-admin", minutes: raw }
        : { kind: "invite", admin: head === "/invite-admin", invalid: true };
    }
    case "/join":
      return { kind: "join", code: arg ?? "" };
    case "/members":
    case "/member":
      return { kind: "members" };
    case "/kick":
      return { kind: "kick", userKey: arg ?? "" };
    case "/role": {
      const space = (arg ?? "").indexOf(" ");
      const userKey = space === -1 ? (arg ?? "").trim() : (arg ?? "").slice(0, space).trim();
      const role = space === -1 ? "" : (arg ?? "").slice(space + 1).trim();
      return { kind: "role", userKey, role };
    }
    case "/usage": {
      if (arg === undefined || arg === "") return { kind: "usage" };
      const days = /^\d+$/.test(arg) ? Number(arg) : Number.NaN;
      return Number.isSafeInteger(days) ? { kind: "usage", days } : { kind: "usage", invalid: true };
    }
    case "/quota":
      return { kind: "quota", arg: arg ?? "" };
    case "/doctor":
      return { kind: "doctor" };
    case "/help":
    case "/start":
      return { kind: "help" };
    default:
      return { kind: "message", text };
  }
}

export function helpText(t: Messages): string {
  return [
    t.helpHeader,
    "- `/menu` " + t.helpMenu,
    "- `/settings`（`/set`）" + t.helpSettings,
    "- `/status` " + t.helpStatus,
    "- `/task` " + t.helpTask,
    "- `/chat`（`/session`）" + t.helpChat,
    "- `/dir` " + t.helpDir,
    "- `/workspace <absolute path>` " + t.helpWorkspace,
    "- `/plugins` " + t.helpPlugins,
    "- `/compact` " + t.helpCompact,
    "- `/history [count]` " + t.helpHistory,
    "- `/goals` " + t.helpGoals,
    "- `/schedule` " + t.helpSchedule,
    "- `/model` " + t.helpModel,
    "- `/notify` " + t.helpNotify,
    "- `/progress` " + t.helpProgress,
    "- `/autocompact` " + t.helpAutocompact,
    "- `/workspaces` " + t.helpWorkspaces,
    "- `/mirror [--timeout N]` " + t.helpMirror,
    "- `/unlock` " + t.helpUnlock,
    "- `/renew` " + t.helpRenew,
    "- `/export [markdown]` " + t.helpExport,
    "- `/ps <note>` " + t.helpPs,
    "- `/remind <time> <text>` " + t.helpRemind,
    "- `/send <path>` " + t.helpSend,
    "- `/broadcast <text>` " + t.helpBroadcast,
    "- `/invite [minutes]` " + t.helpInvite,
    "- `/invite-admin [minutes]` " + t.helpInviteAdmin,
    "- `/join <code>` " + t.helpJoin,
    "- `/members` " + t.helpMembers,
    "- `/kick <user>` " + t.helpKick,
    "- `/role <user> <admin|member>` " + t.helpRole,
    "- `/usage [days]` " + t.helpUsage,
    "- `/quota [user] [limit|off]` " + t.helpQuota,
    "- `/doctor` " + t.helpDoctor,
    "- `/new` " + t.helpNew,
    "- `/clear` " + t.helpClear,
    "- `/stop` " + t.helpStop,
    "- " + t.helpOther,
  ].join("\n");
}
