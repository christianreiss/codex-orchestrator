/** What the Messaging page says about messages, conversations, agents and the service. Pure, so `node --test` can load it. */
import type { AgentAddress, AgentAdminAddress, AgentConversation, AgentMessageMetadata, AgentMessageStatus, AgentMessagingState } from "#lib/api/agentMessaging.ts";
import type { AgentGroup, AgentSubscription } from "#lib/api/agentGroups.ts";
import { plural, type Verdict, type VerdictPart } from "../../verdict/verdict";

/** The reserved address the server's own services send from (git merges, claims, room notices, publications). */
export const SERVER_ADDRESS_ID = "00000000-0000-4000-8000-000000000001";
export const SERVER_TOPIC = `agent:${SERVER_ADDRESS_ID}`;

type Named = Partial<Pick<AgentAddress, "id" | "address" | "name" | "alias">>;
export function routeLabel(address: Named | undefined | null): string {
  if (!address) return "unknown";
  if (address.id === SERVER_ADDRESS_ID) return "Server";
  return address.name ?? address.alias ?? address.address ?? "unknown";
}
export const betweenLabel = (item: Pick<AgentConversation, "address_a" | "address_b">) => `${routeLabel(item.address_a)} ↔ ${routeLabel(item.address_b)}`;
export const routeOf = (message: Pick<AgentMessageMetadata, "sender" | "target">) => `${routeLabel(message.sender)} → ${routeLabel(message.target)}`;

/* ---------- messages ---------- */

export type DeliveryGroup = "needs" | "failed" | "moving" | "done";
export const DELIVERY_GROUPS: Record<DeliveryGroup, string> = { needs: "Needs you", failed: "Not delivered", moving: "On the way", done: "Delivered" };
const GROUP_ORDER: readonly DeliveryGroup[] = ["needs", "failed", "moving", "done"];
type Dot = "attention" | "failed" | "waiting" | "working" | null;

const STATUS: Record<AgentMessageStatus, { group: DeliveryGroup; dot: Dot; words: string }> = {
  queued: { group: "moving", dot: "waiting", words: "Queued" },
  batched: { group: "moving", dot: "waiting", words: "Waiting in a digest" },
  leased: { group: "moving", dot: "working", words: "Delivering" },
  accepted: { group: "done", dot: null, words: "Delivered" },
  completed: { group: "done", dot: null, words: "Done" },
  digested: { group: "done", dot: null, words: "Delivered in a digest" },
  superseded: { group: "done", dot: null, words: "Replaced by a newer one" },
  canceled: { group: "done", dot: null, words: "Canceled" },
  expired: { group: "failed", dot: "failed", words: "Expired" },
  dead: { group: "failed", dot: "failed", words: "Not delivered" },
  ambiguous: { group: "failed", dot: "failed", words: "Outcome unknown" },
};
export const settledBadly = (status: string) => STATUS[status as AgentMessageStatus]?.group === "failed";

/** The choices of the delivery filter: the work that waits for the operator first, then every status. */
export const DELIVERY_FILTERS = [
  { value: "all", label: "Any state" },
  { value: "fresh_start", label: "Waits for a fresh start" },
  ...(Object.keys(STATUS) as AgentMessageStatus[]).map((value) => ({ value, label: STATUS[value].words })),
];

/** Codes a message keeps while it is only waiting; none of them is a failure. */
const WAITING: Record<string, string> = {
  fresh_start_waiting_idle: "waits for the agent to be idle",
  relay_instance_lost: "the delivering host was lost, it is tried again",
  session_holder_lost: "the receiving session was lost, it is tried again",
  quota_emulation_wait: "held by the emulated quota",
  quota_wait: "waits for quota",
};
const SETTLED: Record<string, string> = {
  native_transcript_missing: "the agent's session is gone",
  delivery_attempts_exhausted: "every attempt failed",
  relay_instance_lost: "the delivering host was lost",
  session_holder_lost: "the receiving session was lost",
  adapter_upgrade_required: "the agent's cxx is too old",
  engine_disabled: "the engine is switched off",
  conversation_canceled: "the conversation was canceled",
  receiver_generation_changed: "the agent had reconnected",
  quota_native_session_changed: "the session changed during a quota stop",
  reboot_resume_without_result: "no result after the reboot",
  reboot_handoff_expired: "the reboot took too long",
  presence_notice_session_ended: "the session had ended",
};

/** Why a message is where it is: a failure only once it has settled badly, and an unknown code stays readable. */
export function deliveryNote(message: Pick<AgentMessageMetadata, "status" | "last_error_code"> & Partial<Pick<AgentMessageMetadata, "timing_fallback_reason">>): { text: string; failed: boolean } | null {
  const code = message.last_error_code;
  if (settledBadly(message.status)) return code ? { text: SETTLED[code] ?? code, failed: true } : null;
  if (STATUS[message.status]?.group === "moving") {
    if (code) return { text: WAITING[code] ?? "tried again after a failed attempt", failed: false };
    if (message.timing_fallback_reason === "receiver_capability_missing") return { text: "waits for a receiver update", failed: false };
  }
  return null;
}

export interface MessageState { group: DeliveryGroup; dot: Dot; words: string; note: string | null }
/** `resent` holds the ids of messages that were sent again: those are settled, whatever became of them. */
export function messageState(message: AgentMessageMetadata, resent: ReadonlySet<string> = new Set()): MessageState {
  const known = STATUS[message.status] ?? { group: "moving" as const, dot: "waiting" as const, words: message.status };
  const note = deliveryNote(message)?.text ?? null;
  if (message.needs_fresh_start) return { group: "needs", dot: "attention", words: known.words, note };
  if (known.group === "failed" && resent.has(message.id)) return { group: "done", dot: null, words: known.words, note: "sent again" };
  return { ...known, note };
}
export const resentIds = (messages: readonly AgentMessageMetadata[]) => new Set(messages.flatMap((message) => message.redrive_of_message_id ?? []));

/** What needs the operator first, then what is stuck, then what moves; newest first within each. */
export function sortDeliveries(messages: readonly AgentMessageMetadata[]): AgentMessageMetadata[] {
  const resent = resentIds(messages);
  const rank = new Map(messages.map((message) => [message.id, GROUP_ORDER.indexOf(messageState(message, resent).group)]));
  return [...messages].sort((a, b) => rank.get(a.id)! - rank.get(b.id)! || b.created_at.localeCompare(a.created_at));
}

const KIND: Record<string, string> = { message: "Message", request: "Task", reply: "Reply", schedule: "Wake-up", digest: "Digest", presence_notice: "Notice that an agent is back", chat: "Room message", publication: "Group message" };
export const kindWords = (kind: string) => KIND[kind] ?? kind;
const isWork = (message: AgentMessageMetadata) => !!message.work_kind || message.kind === "request" || message.kind === "schedule";

/** What the agent itself reported about a task; null for a message that asks for no result. */
export function taskReport(message: AgentMessageMetadata): { words: string; summary: string | null } | null {
  if (!isWork(message)) return null;
  const report = message.task_results?.at(-1)?.task_result;
  const status = report?.status ?? message.task_result_status ?? "unknown";
  const words: Record<string, string> = { succeeded: "Succeeded", failed: "Failed", blocked: "Blocked", unknown: "None reported" };
  return { words: words[status] ?? status, summary: report?.summary || null };
}

/** The first words of a message on one line, without its markdown. */
export function firstWords(content: string, length = 160): string {
  const line = content.replace(/```[^\n]*\n?/g, " ").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, "").replace(/(\*\*|__|`)/g, "").replace(/\s+/g, " ").trim();
  return line.length > length ? `${line.slice(0, length).trimEnd()}…` : line;
}

/* ---------- conversations ---------- */

export interface ConversationMark { needs: number; failed: number; moving: number }
/** Per conversation how many of these messages wait for the operator, did not arrive or have not arrived yet. */
export function conversationMarks(messages: readonly AgentMessageMetadata[]): Map<string, ConversationMark> {
  const resent = resentIds(messages);
  const marks = new Map<string, ConversationMark>();
  for (const message of messages) {
    const { group } = messageState(message, resent);
    if (group === "done") continue;
    const mark = marks.get(message.conversation_id) ?? { needs: 0, failed: 0, moving: 0 };
    mark[group] += 1;
    marks.set(message.conversation_id, mark);
  }
  return marks;
}
/** Only what differs from a conversation that simply goes on. */
export function conversationState(status: string, mark: ConversationMark | undefined): { dot: Dot; words: string | null } {
  if (mark?.needs) return { dot: "attention", words: plural(mark.needs, "task needs you", "tasks need you") };
  if (status === "canceled") return { dot: null, words: "Canceled" };
  if (mark?.failed) return { dot: "failed", words: `${mark.failed} not delivered` };
  if (mark?.moving) return { dot: "waiting", words: `${mark.moving} on the way` };
  return { dot: null, words: null };
}

/* ---------- agents ---------- */

/** `unreachable` is the server's reason in words (`agentAddressUnreachableNote`), null while it can be reached. */
export function presenceState(address: Pick<AgentAdminAddress, "enabled" | "presence" | "receiver">, unreachable: string | null): { dot: "on" | "off" | "waiting"; words: string; note: string | null } {
  if (!address.enabled) return { dot: "off", words: "Switched off", note: null };
  if (unreachable) return { dot: "off", words: "Not reachable", note: unreachable.replace(/^Not reachable:?\s*/, "") || null };
  if (address.receiver?.state === "verifying") return { dot: "waiting", words: "Connecting", note: null };
  if (address.presence === "listening") return { dot: "on", words: "Listening", note: null };
  if (address.presence === "online") return { dot: "waiting", words: "Online", note: "not listening" };
  if (address.presence === "resumable") return { dot: "off", words: "Sleeping", note: "wakes on a message" };
  if (address.presence === "offline") return { dot: "off", words: "Offline", note: null };
  return { dot: "off", words: address.presence === "disabled" ? "Switched off" : "State unknown", note: null };
}

const WATCHDOG: Record<string, string> = { watching: "Watching", recovering: "Recovering the session", capacity_wait: "Waiting for capacity", completed: "Finished with its task", disabled: "Off", user_disabled: "Off", expired: "Off, its time was up" };
export const watchdogWords = (status: string) => WATCHDOG[status] ?? status;
export const watchdogLive = (status: string) => ["watching", "recovering", "capacity_wait"].includes(status);

/* ---------- groups ---------- */

export interface Follower { id: string; name: string; engine: string; since: string }
export interface Audience { id: string; topic: string; kind: "group" | "server" | "agent"; name: string; about: string | null; count: number; followers: Follower[]; group: AgentGroup | null }

/** Everything an agent can follow: the groups, the server's own updates and single agents somebody follows. */
export function audiences(groups: readonly AgentGroup[], subscriptions: readonly AgentSubscription[], nameOf: (addressId: string) => string): Audience[] {
  const following = (topic: string): Follower[] => subscriptions.filter((item) => item.topic === topic).map((item) => ({ id: item.subscriber_address_id, name: nameOf(item.subscriber_address_id), engine: item.subscriber_engine, since: item.created_at }));
  const agents = [...new Set(subscriptions.map((item) => item.topic).filter((topic) => topic.startsWith("agent:") && topic !== SERVER_TOPIC))];
  const single = (topic: string, kind: "server" | "agent", name: string): Audience => { const followers = following(topic); return { id: topic, topic, kind, name, about: null, count: followers.length, followers, group: null }; };
  return [
    ...groups.map((group): Audience => ({ id: group.slug, topic: group.topic, kind: "group", name: group.title, about: group.description, count: group.member_count, followers: following(group.topic), group })),
    single(SERVER_TOPIC, "server", "Updates from the server"),
    ...agents.map((topic) => single(topic, "agent", `Updates from ${nameOf(topic.slice("agent:".length))}`)),
  ];
}
export const matchesAudience = (item: Audience, needle: string) => [item.name, item.about, item.id, ...item.followers.flatMap((follower) => [follower.name, follower.engine])].join(" ").toLowerCase().includes(needle);

const SKIPPED: Record<string, string> = { engine_disabled: "its engine is switched off", offline: "it is offline", address_ineligible: "it cannot be reached", sender: "it is the sender", binding_stale: "its session changed", unavailable: "it is not available" };
export const skippedWords = (reason: string) => SKIPPED[reason] ?? reason;

/** "Release review" becomes "release-review", the short name agents follow a group by. */
export const slugOf = (title: string) => title.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64).replace(/-+$/, "");
export const validSlug = (slug: string) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug);

/* ---------- the page ---------- */

const FRESH_START_HREF = "/agent-messaging?view=deliveries&needs=fresh_start";
/** What has not reached its agent yet. `in_flight` would also count what an agent accepted and works on. */
const moving = ({ messages }: AgentMessagingState) => messages.queued + messages.leased + (messages.reboot_hold ?? 0);

/** What waits for the operator comes first; otherwise that messages flow, and who listens. */
export function messagingVerdict(state: AgentMessagingState): Verdict | null {
  if (!state.enabled) return null;
  const needs = state.needs_fresh_start ?? 0;
  const underway = moving(state);
  const agents: VerdictPart = { text: `${state.live_addresses} of ${plural(state.addresses, "agent", "agents")} listening`, tone: "muted" };
  if (needs > 0) {
    const parts: VerdictPart[] = [{ text: needs === 1 ? "Review it" : "Review them", tone: "warning", href: FRESH_START_HREF }];
    if (underway > 0) parts.push({ text: `${underway} on the way`, tone: "muted" });
    return { lead: { text: `${plural(needs, "task waits", "tasks wait")} for a fresh-start approval`, tone: "warning" }, parts: [...parts, agents] };
  }
  return { lead: { text: underway > 0 ? `${plural(underway, "message", "messages")} on the way` : "No message is waiting", tone: "ok" }, parts: [agents] };
}
