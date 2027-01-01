/**
 * The route→capability inventory: every route Fastify registers under
 * `/admin/*`, mapped to the one capability that opens it.
 *
 * This is deliberately a table rather than an argument threaded through 222
 * route registrations. The whole authorization surface is one file a reviewer
 * can read top to bottom, and `http/plugins/capabilities.ts` refuses to start
 * the server when a registered route has no entry here — so a new route cannot
 * reach production ungated, and a deleted route cannot leave a stale grant
 * behind. `test/unit/security/route-capability-coverage.test.ts` runs the same
 * check in CI against the real route tree.
 *
 * Keys are `METHOD /pattern`, where the pattern is exactly the string passed to
 * `app.get`/`app.post`/… — not a request URL. Fastify prefers a static segment
 * over a parametric one, so `/admin/claude/keys` and `/admin/claude/:kind` are
 * separate entries and the static one wins at dispatch. `HEAD` is resolved
 * against its `GET` entry, since Fastify derives head routes from get routes.
 */

import type { Capability } from './capabilities.js';

export type RouteGuard =
  /** Reachable without a session, with the reason it has to be. */
  | { readonly kind: 'public'; readonly reason: string }
  /** Requires an active session holding `capability`. */
  | { readonly kind: 'capability'; readonly capability: Capability }
  /**
   * Requires `capability` once the installation has an owner. Before that the
   * route's own handler runs unauthenticated so the first account can be
   * created; the moment a session exists, the capability is enforced like any
   * other. Used only by the bootstrap surface.
   */
  | {
      readonly kind: 'capability-after-bootstrap';
      readonly capability: Capability;
      readonly reason: string;
    };

const cap = (capability: Capability): RouteGuard => ({ kind: 'capability', capability });
const open = (reason: string): RouteGuard => ({ kind: 'public', reason });
const bootstrap = (capability: Capability, reason: string): RouteGuard => ({
  kind: 'capability-after-bootstrap',
  capability,
  reason,
});

export const ROUTE_CAPABILITIES: Readonly<Record<string, RouteGuard>> = {
  'POST /admin/connectors/preview': cap('account.self_manage'),
  'POST /admin/connectors/clients': cap('account.self_manage'),
  'GET /admin/connectors/config': cap('account.self_manage'),
  'PUT /admin/connectors/config': cap('security.manage_authorization'),
  'GET /admin/connectors/connections': cap('account.self_manage'),
  'DELETE /admin/connectors/connections/:id': cap('account.self_manage'),
  'GET /admin/connectors/consent/:id': cap('account.self_manage'),
  'POST /admin/connectors/consent/:id': cap('account.self_manage'),
  'GET /admin/chatty/status': cap('chatty.use'),
  'GET /admin/chatty/session': cap('chatty.use'),
  'PUT /admin/chatty/selection': cap('chatty.use'),
  'POST /admin/chatty/messages': cap('chatty.use'),
  'POST /admin/chatty/runs/:id/answer': cap('chatty.use'),
  'POST /admin/chatty/runs/:id/cancel': cap('chatty.use'),
  'POST /admin/chatty/actions/:id/decision': cap('chatty.use'),
  // Read-only re-check of an action button; the operation itself runs through its own route.
  'POST /admin/chatty/proposals/verify': cap('chatty.use'),
  'DELETE /admin/chatty/session': cap('chatty.use'),
  'GET /admin/chatty/sources/:id': cap('chatty.use'),
  'GET /admin/chatty/starters': cap('chatty.use'),
  'POST /admin/chatty/conversations': cap('chatty.use'),
  'GET /admin/chatty/conversations': cap('chatty.use'),
  'GET /admin/chatty/conversations/:generation': cap('chatty.use'),
  'DELETE /admin/chatty/conversations/:generation': cap('chatty.use'),
  'GET /admin/chatty/events': cap('chatty.use'),
  'GET /admin/chatty/settings': cap('chatty.manage'),
  'PUT /admin/chatty/settings': cap('chatty.manage'),
  // Iris Chat: every route is also scoped to the caller's own conversations (services/chat).
  'GET /admin/chat/status': cap('chat.use'),
  'GET /admin/chat/module': cap('chat.use'),
  'PUT /admin/chat/module': cap('settings.manage'),
  'GET /admin/chat/conversations': cap('chat.use'),
  'POST /admin/chat/conversations': cap('chat.use'),
  'GET /admin/chat/conversations/:id': cap('chat.use'),
  'PATCH /admin/chat/conversations/:id': cap('chat.use'),
  'DELETE /admin/chat/conversations/:id': cap('chat.use'),
  'POST /admin/chat/conversations/:id/messages': cap('chat.use'),
  'POST /admin/chat/conversations/:id/messages/:mid/retry': cap('chat.use'),
  'POST /admin/chat/conversations/:id/branch': cap('chat.use'),
  'GET /admin/chat/conversations/:id/files.zip': cap('chat.use'),
  'GET /admin/chat/documents/:id': cap('chat.use'),
  'PUT /admin/chat/documents/:id': cap('chat.use'),
  'POST /admin/chat/documents/:id/handover': cap('chat.use'),
  'GET /admin/chat/agents': cap('chat.use'),
  'POST /admin/chat/documents/:id/project': cap('chat.use'),
  'GET /admin/chat/documents/:id/view': cap('chat.use'),
  'GET /admin/chat/documents/:id/download': cap('chat.use'),
  'GET /admin/chat/conversations/:id/export': cap('chat.use'),
  'GET /admin/chat/search': cap('chat.use'),
  'POST /admin/chat/import': cap('chat.use'),
  'POST /admin/chat/import/known': cap('chat.use'),
  'GET /admin/chat/projects': cap('chat.use'),
  'POST /admin/chat/projects': cap('chat.use'),
  'GET /admin/chat/projects/:id': cap('chat.use'),
  'PATCH /admin/chat/projects/:id': cap('chat.use'),
  'DELETE /admin/chat/projects/:id': cap('chat.use'),
  'DELETE /admin/chat/projects/:id/files/:file': cap('chat.use'),
  // Also need projects.read and projects.manage, which the service checks.
  'POST /admin/chat/projects/:id/fleet': cap('chat.use'),
  'DELETE /admin/chat/projects/:id/fleet': cap('chat.use'),
  'GET /admin/chat/tasks': cap('chat.use'),
  'POST /admin/chat/tasks': cap('chat.use'),
  'PUT /admin/chat/tasks/:id': cap('chat.use'),
  'DELETE /admin/chat/tasks/:id': cap('chat.use'),
  'POST /admin/chat/tasks/:id/run': cap('chat.use'),
  'POST /admin/chat/tasks/preview': cap('chat.use'),
  'GET /admin/chat/push': cap('chat.use'),
  'POST /admin/chat/push': cap('chat.use'),
  'DELETE /admin/chat/push': cap('chat.use'),
  'POST /admin/chat/push/test': cap('chat.use'),
  'POST /admin/chat/voice/prepare': cap('chat.use'),
  'GET /admin/chat/voice/session': cap('chat.use'),
  'GET /admin/chat/files/:id/preview': cap('chat.use'),
  'GET /admin/chat/files/:id/pages/:page': cap('chat.use'),
  'POST /admin/chat/actions/:id/decision': cap('chat.use'),
  'POST /admin/chat/conversations/:id/seen': cap('chat.use'),
  'GET /admin/chat/runs/:id/events': cap('chat.use'),
  'POST /admin/chat/runs/:id/stop': cap('chat.use'),
  'POST /admin/chat/files': cap('chat.use'),
  'GET /admin/chat/files/:id': cap('chat.use'),
  'DELETE /admin/chat/files/:id': cap('chat.use'),
  'GET /admin/chat/memories': cap('chat.use'),
  'POST /admin/chat/memories': cap('chat.use'),
  'PATCH /admin/chat/memories/:id': cap('chat.use'),
  'DELETE /admin/chat/memories/:id': cap('chat.use'),
  'GET /admin/chat/recaps': cap('chat.use'),
  'DELETE /admin/chat/recaps/:id': cap('chat.use'),
  'GET /admin/chat/settings': cap('chat.use'),
  'PUT /admin/chat/settings': cap('chat.use'),

  'GET /admin/communicators': cap('hosts.read'),
  'GET /admin/communicators/routes': cap('hosts.read'),
  // Request, frame, timer and SQL counts by route and client kind; no payloads, no ids.
  'GET /admin/traffic': cap('admin.read'),
  'GET /admin/topology': cap('hosts.read'),
  // Ends one communicator socket and so interrupts every agent session riding on
  // it. Same blast radius as closing those sessions, so the same (always-enforced)
  // capability; `hosts.manage` would be relaxed by `compatible` authorization.
  'POST /admin/communicators/:id/disconnect': cap('agent_portal.manage'),
  // Stops the owner process itself (acknowledged by the process); same blast radius as disconnect, same capability.
  'POST /admin/communicators/:id/terminate': cap('agent_portal.manage'),
  'GET /admin/host-daemons': cap('admin.read'),
  'GET /admin/host-spawn/state': cap('admin.read'),
  'POST /admin/host-spawn/state': cap('settings.manage'),
  'GET /admin/hosts/:id/daemon': cap('admin.read'),
  'PUT /admin/hosts/:id/daemon': cap('agent_messaging.manage'),
  'POST /admin/daemon-sessions': cap('agent_messaging.manage'),
  'GET /admin/daemon-sessions/:id': cap('agent_portal.reveal_transcript'),
  'POST /admin/daemon-sessions/:id/stop': cap('agent_messaging.manage'),
  'POST /admin/daemon-sessions/:id/messages': cap('agent_messaging.manage'),
  'POST /admin/daemon-sessions/:id/permission-mode': cap('agent_messaging.manage'),
  'PUT /admin/daemon-sessions/:id/standing': cap('agent_messaging.manage'),
  'GET /admin/advisor/health': cap('admin.read'),
  'GET /admin/advisor/sessions': cap('admin.read'),
  'GET /admin/advisor/sessions/:id': cap('agent_portal.reveal_transcript'),
  'POST /admin/advisor/sessions/:id/close': cap('agent_messaging.manage'),

  // ── Pre-authentication surface ───────────────────────────────────────────
  // The caller is by definition not yet authenticated on any of these. Each
  // one is its own rate-limited, audited flow inside the handler.
  'GET /admin/auth/status': open('login screen probe: reports whether setup is complete'),
  'POST /admin/auth/login': open('password login'),
  'POST /admin/auth/login/method': open('asks which ways to sign in the console offers'),
  'POST /admin/auth/passkey/login': open('passkey assertion'),
  'POST /admin/auth/passkey/login/options': open('passkey assertion challenge'),
  'POST /admin/auth/password/request': open('password reset request (emails a token)'),
  'POST /admin/auth/password/reset': open('password reset redemption (token is the credential)'),
  // Served by @fastify/static: the built SPA bundle and the manual's assets.
  // Static files only — every byte behind them is fetched by an authenticated
  // XHR from the SPA itself.
  'GET /admin/*': open('static SPA bundle and manual assets'),

  // ── Your own account ─────────────────────────────────────────────────────
  'POST /admin/auth/logout': cap('account.self_manage'),
  'POST /admin/auth/password/change': cap('account.self_manage'),
  'POST /admin/auth/passkey/register': cap('account.self_manage'),
  'POST /admin/auth/passkey/register/options': cap('account.self_manage'),
  'GET /admin/companion/devices': cap('account.self_manage'),
  'POST /admin/companion/pairings': cap('account.self_manage'),
  'DELETE /admin/companion/devices/:id': cap('account.self_manage'),
  'GET /admin/passkeys': cap('account.self_manage'),
  'DELETE /admin/passkeys/:id': cap('account.self_manage'),
  'POST /admin/passkeys/:id/name': cap('account.self_manage'),

  // ── Console-wide reads ───────────────────────────────────────────────────
  'GET /admin/overview': cap('admin.read'),
  'GET /admin/ws': cap('admin.read'),
  'GET /admin/ws/info': cap('admin.read'),
  'GET /admin/theme': cap('admin.read'),
  'GET /admin/manual/manifest': cap('admin.read'),
  'GET /admin/manual/article/:slug': cap('admin.read'),
  'GET /admin/manual/search': cap('admin.read'),
  'GET /admin/runner': cap('admin.read'),

  'GET /admin/agent-supervisor': cap('agent_messaging.read'),
  'POST /admin/agent-supervisor/state': cap('agent_messaging.manage'),
  'POST /admin/agent-supervisor/pause': cap('agent_messaging.manage'),
  'GET /admin/watchdogs': cap('agent_messaging.read'),
  'GET /admin/watchdogs/:id': cap('agent_messaging.read'),
  'POST /admin/watchdogs': cap('agent_messaging.manage'),
  'POST /admin/watchdogs/:id/disable': cap('agent_messaging.manage'),
  'GET /admin/quota-stops': cap('agent_messaging.read'),
  'POST /admin/quota-stops/:id/resume': cap('agent_messaging.manage'),
  'POST /admin/quota-stops/:id/dismiss': cap('agent_messaging.manage'),
  'GET /admin/schedules': cap('agent_messaging.read'),
  'GET /admin/schedules/:id': cap('agent_messaging.read'),
  'POST /admin/schedules': cap('agent_messaging.manage'),
  'PATCH /admin/schedules/:id': cap('agent_messaging.manage'),
  'DELETE /admin/schedules/:id': cap('agent_messaging.manage'),

  // ── Audit ────────────────────────────────────────────────────────────────
  'POST /admin/agent-sessions/:id/receiver/verify': cap('agent_portal.manage'),
  'GET /admin/logs': cap('audit.read'),
  'GET /admin/memories/audit': cap('audit.read'),

  // ── Admin users ──────────────────────────────────────────────────────────
  'GET /admin/users': cap('users.read'),
  // The role matrix as words, for the People page; every role may read the roster.
  'GET /admin/users/roles': cap('users.read'),
  'POST /admin/users': bootstrap(
    'users.manage',
    'creates the first owner on an installation with an empty user table',
  ),
  'POST /admin/users/:id': cap('users.manage'),
  'DELETE /admin/users/:id': cap('users.manage'),
  'POST /admin/users/wipe': cap('users.manage'),

  // ── Setup wizard ─────────────────────────────────────────────────────────
  'GET /admin/setup/status': bootstrap('settings.read', 'drives the pre-owner setup screen'),
  'POST /admin/setup/owner': bootstrap('users.manage', 'claims the first owner account'),
  'GET /admin/setup/wizard': bootstrap('settings.read', 'reads wizard progress before login'),
  'POST /admin/setup/wizard': bootstrap('settings.manage', 'advances the wizard before login'),
  'POST /admin/setup/runner-health': bootstrap('settings.read', 're-probes the auth runner for the setup checks before login'),

  // ── Hosts ────────────────────────────────────────────────────────────────
  'GET /admin/hosts': cap('hosts.read'),
  'GET /admin/hosts/:id/detail': cap('hosts.read'),
  'GET /admin/hosts/:id/agents-extra': cap('hosts.read'),
  'GET /admin/hosts/insecure': cap('hosts.read'),
  'GET /admin/insecure-approvals/pending': cap('hosts.read'),

  'POST /admin/hosts/quick-register': cap('hosts.manage'),
  'POST /admin/hosts/:id/agents-version': cap('hosts.manage'),
  'PUT /admin/hosts/:id/agents-extra': cap('hosts.manage'),
  'POST /admin/hosts/:id/auto-update': cap('hosts.manage'),
  'POST /admin/hosts/:id/launch-picker': cap('hosts.manage'),
  'POST /admin/hosts/:id/browser': cap('hosts.manage'),
  'POST /admin/hosts/:id/claude-version': cap('hosts.manage'),
  'POST /admin/hosts/:id/grok-version': cap('hosts.manage'),
  'POST /admin/hosts/:id/kimi-version': cap('hosts.manage'),
  'POST /admin/hosts/:id/codex-version': cap('hosts.manage'),
  'POST /admin/hosts/:id/curl-insecure': cap('hosts.manage'),
  'POST /admin/hosts/:id/installer': cap('hosts.manage'),
  'POST /admin/hosts/:id/model': cap('hosts.manage'),
  'POST /admin/hosts/:id/release-ip-binding': cap('hosts.manage'),
  'POST /admin/hosts/:id/reverse-dns': cap('hosts.manage'),
  'POST /admin/hosts/:id/roaming': cap('hosts.manage'),
  'POST /admin/hosts/:id/temporary': cap('hosts.manage'),
  // Turning VIP on also needs `hosts.security_transition`, checked in the
  // handler: a VIP host may become a System Spawn source.
  'POST /admin/hosts/:id/vip': cap('hosts.manage'),
  'POST /admin/hosts/:id/wrapper-canary': cap('hosts.manage'),
  'GET /admin/wrapper/rollout': cap('hosts.read'),
  'GET /admin/wrapper/rollout/enabled': cap('hosts.read'),
  'POST /admin/wrapper/rollout/enabled': cap('hosts.manage'),
  'POST /admin/wrapper/rollout/:action': cap('hosts.manage'),

  // The four transitions that mint or revoke host credentials, plus the CLI
  // approval that registers a host. Owner and admin only — this preserves the
  // gate these five carried before the capability layer existed.
  'POST /admin/hosts/register': cap('hosts.security_transition'),
  'POST /admin/hosts/:id/rotate-key': cap('hosts.security_transition'),
  'DELETE /admin/hosts/:id': cap('hosts.security_transition'),
  'POST /admin/hosts/:id/engines': cap('hosts.security_transition'),
  'POST /admin/hosts/:id/secure': cap('hosts.security_transition'),
  // Hands out a bearer that starts provider sessions, so it needs what renewing the key it derives from needs.
  'POST /admin/hosts/:id/rescue-identity': cap('hosts.security_transition'),

  'POST /admin/hosts/:id/insecure/enable': cap('hosts.activate_insecure'),
  'POST /admin/hosts/:id/insecure/disable': cap('hosts.activate_insecure'),
  'POST /admin/hosts/insecure/extend': cap('hosts.activate_insecure'),
  'POST /admin/hosts/insecure/disable-all': cap('hosts.activate_insecure'),
  'POST /admin/hosts/insecure/window': cap('hosts.activate_insecure'),
  'POST /admin/hosts/insecure/window/close': cap('hosts.activate_insecure'),
  'POST /admin/insecure-approvals/:id/approve': cap('hosts.activate_insecure'),
  'POST /admin/insecure-approvals/:id/deny': cap('hosts.activate_insecure'),
  'POST /admin/insecure-approvals/:id/allow-domain': cap('hosts.activate_insecure'),
  'POST /admin/insecure-domain-allows/:id/revoke': cap('hosts.activate_insecure'),

  // ── Fleet credentials ────────────────────────────────────────────────────
  'GET /admin/accounts': cap('auth.read_metadata'),
  'POST /admin/accounts': cap('auth.manage'),
  'PATCH /admin/accounts/:id': cap('auth.manage'),
  'DELETE /admin/accounts/:id': cap('auth.manage'),
  'POST /admin/accounts/:id/credentials': cap('auth.manage'),
  'POST /admin/accounts/:id/verify': cap('auth.manage'),
  'GET /admin/accounts/policy/:engine': cap('auth.read_metadata'),
  'POST /admin/accounts/policy/:engine': cap('auth.manage'),
  'GET /admin/accounts/live-switch/:engine': cap('auth.read_metadata'),
  'POST /admin/accounts/live-switch/:engine': cap('auth.manage'),
  'POST /admin/accounts/:id/drain': cap('auth.manage'),
  'DELETE /admin/accounts/:id/drain': cap('auth.manage'),
  'GET /admin/accounts/scopes': cap('auth.read_metadata'),
  'GET /admin/accounts/pace': cap('auth.read_metadata'),
  'GET /admin/accounts/pace/chart': cap('auth.read_metadata'),
  'POST /admin/accounts/scopes/switch': cap('auth.manage'),
  // Console provider sign-in. Listing shows availability and attempt states
  // only; everything that starts, drives or reads one attempt (its sign-in URL
  // and one-time code) needs the always-enforced `auth.login`.
  'GET /admin/accounts/logins': cap('auth.read_metadata'),
  'POST /admin/accounts/logins': cap('auth.login'),
  'GET /admin/accounts/logins/:id': cap('auth.login'),
  'POST /admin/accounts/logins/:id/code': cap('auth.login'),
  'POST /admin/accounts/logins/:id/retry': cap('auth.login'),
  'DELETE /admin/accounts/logins/:id': cap('auth.login'),
  'POST /admin/auth/upload': cap('auth.manage'),
  'POST /admin/auth/seed-command': cap('auth.manage'),
  'POST /admin/runner/run': cap('auth.manage'),
  'POST /admin/runner/run-claude': cap('auth.manage'),
  'POST /admin/runner/run-grok': cap('auth.manage'),
  'POST /admin/runner/run-kimi': cap('auth.manage'),

  // ── Provider API keys ────────────────────────────────────────────────────
  'GET /admin/openai/keys': cap('auth.read_metadata'),
  'POST /admin/openai/keys': cap('keys.manage'),
  'DELETE /admin/openai/keys/:id': cap('keys.manage'),
  'POST /admin/openai/keys/:id/toggle': cap('keys.manage'),
  'PATCH /admin/openai/keys/:id': cap('keys.manage'),
  'GET /admin/claude/keys': cap('auth.read_metadata'),
  'POST /admin/claude/keys': cap('keys.manage'),
  'DELETE /admin/claude/keys/:id': cap('keys.manage'),
  'POST /admin/claude/keys/:id/toggle': cap('keys.manage'),
  'PATCH /admin/claude/keys/:id': cap('keys.manage'),
  'GET /admin/grok/keys': cap('auth.read_metadata'),
  'GET /admin/kimi/keys': cap('auth.read_metadata'),
  'POST /admin/grok/keys': cap('keys.manage'),
  'POST /admin/kimi/keys': cap('keys.manage'),
  'DELETE /admin/grok/keys/:id': cap('keys.manage'),
  'DELETE /admin/kimi/keys/:id': cap('keys.manage'),
  'POST /admin/grok/keys/:id/toggle': cap('keys.manage'),
  'POST /admin/kimi/keys/:id/toggle': cap('keys.manage'),
  'PATCH /admin/grok/keys/:id': cap('keys.manage'),
  'PATCH /admin/kimi/keys/:id': cap('keys.manage'),
  // App keys agents ask for: answering one issues a key.
  'GET /admin/api-key-requests': cap('auth.read_metadata'),
  'POST /admin/api-key-requests/:id/approve': cap('keys.manage'),
  'POST /admin/api-key-requests/:id/deny': cap('keys.manage'),
  // Stored upstream provider keys and the surface source that spends them.
  'GET /admin/provider-keys': cap('auth.read_metadata'),
  'POST /admin/provider-keys': cap('keys.manage'),
  'PATCH /admin/provider-keys/:id': cap('keys.manage'),
  'POST /admin/provider-keys/:id/state': cap('keys.manage'),
  'POST /admin/provider-keys/:id/verify': cap('keys.manage'),
  'POST /admin/provider-keys/order': cap('keys.manage'),
  'POST /admin/provider-keys/:id/credit': cap('keys.manage'),
  'POST /admin/provider-keys/:id/current': cap('keys.manage'),
  'POST /admin/provider-keys/preferred': cap('keys.manage'),
  'DELETE /admin/provider-keys/:id': cap('keys.manage'),
  'POST /admin/api/surfaces/:surface/source': cap('keys.manage'),

  // ── Global settings ──────────────────────────────────────────────────────
  'GET /admin/api/state': cap('settings.read'),
  'POST /admin/api/state': cap('settings.manage'),
  'GET /admin/api/surfaces': cap('settings.read'),
  'GET /admin/engines/active': cap('admin.read'),
  'GET /admin/engines/state': cap('settings.read'),
  'POST /admin/engines/:engine/state': cap('settings.manage'),
  'GET /admin/engines/:engine/destroy': cap('settings.read'),
  'POST /admin/engines/:engine/destroy': cap('settings.manage'),
  'POST /admin/engines/:engine/destroy/purge': cap('settings.manage'),
  'DELETE /admin/engines/:engine/destroy': cap('settings.manage'),
  'POST /admin/api/surfaces/:surface': cap('settings.manage'),
  'POST /admin/claude/version': cap('settings.manage'),
  'POST /admin/grok/version': cap('settings.manage'),
  'POST /admin/kimi/version': cap('settings.manage'),
  'POST /admin/codex-version': cap('settings.manage'),
  'GET /admin/model-policy/:engine': cap('settings.read'),
  'PUT /admin/model-policy/:engine': cap('settings.manage'),
  'GET /admin/model-defaults/:engine': cap('settings.read'),
  'POST /admin/model-defaults/:engine': cap('settings.manage'),
  'GET /admin/agents-generation-mode': cap('settings.read'),
  'POST /admin/agents-generation-mode': cap('settings.manage'),
  'GET /admin/api-keys-in-chat': cap('settings.read'),
  'POST /admin/api-keys-in-chat': cap('settings.manage'),
  'GET /admin/guidance/messaging-inline': cap('settings.read'),
  'POST /admin/guidance/messaging-inline': cap('settings.manage'),
  'GET /admin/guidance/claims-inline': cap('settings.read'),
  'POST /admin/guidance/claims-inline': cap('settings.manage'),
  'GET /admin/model-tier-check': cap('settings.read'),
  'GET /admin/subagent-model-selection': cap('settings.read'),
  'POST /admin/subagent-model-selection': cap('settings.manage'),
  'POST /admin/model-tier-check': cap('settings.manage'),
  'GET /admin/model-tiers': cap('settings.read'),
  'POST /admin/model-tiers': cap('settings.manage'),
  'GET /admin/auto-update': cap('settings.read'),
  'POST /admin/auto-update': cap('settings.manage'),
  'GET /admin/launch-picker': cap('settings.read'),
  'POST /admin/launch-picker': cap('settings.manage'),
  'GET /admin/claude-auto-compact': cap('settings.read'),
  'POST /admin/claude-auto-compact': cap('settings.manage'),
  'GET /admin/claude-account-dialog': cap('settings.read'),
  'POST /admin/claude-account-dialog': cap('settings.manage'),
  'GET /admin/claude-own-memory': cap('settings.read'),
  'POST /admin/claude-own-memory': cap('settings.manage'),
  'GET /admin/claude-feedback-survey': cap('settings.read'),
  'POST /admin/claude-feedback-survey': cap('settings.manage'),
  // The posture itself, and the dry-run record of what `strict` would refuse.
  // Not `settings.*`: compatibility mode grants those to every role, and a
  // posture every account can change — including changing it back — is not a
  // posture. Enforced under both modes via `ALWAYS_ENFORCED`.
  'GET /admin/authorization': cap('security.manage_authorization'),
  'POST /admin/authorization': cap('security.manage_authorization'),
  'GET /admin/cdx-silent': cap('settings.read'),
  'POST /admin/cdx-silent': cap('settings.manage'),
  'GET /admin/insecure-approval': cap('settings.read'),
  'POST /admin/insecure-approval': cap('settings.manage'),
  'GET /admin/speech-input': cap('settings.read'),
  'POST /admin/speech-input/:target': cap('settings.manage'),
  'GET /admin/rtk': cap('settings.read'),
  'POST /admin/rtk/:engine': cap('settings.manage'),
  'GET /admin/hosts/:id/rtk': cap('hosts.read'),
  'POST /admin/hosts/:id/rtk/:engine': cap('hosts.manage'),
  'GET /admin/session-housekeeping': cap('settings.read'),
  'POST /admin/session-housekeeping/:engine': cap('settings.manage'),
  'GET /admin/hosts/:id/session-housekeeping': cap('hosts.read'),
  'POST /admin/hosts/:id/session-housekeeping/:engine': cap('hosts.manage'),
  'GET /admin/server-retention': cap('settings.read'),
  'POST /admin/server-retention': cap('settings.manage'),
  'POST /admin/server-retention/preview': cap('settings.read'),
  'POST /admin/server-retention/run': cap('settings.manage'),
  'GET /admin/server-retention/runs/:id': cap('settings.read'),
  'GET /admin/prune-policy': cap('settings.read'),
  'POST /admin/prune-policy': cap('settings.manage'),
  'POST /admin/prune-policy/preview': cap('settings.read'),
  'GET /admin/settings/host-overrides': cap('settings.read'),
  'GET /admin/response-verbosity': cap('settings.read'),
  'POST /admin/response-verbosity': cap('settings.manage'),
  'GET /admin/address-form': cap('settings.read'),
  'POST /admin/address-form': cap('settings.manage'),
  'GET /admin/quota-policy/:engine': cap('settings.read'),
  'PUT /admin/quota-policy/:engine': cap('settings.manage'),
  'GET /admin/accounts/:id/quota-policy': cap('auth.read_metadata'),
  'PUT /admin/accounts/:id/quota-policy': cap('auth.manage'),
  'GET /admin/quota-mode': cap('settings.read'),
  'POST /admin/quota-mode': cap('settings.manage'),
  'GET /admin/reverse-dns': cap('settings.read'),
  'POST /admin/reverse-dns': cap('settings.manage'),
  'POST /admin/theme': cap('settings.manage'),
  'POST /admin/toasts': cap('settings.manage'),
  'GET /admin/versions': cap('settings.read'),
  'POST /admin/versions/check': cap('settings.manage'),
  'GET /admin/communicator/api-version': cap('settings.read'),
  'POST /admin/communicator/api-version': cap('settings.manage'),

  // ── Authored content ─────────────────────────────────────────────────────
  // `render` and `compose` are POSTs because they take a document body, but
  // they only project a preview — they stay on the read capability so a viewer
  // can see what a host would be served.
  'GET /admin/agents': cap('content.read'),
  'GET /admin/agents/render': cap('content.read'),
  'POST /admin/agents/render': cap('content.read'),
  'POST /admin/agents/compose': cap('content.read'),
  'GET /admin/agents/versions/:id': cap('content.read'),
  'POST /admin/agents/store': cap('content.manage'),
  'POST /admin/agents/serve': cap('content.manage'),
  'POST /admin/agents/revert': cap('content.manage'),
  'POST /admin/agents/retention': cap('content.manage'),
  'DELETE /admin/agents/versions/:id': cap('content.manage'),

  'GET /admin/config': cap('content.read'),
  'POST /admin/config/render': cap('content.read'),
  'POST /admin/config/store': cap('content.manage'),
  'GET /admin/claude/config': cap('content.read'),
  'POST /admin/claude/config/render': cap('content.read'),
  'POST /admin/claude/config/store': cap('content.manage'),
  'GET /admin/claude/settings': cap('content.read'),
  'POST /admin/claude/settings': cap('content.manage'),
  'GET /admin/grok/settings': cap('content.read'),
  'GET /admin/kimi/settings': cap('content.read'),
  'POST /admin/grok/settings': cap('content.manage'),
  'POST /admin/kimi/settings': cap('content.manage'),
  'GET /admin/grok/config': cap('content.read'),
  'GET /admin/kimi/config': cap('content.read'),
  'POST /admin/grok/config/render': cap('content.read'),
  'POST /admin/kimi/config/render': cap('content.read'),
  'POST /admin/grok/config/store': cap('content.manage'),
  'POST /admin/kimi/config/store': cap('content.manage'),
  'GET /admin/grok/models': cap('content.read'),
  'GET /admin/kimi/models': cap('content.read'),
  'POST /admin/grok/models/:model/toggle': cap('content.manage'),
  'POST /admin/kimi/models/:model/toggle': cap('content.manage'),
  // Claude-native collections: subagents, slash commands, output styles.
  'GET /admin/claude/:kind': cap('content.read'),
  'GET /admin/claude/:kind/:slug': cap('content.read'),
  'POST /admin/claude/:kind/store': cap('content.manage'),
  'DELETE /admin/claude/:kind/:slug': cap('content.manage'),

  'GET /admin/skills': cap('content.read'),
  'GET /admin/skills/:slug': cap('content.read'),
  'POST /admin/skills/assist': cap('content.manage'),
  'POST /admin/skills/generate': cap('content.manage'),
  'POST /admin/skills/store': cap('content.manage'),
  'DELETE /admin/skills/:slug': cap('content.manage'),
  'GET /admin/workflow-definitions/state': cap('workflows.read'),
  'POST /admin/workflow-definitions/state': cap('workflows.manage'),
  'GET /admin/workflow-definitions': cap('workflows.read'),
  'POST /admin/workflow-definitions': cap('workflows.manage'),
  'GET /admin/workflow-definitions/:id': cap('workflows.read'),
  'GET /admin/workflow-definitions/:id/versions': cap('workflows.read'),
  'GET /admin/workflow-definitions/:id/versions/:version': cap('workflows.read'),
  'POST /admin/workflow-definitions/:id/revise': cap('workflows.manage'),
  'POST /admin/workflow-definitions/:id/archive': cap('workflows.manage'),
  'POST /admin/workflow-definitions/:id/restore': cap('workflows.manage'),
  'POST /admin/workflow-definitions/:id/revert': cap('workflows.manage'),
  'GET /admin/workflow-runs': cap('workflows.read'),
  'POST /admin/workflow-runs': cap('workflows.run'),
  'GET /admin/workflow-runs/:id': cap('workflows.read'),
  'GET /admin/workflow-runs/:id/events': cap('workflows.read'),
  'GET /admin/workflow-runs/:id/report': cap('workflows.read'),
  'GET /admin/workflow-runs/:id/tasks/:taskId': cap('workflows.read'),
  'POST /admin/workflow-runs/:id/control': cap('workflows.run'),
  'POST /admin/workflow-runs/:id/prepare-cancel': cap('workflows.run'),
  'GET /admin/skill-sources/mattpocock': cap('content.read'),
  'POST /admin/skill-sources/mattpocock': cap('content.manage'),
  'POST /admin/skill-sources/mattpocock/refresh': cap('content.manage'),

  'GET /admin/agent-policy-profiles': cap('content.read'),
  'GET /admin/agent-policy-profiles/enforcement': cap('content.read'),
  'POST /admin/agent-policy-profiles': cap('content.manage'),
  'POST /admin/agent-policy-profiles/assign': cap('content.manage'),
  'POST /admin/agent-policy-profiles/:id': cap('content.manage'),
  'DELETE /admin/agent-policy-profiles/:id': cap('content.manage'),
  'POST /admin/agent-policy-profiles/:id/default': cap('content.manage'),

  // ── Memory ───────────────────────────────────────────────────────────────
  'GET /admin/memories/graph': cap('memory.read'),
  'GET /admin/memories/:scope/:recordId': cap('memory.read'),
  'POST /admin/memories/:scope': cap('memory.write'),
  'PATCH /admin/memories/:scope/:recordId': cap('memory.write'),
  'DELETE /admin/memories/:scope/:recordId': cap('memory.write'),
  'POST /admin/memories/shared/:recordId/append': cap('memory.write'),
  'POST /admin/memories/shared/:recordId/restore': cap('memory.write'),

  // ── Projects ─────────────────────────────────────────────────────────────
  'GET /admin/projects': cap('projects.read'),
  'GET /admin/projects/state': cap('projects.read'),
  'GET /admin/projects/:slug': cap('projects.read'),
  'GET /admin/projects/:slug/changes': cap('projects.read'),
  'GET /admin/projects/:slug/slop-jobs': cap('projects.read'),
  'GET /admin/projects/:slug/slop-jobs/:id': cap('projects.read'),
  'GET /admin/projects/:slug/summary': cap('projects.read'),
  'GET /admin/projects/:slug/feedback': cap('projects.read'),
  'GET /admin/projects/:slug/files': cap('projects.read'),
  'GET /admin/projects/:slug/files/:id': cap('projects.read'),
  'GET /admin/projects/:slug/notes': cap('projects.read'),
  'GET /admin/project-changelog': cap('projects.read'),
  'GET /admin/project-changelog/state': cap('projects.read'),
  'GET /admin/projects/:slug/changelog': cap('projects.read'),
  'POST /admin/projects': cap('projects.manage'),
  'POST /admin/projects/state': cap('projects.manage'),
  'DELETE /admin/projects/:slug': cap('projects.manage'),
  'POST /admin/projects/:slug/archive': cap('projects.manage'),
  'POST /admin/projects/:slug/unarchive': cap('projects.manage'),
  'POST /admin/projects/:slug/feedback/:id': cap('projects.manage'),
  'POST /admin/projects/:slug/about': cap('projects.manage'),
  'POST /admin/projects/:slug/assist': cap('projects.manage'),
  'POST /admin/projects/:slug/feedback': cap('projects.manage'),
  'POST /admin/projects/:slug/files': cap('projects.manage'),
  'DELETE /admin/projects/:slug/files/:id': cap('projects.manage'),
  'POST /admin/projects/:slug/notes': cap('projects.manage'),
  'POST /admin/projects/:slug/notes/:id': cap('projects.manage'),
  'DELETE /admin/projects/:slug/notes/:id': cap('projects.manage'),
  'POST /admin/project-changelog/state': cap('projects.manage'),
  'POST /admin/projects/:slug/changelog': cap('projects.manage'),
  'POST /admin/projects/:slug/changelog/:id': cap('projects.manage'),
  'DELETE /admin/projects/:slug/changelog/:id': cap('projects.manage'),
  'POST /admin/projects/:slug/roster': cap('projects.manage'),

  // ── Fleet secrets ────────────────────────────────────────────────────────
  'GET /admin/secrets': cap('secrets.read_metadata'),
  'GET /admin/secrets/state': cap('secrets.read_metadata'),
  'GET /admin/secrets/:id': cap('secrets.read_metadata'),
  'POST /admin/secrets/:id/reveal': cap('secrets.reveal'),
  'POST /admin/secrets': cap('secrets.manage'),
  'PATCH /admin/secrets/:id': cap('secrets.manage'),
  'DELETE /admin/secrets/:id': cap('secrets.manage'),
  'POST /admin/secrets/state': cap('secrets.manage'),
  // A host's secret scope decides which credentials its agents may reach, so it
  // sits with the secrets capabilities rather than with `hosts.manage`.
  'GET /admin/hosts/:id/secret-scope': cap('secrets.read_metadata'),
  'PUT /admin/hosts/:id/secret-scope': cap('secrets.manage'),

  // Git Director. Reading the registry is a fleet read; forcing a verdict
  // overrides an arbiter other agents are waiting on, and the module switch
  // turns it off fleet-wide, so both are manage.
  'GET /admin/project-board/state': cap('projects.read'),
  'POST /admin/project-board/state': cap('projects.manage'),
  'GET /admin/slop-jobs/state': cap('projects.read'),
  'POST /admin/slop-jobs/state': cap('projects.manage'),
  // Board ops by tier (card #3): the route opens the tier, the op's own rules apply inside.
  'POST /admin/board/op/read/:name': cap('projects.read'),
  'POST /admin/board/op/participate/:name': cap('projects.participate'),
  'POST /admin/board/op/manage/:name': cap('projects.manage'),
  'GET /admin/board/exports/:id/download': cap('projects.manage'),
  'GET /admin/git-director': cap('git_director.read'),
  'GET /admin/git-director/state': cap('git_director.read'),
  'GET /admin/git-director/commit-settings': cap('git_director.read'),
  'POST /admin/git-director/commit-settings': cap('git_director.manage'),
  'POST /admin/git-director/state': cap('git_director.manage'),
  'POST /admin/git-director/requests/:id/decide': cap('git_director.manage'),
  'POST /admin/git-director/worktrees/:id/release': cap('git_director.manage'),

  // ── File transfer ────────────────────────────────────────────────────────
  'GET /admin/external-clients': cap('external_clients.read'),
  'POST /admin/external-clients': cap('external_clients.manage'),
  'PATCH /admin/external-clients/:id': cap('external_clients.manage'),
  'POST /admin/external-clients/:id/rotate-key': cap('external_clients.manage'),
  'DELETE /admin/external-clients/:id': cap('external_clients.manage'),
  'GET /admin/transfers': cap('transfers.read'),
  'GET /admin/transfers/state': cap('transfers.read'),
  'GET /admin/transfers/:id/events': cap('transfers.read'),
  // The file itself, not metadata about it. See capabilities.ts.
  'GET /admin/transfers/:id/content': cap('transfers.download'),
  'POST /admin/transfers/state': cap('transfers.manage'),
  'POST /admin/transfers/limits': cap('transfers.manage'),
  'DELETE /admin/transfers/:id': cap('transfers.manage'),

  // Central orchestrator feedback
  'GET /admin/feedback': cap('feedback.read'),
  'GET /admin/feedback/state': cap('feedback.read'),
  'GET /admin/feedback/configuration': cap('feedback.read'),
  'POST /admin/feedback/configuration': cap('feedback.manage'),
  'POST /admin/feedback/preflight': cap('feedback.manage'),
  'POST /admin/feedback/:id/recheck': cap('feedback.manage'),
  'GET /admin/feedback/summary': cap('feedback.read'),
  'GET /admin/feedback/:id': cap('feedback.read'),
  'POST /admin/feedback/state': cap('feedback.manage'),
  'POST /admin/feedback': cap('feedback.manage'),
  'POST /admin/feedback/:id': cap('feedback.manage'),
  'POST /admin/feedback/:id/claim': cap('feedback.manage'),
  'POST /admin/feedback/purge': cap('feedback.manage'),
  'DELETE /admin/feedback/:id': cap('feedback.manage'),

  // ── Agent portal ─────────────────────────────────────────────────────────
  'GET /admin/agent-portal/state': cap('agent_portal.read'),
  'POST /admin/agent-portal/state': cap('agent_portal.manage'),

  // Live agent sessions. The listing is metadata -- who is running, where, and
  // whether they are stuck -- so it reads at `agent_portal.read`. The timelines
  // carry message bodies, which is content and gets the reveal grant; both the
  // per-session page and the fleet stream serve the same payloads, so gating
  // only one of them would gate neither. Force-close ends someone else's
  // running agent and sits with manage.
  'GET /admin/agent-sessions': cap('agent_portal.read'),
  'GET /admin/agent-chat/limits': cap('agent_portal.read'),
  'POST /admin/agent-sessions/:id/attachments': cap('agent_portal.manage'),
  'POST /admin/agent-sessions/:id/attachments/:attachmentId/chunks': cap('agent_portal.manage'),
  'POST /admin/agent-sessions/:id/attachments/:attachmentId/seal': cap('agent_portal.manage'),
  'GET /admin/agent-sessions/:id/attachments/:attachmentId': cap('agent_portal.reveal_transcript'),
  'GET /admin/agent-sessions/:id/attachments/:attachmentId/content': cap('agent_portal.reveal_transcript'),
  'DELETE /admin/agent-sessions/:id/attachments/:attachmentId': cap('agent_portal.manage'),
  'GET /admin/agent-sessions/events': cap('agent_portal.reveal_transcript'),
  'GET /admin/agent-sessions/:id/events': cap('agent_portal.reveal_transcript'),
  'POST /admin/agent-sessions/:id/messages': cap('agent_portal.manage'),
  'POST /admin/agent-sessions/:id/messages/:messageId/cancel': cap('agent_portal.manage'),
  'POST /admin/agent-sessions/:id/notices/resolve': cap('agent_portal.manage'),
  'POST /admin/agent-sessions/:id/attention/dismiss': cap('agent_portal.manage'),
  'POST /admin/agent-sessions/:id/important/acknowledge': cap('agent_portal.manage'),
  'POST /admin/agent-sessions/:id/prompts/:promptId/answer': cap('agent_portal.manage'),
  'GET /admin/agent-sessions/:id/stop': cap('agent_portal.read'),
  'POST /admin/agent-sessions/:id/stop': cap('agent_portal.manage'),
  'POST /admin/agent-sessions/:id/close': cap('agent_portal.manage'),
  'POST /admin/agent-sessions/:id/close/force': cap('agent_portal.manage'),

  // ── Agent messaging ──────────────────────────────────────────────────────
  'GET /admin/agent-messaging': cap('agent_messaging.read'),
  'GET /admin/agent-messaging/chats': cap('agent_messaging.read'),
  'POST /admin/agent-messaging/chats/read': cap('agent_messaging.reveal_content'),
  'POST /admin/agent-messaging/chats/seen': cap('agent_messaging.reveal_content'),
  'POST /admin/agent-messaging/chats/send': cap('agent_messaging.manage'),
  'POST /admin/agent-messaging/chats/create': cap('agent_messaging.manage'),
  'POST /admin/agent-messaging/chats/manage': cap('agent_messaging.manage'),
  // Reactions and pins change shared state like sending; the handler also requires reveal_content.
  'POST /admin/agent-messaging/chats/:roomId/events/:eventId/reactions': cap('agent_messaging.manage'),
  'POST /admin/agent-messaging/chats/:roomId/events/:eventId/pin': cap('agent_messaging.manage'),
  'GET /admin/agent-messaging/chats/:roomId/pins': cap('agent_messaging.reveal_content'),
  // Direct chats in the results additionally require agent_portal.reveal_transcript.
  'GET /admin/agent-messaging/search': cap('agent_messaging.reveal_content'),
  'POST /admin/agent-messaging/chats/:roomId/attachments': cap('agent_messaging.manage'),
  'POST /admin/agent-messaging/chats/:roomId/attachments/:attachmentId/chunks': cap('agent_messaging.manage'),
  'POST /admin/agent-messaging/chats/:roomId/attachments/:attachmentId/seal': cap('agent_messaging.manage'),
  'DELETE /admin/agent-messaging/chats/:roomId/attachments/:attachmentId': cap('agent_messaging.manage'),
  'GET /admin/agent-messaging/chats/:roomId/attachments/:attachmentId': cap('agent_messaging.reveal_content'),
  'GET /admin/agent-messaging/chats/:roomId/attachments/:attachmentId/content': cap('agent_messaging.reveal_content'),
  'GET /admin/agent-messaging/state': cap('agent_messaging.read'),
  'GET /admin/agent-messaging/addresses': cap('agent_messaging.read'),
  'GET /admin/agent-messaging/scopes/state': cap('agent_messaging.read'),
  'POST /admin/agent-messaging/scopes/state': cap('agent_messaging.manage'),
  'GET /admin/agent-messaging/scopes': cap('agent_messaging.read'),
  'GET /admin/agent-messaging/scopes/:scopeId/members': cap('agent_messaging.read'),
  'POST /admin/agent-messaging/scopes/resolve': cap('agent_messaging.manage'),
  'GET /admin/agent-messaging/groups': cap('agent_messaging.read'),
  'GET /admin/agent-messaging/groups/:slug': cap('agent_messaging.read'),
  'GET /admin/agent-messaging/subscriptions': cap('agent_messaging.read'),
  'POST /admin/agent-messaging/groups': cap('agent_messaging.manage'),
  'DELETE /admin/agent-messaging/groups/:slug': cap('agent_messaging.manage'),
  'POST /admin/agent-messaging/publish': cap('agent_messaging.manage'),
  'GET /admin/agent-messaging/conversations': cap('agent_messaging.read'),
  'GET /admin/agent-messaging/messages': cap('agent_messaging.read'),
  'POST /admin/agent-messaging/messages/:id/reveal': cap('agent_messaging.reveal_content'),
  'POST /admin/agent-messaging/messages/read': cap('agent_messaging.reveal_content'),
  'POST /admin/agent-messaging/state': cap('agent_messaging.manage'),
  'PATCH /admin/agent-messaging/addresses/:id': cap('agent_messaging.manage'),
  'POST /admin/agent-messaging/addresses/:id/enabled': cap('agent_messaging.manage'),
  'POST /admin/agent-messaging/conversations/:id/cancel': cap('agent_messaging.manage'),
  'POST /admin/agent-messaging/messages/:id/fresh-start': cap('agent_messaging.manage'),
  'POST /admin/agent-messaging/messages/:id/discard': cap('agent_messaging.manage'),
  'POST /admin/agent-messaging/messages/:id/quota-retry': cap('agent_messaging.manage'),
  'POST /admin/agent-messaging/messages/:id/redrive': cap('agent_messaging.manage'),

  // The built-in browser (docs/browser.md). Whether it works is console-wide
  // state; its pages, its screen and its address are browser.control.
  'GET /admin/browser/state': cap('admin.read'),
  'PUT /admin/browser/state': cap('browser.control'),
  'GET /admin/browser/tasks': cap('browser.control'),
  'POST /admin/browser/tasks/:id/close': cap('browser.control'),
  'POST /admin/browser/takeovers': cap('browser.control'),
  'POST /admin/browser/takeovers/:id/release': cap('browser.control'),
  'GET /admin/browser/display': cap('browser.control'),
  // Calls of agents to the app (docs/calls.md): the switch.
  'GET /admin/calls': cap('settings.read'),
  'PUT /admin/calls': cap('settings.manage'),

  // Plans (card #2): new surfaces, enforced by capability in both modes (S-02).
  'GET /admin/plans/state': cap('plans.read'),
  'PUT /admin/plans/state': cap('plans.manage'),
  'GET /admin/plans': cap('plans.read'),
  // The verbatim order is decrypted here only for plans.manage and the plan's console requester.
  'GET /admin/plans/:id': cap('plans.read'),
  'GET /admin/plans/:id/journal': cap('plans.read'),
  'GET /admin/plans/:id/checks': cap('plans.read'),
  'GET /admin/plans/:id/revisions/:rev': cap('plans.read'),
  'POST /admin/plans/:id/steps/:step/review': cap('plans.review'),
  'POST /admin/plans/:id/steps/:step/decline': cap('plans.review'),
  'POST /admin/plans/:id/complaints': cap('plans.review'),
  'POST /admin/plans/:id/decisions/:key/override': cap('plans.review'),
  'POST /admin/plans/:id/coordinator': cap('plans.manage'),
  'POST /admin/plans/:id/cancel': cap('plans.manage'),
  'POST /admin/plans/:id/force-close': cap('plans.manage'),
  'POST /admin/plans/:id/archive': cap('plans.manage'),
};

/** Path prefixes this inventory is responsible for. */
export const GOVERNED_PREFIXES = ['/admin/'] as const;

/**
 * Whether a registered route pattern must carry an inventory entry. `/admin`
 * itself (no trailing segment) is included so a route mounted exactly at the
 * prefix cannot slip through.
 */
export function isGovernedRoute(url: string): boolean {
  return GOVERNED_PREFIXES.some((prefix) => url === prefix.slice(0, -1) || url.startsWith(prefix));
}

/**
 * The inventory key for a registered route. `HEAD` resolves to its `GET` entry
 * because Fastify derives head routes from get routes and never lets them
 * diverge.
 */
export function routeKey(method: string, url: string): string {
  return `${method === 'HEAD' ? 'GET' : method} ${url}`;
}

export function guardForRoute(method: string, url: string): RouteGuard | undefined {
  return ROUTE_CAPABILITIES[routeKey(method, url)];
}
