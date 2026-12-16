import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerAgentChatRoutes } from '../../../src/routes/agent-chat.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import { CompanionRemote } from '../../../src/services/companion/remote.js';
import { registerCapabilityStack } from '../../helpers/capability-stack.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const SESSION = '11111111-1111-4111-8111-111111111111';
const NOTICE = '33333333-3333-4333-8333-333333333333';
const EVENT = '44444444-4444-4444-8444-444444444444';
const URL = `/admin/agent-sessions/${SESSION}/notices/resolve`;
const apps: ReturnType<typeof Fastify>[] = [];

async function appFor(role: string | null) {
  const app = Fastify();
  apps.push(app);
  await registerCapabilityStack(app, { role, userId: 7, mode: 'strict' });
  const ctx = { db: {}, env: loadTestEnv(), keyring: testKeyring() } as unknown as RouteContext;
  await registerAgentChatRoutes(app, ctx);
  return app;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

describe('POST /admin/agent-sessions/:id/notices/resolve', () => {
  function stubPortal() {
    vi.spyOn(AgentPortalService.prototype, 'isEnabled').mockResolvedValue(true);
    vi.spyOn(AgentPortalService.prototype, 'listEvents').mockResolvedValue({} as never);
    vi.spyOn(CompanionRemote.prototype, 'find').mockResolvedValue(null as never);
    return vi.spyOn(AgentPortalService.prototype, 'resolveNotice').mockResolvedValue({ cursor: 9 } as never);
  }

  it('resolves the notice as the console operator', async () => {
    const resolve = stubPortal();
    const res = await (await appFor('admin')).inject({
      method: 'POST', url: URL, payload: { notice_id: NOTICE, client_event_id: EVENT },
    });
    expect(res.statusCode).toBe(200);
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'admin', user: expect.objectContaining({ id: 7 }) }),
      SESSION, NOTICE, EVENT,
    );
  });

  it('refuses an account without agent_portal.manage and a malformed body', async () => {
    const resolve = stubPortal();
    const viewer = await (await appFor('viewer')).inject({
      method: 'POST', url: URL, payload: { notice_id: NOTICE, client_event_id: EVENT },
    });
    expect(viewer.statusCode).toBe(403);
    const bad = await (await appFor('admin')).inject({ method: 'POST', url: URL, payload: { notice_id: 'nope' } });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe('POST /admin/agent-sessions/:id/attention/dismiss', () => {
  const url = `/admin/agent-sessions/${SESSION}/attention/dismiss`;
  function stubPortal() {
    vi.spyOn(AgentPortalService.prototype, 'isEnabled').mockResolvedValue(true);
    vi.spyOn(AgentPortalService.prototype, 'listEvents').mockResolvedValue({} as never);
    vi.spyOn(CompanionRemote.prototype, 'find').mockResolvedValue(null as never);
    return vi.spyOn(AgentPortalService.prototype, 'dismissApproval').mockResolvedValue({ dismissed: true } as never);
  }

  it('dismisses as the console operator', async () => {
    const dismiss = stubPortal();
    const res = await (await appFor('admin')).inject({ method: 'POST', url, payload: { event_cursor: 12 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ dismissed: true });
    expect(dismiss).toHaveBeenCalledWith(expect.objectContaining({ kind: 'admin' }), SESSION, 12);
  });

  it('refuses an account without agent_portal.manage and a malformed body', async () => {
    const dismiss = stubPortal();
    const viewer = await (await appFor('viewer')).inject({ method: 'POST', url, payload: { event_cursor: 12 } });
    expect(viewer.statusCode).toBe(403);
    const bad = await (await appFor('admin')).inject({ method: 'POST', url, payload: { event_cursor: 'x' } });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    expect(dismiss).not.toHaveBeenCalled();
  });
});
