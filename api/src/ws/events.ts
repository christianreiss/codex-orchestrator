/**
 * Canonical event-type catalog for the admin WebSocket. The frontend's
 * `lib/ws/events.ts` is the consumer; keep these strings in lock-step.
 *
 * `api/test/unit/ws/event-invalidation-coverage.test.ts` enforces both
 * directions: every type published from a `wsPublisher.publish(` site under
 * `api/src` has to appear here, and every entry here has to be either published
 * or routed by the frontend's `DEFAULT_INVALIDATIONS`.
 */
export const WS_EVENT_TYPES = [
  'connector.changed',
  'control_state.changed',
  'server_retention.changed',
  'agent_chat.attachment.changed',
  'communicator.updated',
  'communicator.disconnected',
  'communicator.terminated',
  'agent_session.native_stop',
  'feedback.changed',
  'workflow.changed',
  'workflow.run.changed',
  'workflow.state.changed',
  'host.spawn.state_changed',
  'chatty.settings',
  'chatty.changed',
  // Iris Chat: conversation and user id only, never content.
  'chat.changed',
  'chat.module',
  'chat.action',
  // Built-in browser: state, tasks and takeovers; carries no content.
  'browser.changed',
  // Agents' phone calls: the switch, and that a call is over. Never what was said.
  'calls.module',
  'calls.ended',
  'host.daemon.changed',
  'host.daemon.operation.queued',
  'host.daemon.configured',
  'host.daemon.start_requested',
  'host.daemon.stop_requested',
  'quota.policy.updated',
  'quota.pace.updated',
  'accounts.updated',
  'quota.stops.changed',
  // Notices: a quota stop left manual (no idle delivery), a session stopped on a rejected login.
  'quota.stop.manual',
  'agent.auth_stopped',
  // Console sign-in progress: attempt id, account id and state only.
  'accounts.login.updated',
  'provider.scope.switch',
  'provider.login.wanted',
  'auth.canonical',
  'auth.invalidated',
  'companion.devices.changed',
  // Hosts
  'host.updated',
  // The cxx of a host reported a phase of its self-update (services/cxx-update.ts).
  'host.cxx_update',
  'host.created',
  'host.deleted',
  'host.pruned',
  'host.force_delete_ip_mismatch',

  // Users
  'user.updated',
  'user.created',
  'user.deleted',
  'admin.user.wipe',

  // Projects
  'project.changed',
  'project.updated',
  'project.created',
  'project.deleted',
  'project.note.created',
  'project.note.updated',
  'project.note.deleted',
  'project.changelog.created',
  'project.changelog.updated',
  'project.changelog.deleted',
  'project.todo.created',
  'project.todo.updated',
  'project.file.upserted',
  'project.file.updated',
  'project.file.deleted',
  'project.feedback.created',
  'project.feedback.updated',
  // Slop jobs: one type, routed by the SPA to ["project", slug, "slop"].
  'project.slop.changed',
  'project.archived',
  'project.unarchived',
  'project_board.module_toggled',
  // The strict board (card #3), published after a board write committed
  // (services/board/events.ts), and the live steps of a board import.
  'board.card.changed',
  'board.question.changed',
  'board.inbox.changed',
  'board.import.progress',
  'slop_jobs.module_toggled',
  'project_changelog.module_toggled',
  'project.memory.created',
  'project.memory.updated',
  'project.memory.deleted',

  // Authoring
  'agents.stored',
  'skill.updated',
  'skill.stored',
  'skill.deleted',
  'memory.changed',
  'memory.created',
  'memory.deleted',
  'shared_memory.changed',
  'shared_memory.created',
  'shared_memory.deleted',
  'claude_artifact.stored',
  'claude_artifact.updated',
  'claude_artifact.deleted',

  // API keys
  'api-key.changed',
  'apikey.created',
  'apikey.updated',
  'apikey.toggled',
  'apikey.deleted',
  // An agent asked for an app key, or an operator answered. Payload {id, status}.
  'api_key_request.changed',
  // Provider API keys (gateway upstream source): any create, edit, state,
  // order, verification or background invalidation. Payload {id, provider, action}.
  'provider_key.changed',

  // Fleet secrets. `secret.revealed` is deliberately absent: it is recorded
  // with `broadcast: false`, because a human reading a credential is an audit
  // fact and not a reason to nudge anything into re-fetching.
  'secret.created',
  'secret.updated',
  'secret.deleted',
  'secret.module_toggled',

  // Settings
  'settings.changed',
  // Staged cxx rollout (services/wrapper-rollout.ts). Also re-arms communicator updates.
  'version.wrapper_rollout',
  'version.wrapper_rollout_advanced',
  'engine.state.changed',
  // A cxx release became current; triggers communicator owners' updater.
  'version.wrapper_published',

  // Agent portal
  'agent_portal.state',
  // Live-session heartbeat traffic is polled; lifecycle and relay changes publish metadata
  // so open consoles refresh without exposing transcript bodies on this bus.
  'agent_portal.session.force_closed',
  'agent_portal.sessions.changed',

  // Agent messaging
  'schedules.changed',
  'watchdogs.changed',
  'supervisor.changed',
  'schedules.recovery.warning',
  'agent_room_chat.changed',
  'agent_coordination.changed',
  'agent_messaging.state.changed',
  'agent_messaging.address.changed',
  'agent_messaging.conversation.changed',
  'agent_messaging.conference.changed',
  'agent_messaging.message.changed',
  'agent_messaging.relay.changed',
  'agent_messaging.queue.changed',
  'agent_messaging.groups.changed',
  'agent_messaging.subscriptions.changed',

  // Git Director. One type for every change — a clone appearing, a worktree
  // registering or expiring, a verdict, a release — because the console renders
  // them as one live view and splitting the type would only make the frontend
  // invalidate the same query key from five places.
  'git_director.changed',
  // The two operator actions, which are audit facts as well as view changes.
  'git_director.module_toggled',
  'git_director.commit_settings_updated',
  'git_director.decision_forced',
  'git_director.worktree_evicted',

  // File transfer. One type for every change to the pool -- an upload, a chunk,
  // an expiry sweep, a limit change -- for the same reason git_director.changed
  // is one type: the console renders the pool as a single live view.
  'external_client.changed',
  'external_client.created',
  'external_client.updated',
  'external_client.key_rotated',
  'external_client.deleted',
  'transfers.changed',
  // The three operator actions, which are audit facts as well as view changes.
  // A download is deliberately NOT here: an operator reading a file changes
  // nothing the console is showing, and it is recorded as an audit row instead.
  'transfers.module_toggled',
  'transfers.limits_changed',
  'transfers.deleted',

  // Usage
  'chatgpt.usage.updated',
  'claude.usage.updated',
  'insecure.approval.changed',

  // Account
  'passkey.registered',
  'passkey.deleted',

  // Insecure window
  'insecure.requested',
  'insecure.approved',
  'insecure.denied',
  'insecure.domain.allowed',
  'insecure.domain.revoked',

  // Notifications
  'toast',

  // Plans (card #2): the detail of one plan, and list membership.
  'plan.changed',
  'plans.changed',
] as const;

export type WsEventType = (typeof WS_EVENT_TYPES)[number];

export interface WsEvent<P = unknown> {
  type: WsEventType | string;
  payload: P;
  ts: string;
  epoch?: string;
  sequence?: string;
}
