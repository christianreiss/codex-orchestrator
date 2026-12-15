import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerAgentChatRoutes } from '../../../src/routes/agent-chat.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import { CompanionRemote } from '../../../src/services/companion/remote.js';
import { registerCapabilityStack } from '../../helpers/capability-stack.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const SESSION = '11111111-1111-4111-8111-111111111111';
const URL = `/admin/agent-sessions/${SESSION}/important/acknowledge`;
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

describe('POST /admin/agent-sessions/:id/important/acknowledge', () => {
  function stubPortal() {
    vi.spyOn(AgentPortalService.prototype, 'isEnabled').mockResolvedValue(true);
    vi.spyOn(AgentPortalService.prototype, 'listEvents').mockResolvedValue({} as never);
    vi.spyOn(CompanionRemote.prototype, 'find').mockResolvedValue(null as never);
    return vi.spyOn(AgentPortalService.prototype, 'acknowledgeImportant').mockResolvedValue({ cursor: 12 } as never);
  }

  it('acknowledges the message as the console operator', async () => {
    const acknowledge = stubPortal();
    const res = await (await appFor('admin')).inject({ method: 'POST', url: URL, payload: { event_cursor: 9 } });
    expect(res.statusCode).toBe(200);
    expect(acknowledge).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'admin', user: expect.objectContaining({ id: 7 }) }),
      SESSION, 9,
    );
  });

  it('refuses an account without agent_portal.manage and a malformed body', async () => {
    const acknowledge = stubPortal();
    const viewer = await (await appFor('viewer')).inject({ method: 'POST', url: URL, payload: { event_cursor: 9 } });
    expect(viewer.statusCode).toBe(403);
    for (const payload of [{}, { event_cursor: 0 }, { event_cursor: '9' }, { event_cursor: 9, extra: true }]) {
      const bad = await (await appFor('admin')).inject({ method: 'POST', url: URL, payload });
      expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    }
    expect(acknowledge).not.toHaveBeenCalled();
  });
});
