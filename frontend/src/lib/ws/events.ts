/**
 * WebSocket event → svelte-query invalidation map.
 *
 * Single source of truth for which query keys get invalidated by which
 * WS event types. Consolidated after Phase 2 feature merges.
 *
 * `api/test/unit/ws/event-invalidation-coverage.test.ts` reads this map and
 * fails when the API publishes an event type that has no entry here;
 * `api/test/unit/routes/ws-invalidation-key-liveness.test.ts` fails when an
 * entry names a query key root nothing under `frontend/src` queries.
 */
import type { QueryClient, QueryKey } from "@tanstack/svelte-query";
import type { Readable } from "svelte/store";
import { toast } from "svelte-sonner";
import type { WsEvent } from "./client";
import { reduceImport, type ImportProgressEvent, type ImportRun } from "#lib/components/board/import-progress.ts";

/** The running board import or preview, fed by `board.import.progress` (BoardSettings reads it). Outside the `board` root, so no invalidation of the board ever refetches it away. */
export const BOARD_IMPORT_PROGRESS_KEY = ["board-import-progress"] as const;

export type WsInvalidationMap = Record<string, QueryKey[]>;

/** Refresh effective session rights at stream boundaries and after authorization changes. */
export function sessionMayHaveChanged(event: WsEvent): boolean {
  if (["transport.connected", "transport.resync", "user.updated", "user.deleted", "admin.user.wipe"].includes(event.type)) return true;
  if (event.type !== "control_state.changed") return false;
  const change = event.payload as { tables?: unknown; authorization_mode_changed?: boolean } | null;
  if (!Array.isArray(change?.tables)) return true;
  return change.tables.includes("adminUsers") || change.tables.includes("adminSessions")
    || (change.tables.includes("versions") && change.authorization_mode_changed !== false);
}

/**
 * Every table the owner keeps in memory, and the events whose queries show it.
 * `api/test/unit/ws/owned-table-invalidation-coverage.test.ts` fails when a table is
 * missing here or an event has no entry in DEFAULT_INVALIDATIONS.
 */
export const OWNED_TABLE_EVENTS: Record<string, readonly string[]> = {
  // Nothing in the console shows these.
  controlPlaneOutbox: [],
  authSeedTokens: [],
  mcpSessionTokens: [],
  schemaMigrations: [],
  adminWebauthnChallenges: [],
  // Hosts
  hosts: ["host.updated"],
  hostAuthDigests: ["host.updated"],
  hostAuthStates: ["host.updated"],
  hostUsers: ["host.updated"],
  engineDestroyHosts: ["host.updated", "engine.state.changed"],
  installTokens: ["host.created"],
  hostSpawns: ["host.spawn.state_changed"],
  insecureAuthRequests: ["host.updated", "settings.changed"],
  insecureDomainAllows: ["host.updated", "settings.changed"],
  insecureAgentGrants: ["host.updated", "settings.changed"],
  // Accounts, quota and sign-in
  authPayloads: ["accounts.updated"],
  authCanonicalHeads: ["accounts.updated"],
  providerAccounts: ["accounts.updated"],
  providerAccountSessions: ["accounts.updated"],
  providerBankedResets: ["accounts.updated"],
  quotaEmulationStates: ["accounts.updated"],
  grokAuthRefreshState: ["accounts.updated"],
  kimiAuthRefreshState: ["accounts.updated"],
  chatgptUsageSnapshots: ["accounts.updated"],
  claudeUsageSnapshots: ["accounts.updated"],
  grokUsageSnapshots: ["accounts.updated"],
  kimiUsageSnapshots: ["accounts.updated"],
  agentQuotaStops: ["quota.stops.changed"],
  // Console users
  adminUsers: ["user.updated"],
  adminSessions: ["user.updated"],
  adminPasswordResets: ["user.updated"],
  adminPasskeys: ["user.updated", "passkey.registered"],
  // Library and settings
  skills: ["skill.updated"],
  skillFiles: ["skill.updated"],
  secrets: ["secret.updated"],
  claudeArtifacts: ["claude_artifact.updated"],
  agentsDocuments: ["agents.stored"],
  agentsDocumentState: ["agents.stored"],
  agentPolicyProfiles: ["agents.stored"],
  agentPolicyProfileAssignments: ["agents.stored"],
  mcpMemories: ["memory.changed"],
  sharedMemories: ["memory.changed"],
  clientConfigDocuments: ["settings.changed"],
  versions: ["settings.changed"],
  openaiApiKeys: ["apikey.updated"],
  apiKeyRequests: ["api_key_request.changed"],
  providerApiKeys: ["provider_key.changed"],
  wrapperSigningKeys: ["version.wrapper_rollout"],
  connectorRecords: ["connector.changed"],
  // Projects
  coordProjects: ["project.changed"],
  coordProjectNotes: ["project.changed"],
  coordProjectTodos: ["project.changed"],
  coordProjectFiles: ["project.changed"],
  coordProjectFeedback: ["project.changed"],
  coordProjectMemories: ["project.changed"],
  coordProjectChangelog: ["project.changed"],
  coordProjectBoards: ["project.changed"],
  coordProjectBoardColumns: ["project.changed"],
  coordProjectCards: ["project.changed"],
  coordProjectCardDeps: ["project.changed"],
  boardBoards: ["project.changed"],
  boardColumns: ["project.changed"],
  boardCards: ["project.changed"],
  boardCardDeps: ["project.changed"],
  boardLabels: ["project.changed"],
  boardLeases: ["project.changed"],
  boardEvidence: ["project.changed"],
  boardComments: ["project.changed"],
  boardQuestions: ["project.changed"],
  boardQuestionRecipients: ["project.changed"],
  boardQuestionMessages: ["project.changed"],
  boardMessageReads: ["project.changed"],
  boardAnswerHandling: ["project.changed"],
  boardImports: ["project.changed"],
  boardExports: ["project.changed"],
  // Sessions. Host presence is connection state without an event of its own, and it changes
  // when a session starts or ends, so only the session row refreshes hosts.
  agentSessions: ["agent_portal.sessions.changed"],
  sessionHousekeepingReservations: ["agent_portal.sessions.changed"],
  agentRebootHandoffs: ["agent_portal.sessions.changed"],
  agentNativeControls: ["agent_session.native_stop"],
  agentPrompts: ["agent_portal.session.force_closed"],
  agentMessages: ["agent_portal.session.force_closed"],
  agentChatAttachments: ["agent_chat.attachment.changed", "agent_portal.session.force_closed"],
  agentChatNotices: ["agent_portal.session.force_closed"],
  // Daemons
  hostDaemons: ["host.daemon.changed"],
  hostDaemonSessions: ["host.daemon.changed"],
  hostDaemonOperations: ["host.daemon.changed"],
  hostDaemonPortalBindings: ["host.daemon.changed"],
  advisorSessions: ["host.daemon.changed"],
  advisorTurns: ["host.daemon.changed"],
  // Messaging and schedules
  agentNamePool: ["agent_messaging.queue.changed", "schedules.changed"],
  agentNameLeases: ["agent_messaging.queue.changed", "schedules.changed"],
  agentBusAddresses: ["agent_messaging.queue.changed", "schedules.changed"],
  agentBusGroups: ["agent_messaging.queue.changed", "schedules.changed"],
  agentBusSubscriptions: ["agent_messaging.queue.changed", "schedules.changed"],
  agentBusPublications: ["agent_messaging.queue.changed", "schedules.changed"],
  agentBusConversations: ["agent_messaging.queue.changed", "schedules.changed"],
  agentBusConferences: ["agent_messaging.queue.changed", "schedules.changed"],
  agentBusConferenceMembers: ["agent_messaging.queue.changed", "schedules.changed"],
  agentBusMessages: ["agent_messaging.queue.changed", "schedules.changed"],
  agentBusRelays: ["agent_messaging.queue.changed", "schedules.changed"],
  agentTaskResults: ["agent_messaging.queue.changed", "schedules.changed"],
  agentFreshStartGrants: ["agent_messaging.queue.changed", "schedules.changed"],
  agentSchedules: ["schedules.changed", "watchdogs.changed"],
  agentScheduleRuns: ["schedules.changed", "watchdogs.changed"],
  agentWatchdogs: ["schedules.changed", "watchdogs.changed"],
  agentWorkStates: ["supervisor.changed"],
  agentWorkDependencies: ["supervisor.changed"],
  // Coordination
  agentScopes: ["agent_coordination.changed", "agent_room_chat.changed"],
  agentScopeBindings: ["agent_coordination.changed", "agent_room_chat.changed"],
  agentScopeMembers: ["agent_coordination.changed", "agent_room_chat.changed"],
  agentScopeEvents: ["agent_coordination.changed", "agent_room_chat.changed"],
  agentResourceClaims: ["agent_coordination.changed", "agent_room_chat.changed"],
  agentRoomEvents: ["agent_coordination.changed", "agent_room_chat.changed"],
  agentRoomReads: ["agent_coordination.changed", "agent_room_chat.changed"],
  agentRoomOperations: ["agent_coordination.changed", "agent_room_chat.changed"],
  agentRoomDeliveries: ["agent_coordination.changed", "agent_room_chat.changed"],
  gitClones: ["git_director.changed"],
  gitWorktrees: ["git_director.changed"],
  gitMergeRequests: ["git_director.changed"],
  agentTransfers: ["transfers.changed"],
  workflows: ["workflow.run.changed", "workflow.changed"],
  workflowVersions: ["workflow.run.changed", "workflow.changed"],
  workflowRuns: ["workflow.run.changed", "workflow.changed"],
  workflowRunMembers: ["workflow.run.changed", "workflow.changed"],
  workflowRunInvitations: ["workflow.run.changed", "workflow.changed"],
  workflowRunTasks: ["workflow.run.changed", "workflow.changed"],
  workflowTaskAttempts: ["workflow.run.changed", "workflow.changed"],
  workflowRunEvents: ["workflow.run.changed", "workflow.changed"],
  workflowRunEvaluations: ["workflow.run.changed", "workflow.changed"],
  // Companion, Chatty and feedback
  companionPairings: ["companion.devices.changed"],
  companionDevices: ["companion.devices.changed"],
  companionReads: ["companion.devices.changed"],
  companionFollows: ["companion.devices.changed"],
  companionDaemonFollows: ["companion.devices.changed"],
  companionRoomPrefs: ["companion.devices.changed"],
  companionNotifications: ["companion.devices.changed"],
  chattySessions: ["chatty.changed"],
  chattyConversations: ["chatty.changed"],
  chattyRuns: ["chatty.changed"],
  chattyActions: ["chatty.changed"],
  chatConversations: ["chat.changed"],
  chatRuns: ["chat.changed"],
  chatFiles: ["chat.changed"],
  chatMemories: ["chat.changed"],
  chatUserSettings: ["chat.changed"],
  chatPeers: ["chat.changed"],
  chatThreads: ["chat.changed"],
  chatArrivals: ["chat.changed"],
  chatActions: ["chat.changed"],
  chatDocuments: ["chat.changed"],
  chatProjects: ["chat.changed"],
  chatTasks: ["chat.changed"],
  chatPush: [],
  feedbackItems: ["feedback.changed"],
  feedbackPipeline: ["feedback.changed"],
  // Plans (card #2)
  plans: ["plan.changed", "plans.changed"],
  planSteps: ["plan.changed", "plans.changed"],
  planHandoffs: ["plan.changed", "plans.changed"],
  planComplaints: ["plan.changed", "plans.changed"],
  planDecisions: ["plan.changed", "plans.changed"],
  planLedgerEntries: ["plan.changed", "plans.changed"],
};

/** An unknown table refreshes every active query instead of leaving it stale. */
export function ownerStateInvalidations(payload: unknown): QueryKey[] {
  const tables = (payload as { tables?: unknown } | null)?.tables;
  if (!Array.isArray(tables) || tables.some((name) => typeof name !== "string")) return [[]];
  const keys: QueryKey[] = [];
  for (const name of tables as string[]) {
    if (!Object.hasOwn(OWNED_TABLE_EVENTS, name)) return [[]];
    for (const event of OWNED_TABLE_EVENTS[name]) keys.push(...(DEFAULT_INVALIDATIONS[event] ?? [[]]));
  }
  return keys;
}

/** Default invalidation map. */
export const DEFAULT_INVALIDATIONS: WsInvalidationMap = {
  "control_state.changed": [[]],
  "auth.canonical": [["accounts"]],
  "auth.invalidated": [["accounts"]],
  "communicator.updated": [["communicators"], ["topology"]],
  "communicator.disconnected": [["communicators"], ["topology"]],
  "communicator.terminated": [["communicators"], ["topology"]],
  'feedback.changed': [['feedback'], ['agents']],
  "chatty.settings": [["chatty"]],
  "chatty.changed": [["chatty"]],
  "chat.changed": [["chat"]],
  "chat.module": [["chat"]],
  "chat.action": [["chat"]],
 "host.daemon.changed": [["host-daemons"], ["daemon-sessions"], ["topology"], ["advisor"]],
 "host.daemon.configured": [["host-daemons"]],
 "host.daemon.start_requested": [["host-daemons"], ["daemon-sessions"]],
 "host.daemon.stop_requested": [["host-daemons"], ["daemon-sessions"], ["topology"]],
  // A reconnect has no durable WS replay; resample retained client snapshots.
  "workflow.changed": [["workflows"], ["workflow-runs"]],
  "workflow.run.changed": [["workflow-runs"], ["agent-messaging"]],
  "workflow.state.changed": [["workflows"], ["workflow-runs"]],
  "transport.connected": [[]],
  "transport.resync": [[]],
  "agent_chat.attachment.changed": [["chat-attachments"]],
  // Workflow runs report whether their coordinator is attached (D-20).
  "agent_portal.sessions.changed": [["agent-sessions"], ["topology"], ["hosts"], ["workflow-runs"]],
  "agent_session.native_stop": [["agent-sessions"], ["topology"], ["native-stop"]],
  // Hosts + overview dashboard counters
  // `setup` too: the checklist counts registered and synced hosts, and the
  // installer-progress view in the wizard reads both.
  "version.wrapper_rollout": [["wrapper-rollout"], ["topology"]],
  "version.wrapper_rollout_advanced": [["wrapper-rollout"], ["topology"]],
  "host.updated": [["hosts"], ["overview"], ["agent-messaging"], ["setup"], ["host-daemons"], ["topology"]],
  "host.created": [["hosts"], ["overview"], ["setup"]],
  "host.deleted": [["hosts"], ["overview"], ["agent-messaging"]],
  "host.pruned": [["hosts"], ["overview"], ["agent-messaging"]],
  // The cxx of a host reported a phase of its self-update: the host detail and list carry it.
  "host.cxx_update": [["hosts"]],

  // Users
  "user.updated": [["users"]],
  "user.created": [["users"]],
  "user.deleted": [["users"]],
  // Bulk delete of every admin user except the actor.
  "admin.user.wipe": [["users"]],

  // Projects (both list and project-scoped detail; per-project keys handled in wireWsToQueryClient)
  // Board tables (OWNED_TABLE_EVENTS) arrive as project.changed: it refreshes the board views
  // and the questions inbox with its badges and the questions row of the Overview (lib/api/board.ts keys).
  "project.changed": [["projects"], ["board"], ["board-inbox"]],
  // A project of Iris Chat can keep its files in one of these ("chat" keys).
  "project.updated": [["projects"]],
  "project.created": [["projects"]],
  "project.deleted": [["projects"], ["chat", "projects"], ["chat", "project"]],
  "project.note.created": [["projects"]],
  "project.note.updated": [["projects"]],
  "project.note.deleted": [["projects"]],
  "project.changelog.created": [["projects"]],
  "project.changelog.updated": [["projects"]],
  "project.changelog.deleted": [["projects"]],
  "project.todo.created": [["projects"]],
  "project.todo.updated": [["projects"]],
  "project.file.upserted": [["projects"], ["chat", "projects"], ["chat", "project"]],
  "project.file.updated": [["projects"], ["chat", "projects"], ["chat", "project"]],
  "project.file.deleted": [["projects"], ["chat", "projects"], ["chat", "project"]],
  "project.feedback.created": [["projects"]],
  "project.feedback.updated": [["projects"]],
  "project.slop.changed": [["projects"]],
  "project.archived": [["projects"], ["chat", "projects"], ["chat", "project"]],
  "project.unarchived": [["projects"], ["chat", "projects"], ["chat", "project"]],
  "project_board.module_toggled": [["projects"], ["projects", "board", "state"]],
  // The strict board (card #3): a card, question or inbox changed. The console
  // board and inbox keys arrive with the new board pages.
  "board.card.changed": [["projects"]],
  "board.question.changed": [["projects"]],
  "board.inbox.changed": [["projects"]],
  "slop_jobs.module_toggled": [["projects", "slop", "state"]],
  "project_changelog.module_toggled": [["projects", "changelog-state"]],

  // Authoring (the authoring pages query the bare ["agents"]/["skills"]/["memories"] keys)
  "agents.stored": [["agents"]],
  "skill.updated": [["skills"]],
  "skill.stored": [["skills"]],
  "skill.deleted": [["skills"]],
  "memory.changed": [["memories"]],
  "memory.created": [["memories"]],
  "memory.deleted": [["memories"]],
  "project.memory.created": [["memories"], ["projects"]],
  "project.memory.updated": [["memories"], ["projects"]],
  "project.memory.deleted": [["memories"], ["projects"]],
  "shared_memory.changed": [["memories"]],
  "shared_memory.created": [["memories"]],
  "shared_memory.deleted": [["memories"]],

  // Claude artifacts (subagents / slash-commands / output-styles)
  "claude_artifact.stored": [["subagents"], ["commands"], ["output-styles"]],
  "claude_artifact.updated": [["subagents"], ["commands"], ["output-styles"]],
  "claude_artifact.deleted": [["subagents"], ["commands"], ["output-styles"]],

  // API keys
  "api-key.changed": [
    ["keys", "openai"],
    ["keys", "claude"],
    ["keys", "grok"], ["keys", "kimi"],
  ],
  // An allowed request also issues a key and fills a secret; those have their own events.
  "api_key_request.changed": [["key-requests"]],
  "apikey.created": [
    ["keys", "openai"],
    ["keys", "claude"],
    ["keys", "grok"], ["keys", "kimi"],
  ],
  "apikey.updated": [
    ["keys", "openai"],
    ["keys", "claude"],
    ["keys", "grok"], ["keys", "kimi"],
    // Provider keys count the gateway keys pinned to them.
    ["provider-keys"],
  ],
  "apikey.toggled": [
    ["keys", "openai"],
    ["keys", "claude"],
    ["keys", "grok"], ["keys", "kimi"],
  ],
  "apikey.deleted": [
    ["keys", "openai"],
    ["keys", "claude"],
    ["keys", "grok"], ["keys", "kimi"],
    // Provider keys count the gateway keys pinned to them.
    ["provider-keys"],
  ],
  // Provider API keys (the upstream source). The surfaces table counts usable keys per provider,
  // and a delete clears the pins of APIs and gateway keys on it.
  "provider_key.changed": [["provider-keys"], ["chat", "module"], ["settings", "api-surfaces"], ["keys", "openai"], ["keys", "claude"], ["keys", "grok"], ["keys", "kimi"]],
  // Provider billing orgs: Admin API spend against a monthly credit budget.

  // Fleet secrets. The module card shows a live count, so every mutation
  // refreshes the state key as well as the listing. `secret.revealed` is
  // published with broadcast:false on purpose — a human reading a credential is
  // an audit fact, not a reason to nudge any UI into re-fetching.
  // NB: keep apostrophes and other bare quote characters out of comments in
  // this object. The coverage test scans quote characters at depth 0 to find
  // the keys, so a stray one swallows every entry that follows it.
  "secret.created": [
    ["secrets", "list"],
    ["secrets", "state"],
  ],
  "secret.updated": [
    ["secrets", "list"],
    ["secrets", "state"],
  ],
  "secret.deleted": [
    ["secrets", "list"],
    ["secrets", "state"],
  ],
  "secret.module_toggled": [
    ["secrets", "state"],
    ["secrets", "list"],
  ],

  // Settings (root key triggers hierarchical match on all per-setting keys)
  // Source checks update their state even when the imported catalogue itself
  // is unchanged, so keep the source card live across tabs and worker ticks.
  "companion.devices.changed": [["companion-devices"]],
  "quota.policy.updated": [["settings", "quota-policy"], ["accounts"]],
  // A CVP change opens or closes the Mythos model gate: the picker model-defaults, policy and tier data follow.
  "accounts.updated": [["accounts"], ["accounts", "policy"], ["accounts", "scopes"], ["overview"], ["hosts"], ["settings", "model-defaults"], ["settings", "model-policy"], ["settings", "model-tiers"], ["chat", "status"]],
  // Sessions stopped at a usage limit: the Accounts section and the Needs you row of Overview.
  "quota.stops.changed": [["quota-stops"]],
  "quota.stop.manual": [["quota-stops"]],
  "agent.auth_stopped": [["watchdogs"], ["quota-stops"], ["accounts"]],
  // Console sign-in progress. The payload never carries the URL or the code;
  // the dialog re-reads its own attempt and the Accounts rows their state.
  "accounts.login.updated": [["accounts", "logins"]],
  "quota.pace.updated": [["accounts", "pace"]],
  "host.spawn.state_changed": [["settings", "host-spawn"], ["hosts"]],
  "server_retention.changed": [["settings", "server-retention"]],
  "settings.changed": [["browser"], ["provider-keys"], ["settings", "speech-input"],["projects", "changelog-state"],["supervisor"], ["settings"], ["runner"], ["claude-settings"], ["hosts"], ["skills", "source"], ["chat", "status"], ["chat", "projects"], ["chat", "project"], ["keys", "openai", "state"], ["keys", "claude", "state"], ["keys", "grok", "state"], ["keys", "kimi", "state"]],
  // Fleet engine master switch. Settings covers the switch rows and the
  // exposed API surfaces; hosts, overview, accounts, setup, messaging and the
  // runner card all render per-engine state that the switch suspends.
  "engine.state.changed": [
    ["settings"],
    ["hosts"],
    ["overview"],
    ["accounts"],
    ["setup"],
    ["agent-messaging"],
    ["runner"],
    ["chat", "status"],
  ],

  // Agent portal controls live under Settings.
  "agent_portal.state": [["agent-portal"]],
  // Session lifecycle events refresh snapshots; timeline content streams over SSE.
  "agent_portal.session.force_closed": [["agent-sessions"]],

  // Agent Messaging state, address discovery, relays and delivery lifecycle.
  "schedules.recovery.warning": [["schedules"]],
  "schedules.changed": [["schedules"], ["watchdogs"]],
  "supervisor.changed": [["supervisor"]],
  "watchdogs.changed": [["supervisor"], ["watchdogs"], ["agent-messaging"], ["agent-portal"], ["quota-stops"]],
  "agent_room_chat.changed": [["agent-messaging"]],
  "agent_coordination.changed": [["agent-coordination-state"], ["agent-scopes"], ["topology"], ["agent-messaging"]],
  "agent_messaging.state.changed": [["agent-messaging"]],
  "agent_messaging.address.changed": [["agent-messaging"]],
  "agent_messaging.conversation.changed": [["agent-messaging"]],
  "agent_messaging.conference.changed": [["agent-messaging"]],
  "agent_messaging.groups.changed": [["agent-messaging"]],
  "agent_messaging.subscriptions.changed": [["agent-messaging"]],
  "agent_messaging.message.changed": [["agent-messaging"], ["schedules"]],
  "agent_messaging.relay.changed": [["agent-messaging"]],
  "agent_messaging.queue.changed": [["agent-messaging"]],

  // Git Director
  "git_director.changed": [["git-director"]],
  "git_director.module_toggled": [["git-director"]],
  "git_director.commit_settings_updated": [["settings"], ["agents"]],
  "git_director.decision_forced": [["git-director"]],
  "git_director.worktree_evicted": [["git-director"]],

  // File transfer. The pool listing and the module state are separate queries,
  // so both are invalidated: a toggle changes the state card, an upload changes
  // the table, and a limits change moves the quota meter on the same page.
  "connector.changed": [["connectors"]],
  "external_client.changed": [["external-clients"], ["agents"]],
  "external_client.created": [["external-clients"]],
  "external_client.updated": [["external-clients"], ["agents"]],
  "external_client.key_rotated": [["external-clients"]],
  "external_client.deleted": [["external-clients"], ["agents"]],
  "transfers.changed": [["transfers"]],
  "transfers.module_toggled": [["transfers"]],
  "transfers.limits_changed": [["transfers"]],
  "transfers.deleted": [["transfers"]],

  // Usage / dashboard
  // Also carries the fleet-window open/close, which restamps or clears every
  // insecure host row -- so the hosts list has to refresh, not just the summary.
  "insecure.approval.changed": [["host-daemons"],
    ["overview"],
    ["overview", "insecure-approvals"],
    ["insecure-approvals"],
    ["hosts"],
    ["hosts", "insecure"],
  ],

  // Account
  "passkey.registered": [["passkeys"]],
  "passkey.deleted": [["passkeys"]],

  // Hosts: insecure window state
  "insecure.requested": [
    ["overview"],
    ["overview", "insecure-approvals"],
    ["insecure-approvals"],
    ["hosts", "insecure"],
  ],
  "insecure.approved": [
    ["overview"],
    ["overview", "insecure-approvals"],
    ["insecure-approvals"],
    ["hosts"],
    ["hosts", "insecure"],
  ],
  "insecure.denied": [
    ["overview"],
    ["overview", "insecure-approvals"],
    ["insecure-approvals"],
  ],
  "insecure.domain.allowed": [
    ["overview"],
    ["overview", "insecure-approvals"],
    ["insecure-approvals"],
    ["hosts"],
    ["hosts", "insecure"],
  ],
  "insecure.domain.revoked": [["hosts"], ["hosts", "insecure"]],
  // Plans (card #2): the detail of one plan, and list membership.
  "plan.changed": [["plans"], ["plan"]],
  "plans.changed": [["plans"]],
  "browser.changed": [["browser"]],
  "calls.module": [["calls"]],
  "calls.ended": [["calls"]],
};

/**
 * A change that is audited adds a row to the activity log, and the log publishes nothing of its own:
 * the events that come with such a change refresh an open Activity page.
 */
const AUDITED_EVENTS = [
  "settings.changed", "engine.state.changed", "host.updated", "host.created", "host.deleted", "host.pruned", "accounts.updated",
  "agents.stored", "skill.updated", "memory.changed", "apikey.updated", "provider_key.changed", "version.wrapper_rollout", "insecure.approval.changed",
] as const;
for (const event of AUDITED_EVENTS) DEFAULT_INVALIDATIONS[event].push(["logs", "events"]);

/** WS event types whose payload contains a `slug` we use to scope invalidation. */
const PROJECT_SCOPED_EVENTS = new Set<string>([
  "project.changed",
  "project.updated",
  "project.created",
  "project.deleted",
  "project.note.created",
  "project.note.updated",
  "project.note.deleted",
  "project.changelog.created",
  "project.changelog.updated",
  "project.changelog.deleted",
  "project.todo.created",
  "project.todo.updated",
  "project.file.upserted",
  "project.file.updated",
  "project.file.deleted",
  "project.feedback.created",
  "project.feedback.updated",
  "project.archived",
  "project.unarchived",
  // Project memories are the long-standing gap here: `project.memory.*` is in
  // DEFAULT_INVALIDATIONS but was never project-scoped, so an agent writing one
  // refreshed the project list and left an open Activity tab stale.
  "project.memory.created",
  "project.memory.updated",
  "project.memory.deleted",
  "project.slop.changed",
]);

function projectDetailSubKey(eventType: string): string | null {
  if (eventType.startsWith("project.note")) return "notes";
  if (eventType.startsWith("project.changelog")) return "changelog";
  if (eventType.startsWith("project.todo")) return "todos";
  if (eventType.startsWith("project.file")) return "files";
  if (eventType.startsWith("project.feedback")) return "feedback";
  if (eventType.startsWith("project.memory")) return "memories";
  if (eventType.startsWith("project.card") || eventType.startsWith("project.board")) return "board";
  if (eventType.startsWith("project.slop")) return "slop";
  return null;
}

function extractProjectSlug(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  const slug = p.slug ?? p.project ?? (p.project_slug as unknown);
  return typeof slug === "string" && slug.length > 0 ? slug : null;
}

interface ToastPayload {
  message: string;
  title: string | null;
  level: "info" | "success" | "warn" | "error";
  timeoutMs: number | null;
}

function extractToastPayload(payload: unknown): ToastPayload | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.message !== "string" || p.message.length === 0) return null;
  const level = p.level === "success" || p.level === "warn" || p.level === "error" ? p.level : "info";
  const title = typeof p.title === "string" && p.title.length > 0 ? p.title : null;
  const timeoutMs = typeof p.timeout_ms === "number" ? p.timeout_ms : null;
  return { message: p.message, title, level, timeoutMs };
}

/** Push a server-initiated `toast` WS event to the sonner Toaster. */
function showServerToast(payload: unknown): void {
  const parsed = extractToastPayload(payload);
  if (!parsed) return;
  // `title` (if present) is a short heading shown as the toast's primary
  // line, with the longer `message` as the description underneath; when no
  // title was sent, `message` alone is the primary line.
  const primary = parsed.title ?? parsed.message;
  const options = {
    description: parsed.title ? parsed.message : undefined,
    duration: parsed.timeoutMs ?? undefined,
  };
  if (parsed.level === "success") toast.success(primary, options);
  else if (parsed.level === "warn") toast.warning(primary, options);
  else if (parsed.level === "error") toast.error(primary, options);
  else toast.info(primary, options);
}

/**
 * Coalescing window for WebSocket-driven invalidations.
 *
 * Fleet traffic publishes bursts (relay heartbeats, communicator and session
 * changes) faster than heavy views such as `/admin/topology` can answer. A
 * plain `invalidateQueries` cancels the in-flight fetch and starts another, so
 * under a steady stream the query never completes while the API computes every
 * aborted request. Keys are therefore collected for a short window, flushed
 * once, and a key whose query is still fetching waits for that fetch instead
 * of aborting it, then gets exactly one trailing refresh.
 */
export const INVALIDATION_COALESCE_MS = 750;

export interface CoalescingInvalidator {
  invalidate(key: QueryKey): void;
  dispose(): void;
}

export function createCoalescingInvalidator(qc: QueryClient, windowMs: number): CoalescingInvalidator {
  const pending = new Map<string, QueryKey>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const schedule = () => {
    if (timer === null && !disposed) timer = setTimeout(flush, windowMs);
  };

  function flush(): void {
    timer = null;
    const keys = [...pending.entries()];
    pending.clear();
    for (const [hash, key] of keys) {
      if (qc.isFetching({ queryKey: key }) > 0) {
        // Let the running fetch finish; refresh once more afterwards.
        pending.set(hash, key);
        continue;
      }
      void qc.invalidateQueries({ queryKey: key }, { cancelRefetch: false });
    }
    if (pending.size > 0) schedule();
  }

  return {
    invalidate(key) {
      if (disposed) return;
      if (windowMs <= 0) {
        void qc.invalidateQueries({ queryKey: key }, { cancelRefetch: false });
        return;
      }
      const includes = (parent: QueryKey, child: QueryKey) => parent.length <= child.length && parent.every((part, index) => JSON.stringify(part) === JSON.stringify(child[index]));
      // A full resnapshot already covers every descendant. Keeping both would
      // issue an unnecessary trailing refresh and race explicit error retries.
      for (const existing of pending.values()) if (includes(existing, key)) return;
      for (const [hash, existing] of pending) if (includes(key, existing)) pending.delete(hash);
      pending.set(JSON.stringify(key), key);
      schedule();
    },
    dispose() {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      pending.clear();
    },
  };
}

/**
 * Subscribe the supplied WebSocket event stream to the query client.
 * Returns an unsubscribe function.
 */
export function wireWsToQueryClient(
  qc: QueryClient,
  events: Readable<WsEvent | null>,
  invalidations: WsInvalidationMap = DEFAULT_INVALIDATIONS,
  coalesceMs: number = INVALIDATION_COALESCE_MS,
): () => void {
  const invalidator = createCoalescingInvalidator(qc, coalesceMs);
  const unsubscribe = events.subscribe((event) => {
    if (!event || !event.type) return;
    if (event.type === "toast") {
      showServerToast(event.payload);
      return;
    }
    // Live progress, not a stale read: folded into the cache where the import's live steps read it.
    if (event.type === "board.import.progress") {
      const progress = event.payload as ImportProgressEvent | null;
      if (progress && typeof progress.step === "string")
        qc.setQueryData<ImportRun | null>(BOARD_IMPORT_PROGRESS_KEY, (run) => reduceImport(run ?? null, progress));
      return;
    }
    const keys = event.type === "control_state.changed" ? ownerStateInvalidations(event.payload) : invalidations[event.type];
    if (keys && keys.length > 0) {
      for (const key of keys) {
        invalidator.invalidate(key);
      }
    }
    if (PROJECT_SCOPED_EVENTS.has(event.type)) {
      const slug = extractProjectSlug(event.payload);
      if (slug) {
        const subKey = projectDetailSubKey(event.type);
        if (subKey) {
          invalidator.invalidate(["project", slug, subKey]);
          invalidator.invalidate(["project", slug, "changes"]);
        } else {
          invalidator.invalidate(["project", slug]);
        }
      }
      invalidator.invalidate(["projects"]);
    }
  });
  return () => {
    unsubscribe();
    invalidator.dispose();
  };
}
