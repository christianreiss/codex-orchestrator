/** What the Browser page says about the browser, its tasks and its installation. Pure, so `node --test` can load it. */
import type { BrowserState, BrowserTask } from "#lib/api/browser.ts";
import type { LiveStep } from "#lib/components/page/live-steps.ts";
import { plural, type Verdict, type VerdictPart } from "#lib/verdict/verdict.ts";

export const INSTALL_COMMAND = "bin/install.sh browser on";

const REASON: Record<string, string> = {
  not_installed: "It is not installed on this server",
  not_running: "It is installed, but not running",
  not_configured: "Its address or token is missing",
  token: "It refused the token",
  token_unreadable: "The stored token cannot be read",
  certificate: "Its certificate is not trusted",
  host_api_missing: "Its address serves no host API (/v1)",
  unreachable: "It does not answer",
};
export const browserReason = (reason: string | null): string => REASON[reason ?? ""] ?? "It does not answer";

/** Not set up yet is a step to take, not a fault. */
export const needsInstall = (state: Pick<BrowserState, "source" | "reachable" | "reason">): boolean =>
  !state.reachable && state.source === "local" && state.reason === "not_installed";

/** Only what the server observed: the token on disk, a socket that is there, an answer. */
export function installSteps(state: Pick<BrowserState, "reachable" | "reason" | "enabled">): LiveStep[] {
  const prepared = state.reachable || state.reason !== "not_installed";
  return [
    { id: "command", label: "Run the command on the server", state: prepared ? "done" : "active", waiting: !prepared },
    { id: "start", label: "The browser starts", state: state.reachable ? "done" : prepared ? "active" : "pending" },
    { id: "enable", label: "Turn it on for your agents", state: state.enabled && state.reachable ? "done" : state.reachable ? "active" : "pending", waiting: state.reachable && !state.enabled },
  ];
}

export function browserVerdict(state: BrowserState, tasks: readonly BrowserTask[] | undefined): Verdict {
  const parts: VerdictPart[] = [];
  if (!state.reachable) {
    const lead: VerdictPart = needsInstall(state) ? { text: "Not installed yet", tone: "muted" } : { text: browserReason(state.reason), tone: state.enabled ? "danger" : "muted" };
    return { lead, parts };
  }
  if (!state.enabled) return { lead: { text: "Off for agents", tone: "muted" }, parts };
  const open = tasks?.filter((task) => task.status === "open");
  const working = open?.filter((task) => task.running).length ?? state.running;
  if (open && open.length > working) parts.push({ text: plural(open.length, "open task", "open tasks"), tone: "muted" });
  return { lead: working ? { text: `${plural(working, "agent", "agents")} working in it`, tone: "ok" } : { text: "Ready", tone: "ok" }, parts };
}

export interface TaskWords { dot: "working" | "on" | "off"; words: string }
export function taskState(task: Pick<BrowserTask, "status" | "running" | "tabs">): TaskWords {
  if (task.status === "closed") return { dot: "off", words: "Closed" };
  if (task.running) return { dot: "working", words: "Working" };
  return task.tabs.length ? { dot: "on", words: "Open" } : { dot: "off", words: "No open tab" };
}

/** The site a tab shows, short enough for a row. */
export function siteOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

export const taskOwner = (task: Pick<BrowserTask, "agent" | "host">): string =>
  [task.agent, task.host ? `on ${task.host.split(".")[0]}` : null].filter(Boolean).join(" ") || "Unknown agent";
