/**
 * The promise made to every installation in the field: upgrading into
 * `compatible` mode changes nothing about who can do what.
 *
 * That is not a claim to assert in a changelog and hope for. This project
 * cannot enumerate its deployments, cannot warn their operators, and cannot
 * roll a bad upgrade back for them — an installation whose whole team sits at
 * `viewer` is the predictable result of shipping a product where roles decided
 * almost nothing, and `strict` would lock those people out of their own
 * orchestrator. So the claim is proven here exhaustively rather than sampled:
 * every role against every route in the inventory, through the real plugin and
 * the real `onRoute` wiring, with the pre-matrix rules as the oracle.
 *
 * The oracle is deliberately dumb, because the old behavior was: two roles
 * could do everything, one flat list of 33 routes was withheld from everyone
 * else, and the remaining 181 guarded routes were open to any authenticated
 * account. It covers the routes that existed then (`PRE_MATRIX_ROUTES`); every
 * route added since is held to the matrix in both modes, and that is checked
 * here too.
 *
 * `strict`'s own behavior is pinned by `capability-matrix.test.ts`; what this
 * file adds is that turning it on is a *decision*, not a side effect of
 * upgrading.
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { requestIdPlugin } from '../../../src/http/plugins/request-id.js';
import { registerCapabilityStack } from '../../helpers/capability-stack.js';
import { VALID_ACCESS_LEVELS } from '../../../src/services/admin-auth.js';
import { ROUTE_CAPABILITIES } from '../../../src/security/route-capabilities.js';
import {
  ALWAYS_ENFORCED,
  effectiveCapabilities,
  legacyAllows,
  LEGACY_OWNER_ADMIN_ROUTES,
  predatesMatrix,
} from '../../../src/security/authorization-mode.js';
import { capabilitiesForRole, roleHasCapability } from '../../../src/security/capabilities.js';

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** Every inventory entry, as a method + Fastify URL pattern. */
const INVENTORY = Object.entries(ROUTE_CAPABILITIES).map(([key, guard]) => {
  const gap = key.indexOf(' ');
  return { key, method: key.slice(0, gap), url: key.slice(gap + 1), guard };
});

/**
 * The capabilities compatibility does not relax, and the routes carrying them.
 * Excluded from the no-op proof because they are the documented exceptions —
 * and each is exercised on its own below rather than skipped quietly.
 */
const ALWAYS_ENFORCED_ROUTES = new Set(
  INVENTORY.filter(
    (route) =>
      route.guard.kind !== 'public' &&
      (ALWAYS_ENFORCED as readonly string[]).includes(route.guard.capability),
  ).map((route) => route.key),
);

/**
 * An app serving the whole inventory, so the capability layer decides against
 * the real route table rather than a handful of representative URLs.
 */
async function inventoryApp(options: {
  role: string;
  mode: 'compatible' | 'strict';
  onWouldDeny?: (record: { role: string; capability: string; route: string }) => void;
}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  apps.push(app);
  await app.register(requestIdPlugin);
  await registerCapabilityStack(app, {
    role: options.role,
    mode: options.mode,
    onWouldDeny: options.onWouldDeny,
  });
  await app.register(envelopePlugin);

  for (const route of INVENTORY) {
    // A bootstrap-classified route must carry a gate of its own or the plugin
    // refuses to start. On a set-up installation that gate demands a session,
    // and every caller here has one, so it passes through to the capability
    // decision — which is what this file measures.
    const preHandler =
      route.guard.kind === 'capability-after-bootstrap' ? [async (): Promise<void> => {}] : [];
    app.route({
      method: route.method as 'GET',
      url: route.url,
      preHandler,
      handler: async () => ({ reached: 'handler' }),
    });
  }
  await app.ready();
  return app;
}

/** What the pre-matrix installation would have answered. */
function legacyStatus(role: string, key: string): 200 | 403 {
  if (role === 'owner' || role === 'admin') return 200;
  return LEGACY_OWNER_ADMIN_ROUTES.has(key) ? 403 : 200;
}

describe('compatible mode reproduces the pre-matrix installation', () => {
  for (const role of VALID_ACCESS_LEVELS) {
    it(`answers every route exactly as it did before the matrix, for ${role}`, async () => {
      const app = await inventoryApp({ role, mode: 'compatible' });

      const wrong: string[] = [];
      let probed = 0;
      for (const route of INVENTORY) {
        if (route.guard.kind === 'public') continue;
        if (ALWAYS_ENFORCED_ROUTES.has(route.key)) continue;
        if (!predatesMatrix(route.key)) continue;
        probed += 1;

        const response = await app.inject({
          method: route.method as 'GET',
          url: route.url.replace(/:[A-Za-z0-9_]+/g, '1'),
        });
        const expected = legacyStatus(role, route.key);
        const actual = response.statusCode === 403 ? 403 : 200;
        if (actual !== expected) {
          wrong.push(`${route.key}: expected ${expected}, got ${response.statusCode}`);
        }
      }

      expect(wrong, `${role} would see behavior change on upgrade`).toEqual([]);
      // A proof by exhaustion is only a proof if the loop ran. Pinning the
      // count keeps a filter bug from turning this into a green no-op, and
      // makes the coverage visible: every guarded route bar the two the
      // exceptions cover, checked for every role.
      expect(probed).toBe(
        INVENTORY.filter(
          (route) =>
            route.guard.kind !== 'public' &&
            !ALWAYS_ENFORCED_ROUTES.has(route.key) &&
            predatesMatrix(route.key),
        ).length,
      );
      expect(probed).toBeGreaterThan(150);
    });
  }

  for (const role of VALID_ACCESS_LEVELS) {
    it(`holds every route added after the matrix to the matrix, for ${role}`, async () => {
      // These routes had no pre-matrix caller, so `compatible` has nothing to
      // keep for them: they answer exactly as under `strict`.
      const seen: Array<{ role: string; capability: string; route: string }> = [];
      const app = await inventoryApp({ role, mode: 'compatible', onWouldDeny: (r) => seen.push(r) });
      const wrong: string[] = [];
      let probed = 0;
      for (const route of INVENTORY) {
        if (route.guard.kind === 'public' || predatesMatrix(route.key)) continue;
        probed += 1;
        const response = await app.inject({
          method: route.method as 'GET',
          url: route.url.replace(/:[A-Za-z0-9_]+/g, '1'),
        });
        const expected = roleHasCapability(role, route.guard.capability) ? 200 : 403;
        const actual = response.statusCode === 403 ? 403 : 200;
        if (actual !== expected) wrong.push(`${route.key}: expected ${expected}, got ${response.statusCode}`);
      }
      expect(wrong, `${role} reaches a newer route the matrix refuses`).toEqual([]);
      expect(probed).toBeGreaterThan(250);
      // A refusal is real here, so it is not recorded as one strict would make.
      expect(seen).toEqual([]);
    });
  }

  it('refuses a viewer the newer surfaces that compatible used to open', async () => {
    const app = await inventoryApp({ role: 'viewer', mode: 'compatible' });
    for (const [method, url] of [
      ['POST', '/admin/external-clients'],
      ['POST', '/admin/provider-keys'],
      ['POST', '/admin/engines/codex/destroy'],
      ['POST', '/admin/host-spawn/state'],
      ['GET', '/admin/transfers/1/content'],
      ['POST', '/admin/hosts/insecure/window'],
    ] as const) {
      const response = await app.inject({ method, url });
      expect(response.statusCode, `${method} ${url}`).toBe(403);
    }
  });

  it('withholds exactly the 26 remaining routes the old gates covered, and no more', () => {
    // Guards the oracle itself: if someone adds a route to the legacy set to
    // make a test pass, the count moves and this fails.
    expect(LEGACY_OWNER_ADMIN_ROUTES.size).toBe(26);
    const unknown = [...LEGACY_OWNER_ADMIN_ROUTES].filter(
      (key) => !(key in ROUTE_CAPABILITIES),
    );
    expect(unknown, 'a legacy route that no longer exists in the inventory').toEqual([]);
  });

  it('leaves owner and admin able to reach everything, as before', async () => {
    for (const role of ['owner', 'admin']) {
      const app = await inventoryApp({ role, mode: 'compatible' });
      for (const route of INVENTORY) {
        if (route.guard.kind === 'public') continue;
        const response = await app.inject({
          method: route.method as 'GET',
          url: route.url.replace(/:[A-Za-z0-9_]+/g, '1'),
        });
        expect(response.statusCode, `${role} ${route.key}`).not.toBe(403);
      }
    }
  });
});

describe('what the console is told it may do', () => {
  /**
   * Enforcement and the console's capability list are two independent
   * derivations: the guard consults `legacyAllows` per route, while
   * `effectiveCapabilities` scans the inventory for capabilities that still
   * have a reachable route. Nothing forces them to agree, and disagreement in
   * one direction is silent — a control that vanishes for a role the server
   * would happily have served produces no 403, no log line, and no failing
   * request. It just looks like the feature was removed, which is exactly the
   * upgrade experience compatible mode exists to prevent.
   *
   * Only the under-grant direction is checked. Over-granting is deliberate and
   * documented: a button that 403s is the behavior these installations already
   * have, and hiding one is the regression.
   */
  for (const role of VALID_ACCESS_LEVELS) {
    it(`never hides a control compatible mode would serve, for ${role}`, () => {
      const granted = new Set(effectiveCapabilities(role, 'compatible'));
      const hidden: string[] = [];

      for (const route of INVENTORY) {
        if (route.guard.kind === 'public') continue;
        if (ALWAYS_ENFORCED_ROUTES.has(route.key)) continue;
        // Bootstrap routes are open only before the first owner exists — i.e.
        // when there is no session to show a control to. They are not a
        // control the console can hide, and counting them would demand
        // `users.manage` be offered to every role on the strength of
        // `POST /admin/setup/owner`.
        if (route.guard.kind === 'capability-after-bootstrap') continue;
        if (!predatesMatrix(route.key)) continue;
        if (!legacyAllows(role, route.key)) continue;
        if (!granted.has(route.guard.capability)) {
          hidden.push(`${route.key} needs ${route.guard.capability}`);
        }
      }

      expect(hidden, `${role} would lose a control the server still serves`).toEqual([]);
    });
  }

  it('still hides what compatibility genuinely cannot reach', () => {
    // The other half: capabilities whose every route is in the legacy set are
    // unreachable for a viewer, so the console must not offer them. Without
    // this, "never hide anything" would be satisfiable by granting everything.
    const granted = new Set(effectiveCapabilities('viewer', 'compatible'));

    // The five surfaces the old console hand-gated on `owner|admin`. A viewer
    // never saw these controls, so compatibility must not start showing them.
    expect(granted.has('users.manage')).toBe(false);
    expect(granted.has('secrets.manage')).toBe(false);
    expect(granted.has('secrets.reveal')).toBe(false);
    expect(granted.has('agent_portal.manage')).toBe(false);
    expect(granted.has('agent_messaging.manage')).toBe(false);
    // And the posture switch, and the transitions the old gate covered.
    expect(granted.has('security.manage_authorization')).toBe(false);
    expect(granted.has('hosts.security_transition')).toBe(false);

    // What a viewer plainly could do before, it is still offered.
    expect(granted.has('settings.manage')).toBe(true);
    expect(granted.has('hosts.manage')).toBe(true);
    expect(granted.has('content.manage')).toBe(true);
    expect(granted.has('keys.manage')).toBe(true);

    // `memory.write` is no longer offered. The six old gates never covered the
    // per-scope `DELETE /admin/shared-memories/:slug` and
    // `DELETE /admin/mcp/memories/:id`, so a viewer could delete shared and MCP
    // memories before the matrix. Both routes are gone; every remaining
    // `memory.write` route is either in the legacy set or newer than the
    // matrix, and so refused to a viewer in both modes.
    expect(granted.has('memory.write')).toBe(false);
    expect(capabilitiesForRole('viewer')).not.toContain('memory.write');
  });

  it('reports the matrix unchanged under strict', () => {
    expect([...effectiveCapabilities('viewer', 'strict')]).toEqual([
      ...capabilitiesForRole('viewer'),
    ]);
  });
});

describe('the exceptions are exceptions, not holes', () => {
  it('enforces the always-enforced capabilities even under compatible', async () => {
    const app = await inventoryApp({ role: 'viewer', mode: 'compatible' });
    for (const key of ALWAYS_ENFORCED_ROUTES) {
      const route = INVENTORY.find((candidate) => candidate.key === key)!;
      const response = await app.inject({
        method: route.method as 'GET',
        url: route.url.replace(/:[A-Za-z0-9_]+/g, '1'),
      });
      // Workflow reports are deliberately readable by viewers in both modes;
      // enforcing that capability must not turn its read grant into a denial.
      // Plans are read by every role too (plans.read); the decrypted order needs plans.manage or the requester.
      const workflowRead = key.startsWith('GET /admin/workflow-') || key.startsWith('GET /admin/plans');
      expect(response.statusCode, `${key} must not be relaxed by compatible mode`).toBe(workflowRead ? 200 : 403);
    }
  });

  it('covers the posture switch itself, so no account can relax its own fleet', () => {
    // The failure this prevents: `security.manage_authorization` folded into
    // `settings.manage`, which compatible mode grants to everyone — leaving a
    // viewer able to flip the fleet to compatible and back.
    //
    // The agent-session routes were named here while `compatible` still opened
    // every route added after the matrix unless its capability was
    // always-enforced. `predatesMatrix` now holds those routes to the matrix
    // anyway; the list stays so a capability is never relaxed on any route.
    expect([...ALWAYS_ENFORCED_ROUTES].sort()).toEqual([
      'GET /admin/chat/status',
      'GET /admin/chat/module',
      'GET /admin/chat/conversations',
      'POST /admin/chat/conversations',
      'GET /admin/chat/conversations/:id',
      'PATCH /admin/chat/conversations/:id',
      'DELETE /admin/chat/conversations/:id',
      'POST /admin/chat/conversations/:id/messages',
      'POST /admin/chat/conversations/:id/messages/:mid/retry',
      'POST /admin/chat/conversations/:id/branch',
      'GET /admin/chat/conversations/:id/files.zip',
      'GET /admin/chat/documents/:id',
      'PUT /admin/chat/documents/:id',
      'POST /admin/chat/documents/:id/project',
      'POST /admin/chat/documents/:id/handover',
      'GET /admin/chat/agents',
      'GET /admin/chat/documents/:id/view',
      'GET /admin/chat/documents/:id/download',
      'GET /admin/chat/conversations/:id/export',
      'GET /admin/chat/search',
      'POST /admin/chat/import',
      'POST /admin/chat/import/known',
      'GET /admin/chat/projects',
      'POST /admin/chat/projects',
      'GET /admin/chat/projects/:id',
      'PATCH /admin/chat/projects/:id',
      'DELETE /admin/chat/projects/:id',
      'DELETE /admin/chat/projects/:id/files/:file',
      'POST /admin/chat/projects/:id/fleet',
      'DELETE /admin/chat/projects/:id/fleet',
      'GET /admin/chat/tasks',
      'POST /admin/chat/tasks',
      'PUT /admin/chat/tasks/:id',
      'DELETE /admin/chat/tasks/:id',
      'POST /admin/chat/tasks/:id/run',
      'POST /admin/chat/tasks/preview',
      'GET /admin/chat/push',
      'POST /admin/chat/push',
      'DELETE /admin/chat/push',
      'POST /admin/chat/push/test',
      'POST /admin/chat/voice/prepare',
      'GET /admin/chat/voice/session',
      'GET /admin/chat/files/:id/preview',
      'GET /admin/chat/files/:id/pages/:page',
      'POST /admin/chat/actions/:id/decision',
      'POST /admin/chat/conversations/:id/seen',
      'GET /admin/chat/runs/:id/events',
      'POST /admin/chat/runs/:id/stop',
      'POST /admin/chat/files',
      'GET /admin/chat/files/:id',
      'DELETE /admin/chat/files/:id',
      'GET /admin/chat/memories',
      'POST /admin/chat/memories',
      'PATCH /admin/chat/memories/:id',
      'DELETE /admin/chat/memories/:id',
      'GET /admin/chat/recaps',
      'DELETE /admin/chat/recaps/:id',
      'GET /admin/chat/settings',
      'PUT /admin/chat/settings',
      'PUT /admin/browser/state',
      'GET /admin/browser/tasks',
      'POST /admin/browser/tasks/:id/close',
      'POST /admin/browser/takeovers',
      'POST /admin/browser/takeovers/:id/release',
      'GET /admin/browser/display',
      'PUT /admin/connectors/config',
      'POST /admin/agent-supervisor/state',
      'POST /admin/agent-supervisor/pause',
      'GET /admin/workflow-definitions/state',
      'POST /admin/workflow-definitions/state',
      'GET /admin/workflow-definitions',
      'POST /admin/workflow-definitions',
      'GET /admin/workflow-definitions/:id',
      'GET /admin/workflow-definitions/:id/versions',
      'GET /admin/workflow-definitions/:id/versions/:version',
      'POST /admin/workflow-definitions/:id/revise',
      'POST /admin/workflow-definitions/:id/archive',
      'POST /admin/workflow-definitions/:id/restore',
      'POST /admin/workflow-definitions/:id/revert',
      'GET /admin/workflow-runs',
      'POST /admin/workflow-runs',
      'GET /admin/workflow-runs/:id',
      'GET /admin/workflow-runs/:id/events',
      'GET /admin/workflow-runs/:id/report',
      'GET /admin/workflow-runs/:id/tasks/:taskId',
      'POST /admin/workflow-runs/:id/control',
      'POST /admin/workflow-runs/:id/prepare-cancel',
      'POST /admin/agent-messaging/chats/create',
      'POST /admin/agent-messaging/chats/manage',
      'POST /admin/agent-messaging/chats/send',
      'POST /admin/agent-messaging/chats/:roomId/attachments',
      'POST /admin/agent-messaging/chats/:roomId/attachments/:attachmentId/chunks',
      'POST /admin/agent-messaging/chats/:roomId/attachments/:attachmentId/seal',
      'POST /admin/agent-messaging/chats/:roomId/events/:eventId/reactions',
      'POST /admin/agent-messaging/chats/:roomId/events/:eventId/pin',
      'DELETE /admin/agent-messaging/chats/:roomId/attachments/:attachmentId',
      'POST /admin/agent-sessions/:id/attachments',
      'POST /admin/agent-sessions/:id/attachments/:attachmentId/chunks',
      'POST /admin/agent-sessions/:id/attachments/:attachmentId/seal',
      'GET /admin/agent-sessions/:id/attachments/:attachmentId',
      'GET /admin/agent-sessions/:id/attachments/:attachmentId/content',
      'DELETE /admin/agent-sessions/:id/attachments/:attachmentId',

      'DELETE /admin/chatty/conversations/:generation',
      'DELETE /admin/chatty/session',
      'GET /admin/chatty/conversations',
      'GET /admin/chatty/conversations/:generation',
      'GET /admin/chatty/events',
      'GET /admin/chatty/session',
      'GET /admin/chatty/settings',
      'GET /admin/chatty/sources/:id',
      'GET /admin/chatty/starters',
      'GET /admin/chatty/status',
      'POST /admin/chatty/actions/:id/decision',
      'POST /admin/chatty/conversations',
      'POST /admin/chatty/messages',
      'POST /admin/chatty/proposals/verify',
      'POST /admin/chatty/runs/:id/answer',
      'POST /admin/chatty/runs/:id/cancel',
      'PUT /admin/chatty/selection',
      'PUT /admin/chatty/settings',
      'DELETE /admin/schedules/:id',
      'DELETE /admin/agent-messaging/groups/:slug',
      'GET /admin/agent-sessions/:id/events',
      'GET /admin/agent-sessions/events',
      'GET /admin/authorization',
      'GET /admin/daemon-sessions/:id',
      'GET /admin/advisor/sessions/:id',
      'PATCH /admin/agent-messaging/addresses/:id',
      'PATCH /admin/schedules/:id',
      'POST /admin/agent-messaging/addresses/:id/enabled',
      'POST /admin/agent-messaging/conversations/:id/cancel',
      'POST /admin/agent-messaging/groups',
      'POST /admin/agent-messaging/messages/:id/discard',
      'POST /admin/agent-messaging/messages/:id/fresh-start',
      'POST /admin/agent-messaging/messages/:id/quota-retry',
      'POST /admin/agent-messaging/messages/:id/redrive',
      'POST /admin/agent-messaging/publish',
      'POST /admin/agent-messaging/scopes/state',
      'POST /admin/agent-messaging/scopes/resolve',
      'POST /admin/agent-messaging/state',
      'POST /admin/agent-portal/state',
      'POST /admin/agent-sessions/:id/stop',
      'POST /admin/agent-sessions/:id/close',
      'POST /admin/agent-sessions/:id/close/force',
      'POST /admin/agent-sessions/:id/messages',
      'POST /admin/agent-sessions/:id/messages/:messageId/cancel',
      'POST /admin/agent-sessions/:id/notices/resolve',
      'POST /admin/agent-sessions/:id/attention/dismiss',
      'POST /admin/agent-sessions/:id/important/acknowledge',
      'POST /admin/agent-sessions/:id/prompts/:promptId/answer',
      'POST /admin/agent-sessions/:id/receiver/verify',
      'POST /admin/authorization',
      'POST /admin/communicators/:id/disconnect',
      'POST /admin/communicators/:id/terminate',
      'POST /admin/daemon-sessions',
      'POST /admin/daemon-sessions/:id/messages',
      'POST /admin/daemon-sessions/:id/permission-mode',
      'POST /admin/daemon-sessions/:id/stop',
      'POST /admin/advisor/sessions/:id/close',
      'POST /admin/quota-stops/:id/dismiss',
      'POST /admin/quota-stops/:id/resume',
      'POST /admin/schedules',
      'POST /admin/watchdogs',
      'POST /admin/watchdogs/:id/disable',
      'PUT /admin/daemon-sessions/:id/standing',
      'PUT /admin/hosts/:id/daemon',
      // `secrets.manage` (always enforced since the per-host secret scope):
      // owner/admin only in the matrix, exactly as the legacy gate had it.
      'DELETE /admin/secrets/:id',
      'PATCH /admin/secrets/:id',
      'POST /admin/secrets',
      'POST /admin/secrets/state',
      'PUT /admin/hosts/:id/secret-scope',
      // Console provider sign-in (`auth.login`): new, no legacy caller.
      'POST /admin/accounts/logins',
      'GET /admin/accounts/logins/:id',
      'POST /admin/accounts/logins/:id/code',
      'POST /admin/accounts/logins/:id/retry',
      'DELETE /admin/accounts/logins/:id',
      // `hosts.security_transition` (always enforced so turning VIP on can
      // raise its floor to it): the routes that predate the matrix sit in the legacy set.
      'DELETE /admin/hosts/:id',
      'POST /admin/hosts/:id/engines',
      'POST /admin/hosts/:id/rotate-key',
      'POST /admin/hosts/:id/rescue-identity',
      'POST /admin/hosts/:id/secure',
      'POST /admin/hosts/register',
      // Plans (card #2): new surfaces with no legacy caller (S-02).
      'GET /admin/plans/state',
      'PUT /admin/plans/state',
      'GET /admin/plans',
      'GET /admin/plans/:id',
      'GET /admin/plans/:id/journal',
      'GET /admin/plans/:id/checks',
      'GET /admin/plans/:id/revisions/:rev',
      'POST /admin/plans/:id/steps/:step/review',
      'POST /admin/plans/:id/steps/:step/decline',
      'POST /admin/plans/:id/complaints',
      'POST /admin/plans/:id/decisions/:key/override',
      'POST /admin/plans/:id/coordinator',
      'POST /admin/plans/:id/cancel',
      'POST /admin/plans/:id/force-close',
      'POST /admin/plans/:id/archive',
    ].sort());
  });
});

describe('the dry-run record', () => {
  it('names what strict would refuse, without refusing it', async () => {
    const seen: Array<{ role: string; capability: string; route: string }> = [];
    const app = await inventoryApp({ role: 'viewer', mode: 'compatible', onWouldDeny: (r) => seen.push(r) });

    // Open before the matrix, refused by it: a viewer holds `settings.read`
    // but not `settings.manage`.
    const response = await app.inject({ method: 'POST', url: '/admin/auto-update' });
    expect(response.statusCode).not.toBe(403);
    expect(seen).toContainEqual({
      role: 'viewer',
      capability: 'settings.manage',
      route: 'POST /admin/auto-update',
    });
  });

  it('stays quiet for a request the matrix would have allowed anyway', async () => {
    const seen: Array<{ role: string; capability: string; route: string }> = [];
    const app = await inventoryApp({ role: 'viewer', mode: 'compatible', onWouldDeny: (r) => seen.push(r) });

    const response = await app.inject({ method: 'GET', url: '/admin/auto-update' });
    expect(response.statusCode).not.toBe(403);
    expect(seen).toEqual([]);
  });

  it('records nothing at all under strict, where denials are real', async () => {
    const seen: Array<{ role: string; capability: string; route: string }> = [];
    const app = await inventoryApp({ role: 'viewer', mode: 'strict', onWouldDeny: (r) => seen.push(r) });

    const response = await app.inject({ method: 'POST', url: '/admin/auto-update' });
    expect(response.statusCode).toBe(403);
    expect(seen).toEqual([]);
  });
});
