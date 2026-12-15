import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerAgentRoomChatRoutes } from '../../../src/routes/agent-room-chat.js';
import { AgentRoomChat } from '../../../src/services/agent-room-chat/index.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import { workingSessionIds } from '../../../src/services/agent-room-chat/live-view.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { registerCapabilityStack } from '../../helpers/capability-stack.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import type { RouteContext } from '../../../src/routes/index.js';

const apps: ReturnType<typeof Fastify>[] = [];
const DIRECTORY = {
  enabled: true,
  rooms: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Ops', status: 'open', members: [] }],
  has_more: false,
  next_offset: null,
};

async function appFor(role: string) {
  const app = Fastify();
  apps.push(app);
  await registerCapabilityStack(app, { role, mode: 'strict' });
  registerAgentRoomChatRoutes(app, { db: createDbFake(), env: loadTestEnv(), keyring: testKeyring() } as unknown as RouteContext);
  return app;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

describe('GET /admin/agent-messaging/chats details', () => {
  it('keeps the default output byte-identical and passes no details', async () => {
    const list = vi.spyOn(AgentRoomChat.prototype, 'list').mockResolvedValue(DIRECTORY as never);
    const app = await appFor('owner');
    for (const url of ['/admin/agent-messaging/chats', '/admin/agent-messaging/chats?view=active', '/admin/agent-messaging/chats?view=all']) {
      const res = await app.inject(url);
      expect(res.body).toBe(JSON.stringify(DIRECTORY));
    }
    for (const call of list.mock.calls) expect(call).toHaveLength(3);
  });

  it('passes the kind filter and the details with it, for any view', async () => {
    const list = vi.spyOn(AgentRoomChat.prototype, 'list').mockResolvedValue(DIRECTORY as never);
    vi.spyOn(AgentPortalService.prototype, 'isEnabled').mockResolvedValue(true);
    vi.spyOn(AgentPortalService.prototype, 'listAgentsSnapshot').mockResolvedValue({ sessions: [] } as never);
    const app = await appFor('owner');
    await app.inject('/admin/agent-messaging/chats?view=all&filter=groups');
    await app.inject('/admin/agent-messaging/chats?view=live&filter=projects');
    expect(list.mock.calls.map((call) => [call[2], call[4]])).toEqual([['all', 'groups'], ['live', 'projects']]);
    expect(list.mock.calls[0]![3]).toEqual({ working: new Set(), reveal: true });
  });

  it.each(['live', 'history'])('passes working ids and the reveal grant for view=%s', async (view) => {
    const list = vi.spyOn(AgentRoomChat.prototype, 'list').mockResolvedValue(DIRECTORY as never);
    vi.spyOn(AgentPortalService.prototype, 'isEnabled').mockResolvedValue(true);
    vi.spyOn(AgentPortalService.prototype, 'listAgentsSnapshot').mockResolvedValue({
      sessions: [{ id: 's1', activity: { state: 'working' } }, { id: 's2', activity: { state: 'idle' } }],
    } as never);
    await (await appFor('owner')).inject(`/admin/agent-messaging/chats?view=${view}`);
    await (await appFor('viewer')).inject(`/admin/agent-messaging/chats?view=${view}`);
    expect(list.mock.calls[0]![3]).toEqual({ working: new Set(['s1']), reveal: true });
    expect(list.mock.calls[1]![3]).toEqual({ working: new Set(['s1']), reveal: false });
  });
});

describe('workingSessionIds', () => {
  it('is empty when the portal is off and null when the source fails', async () => {
    expect(await workingSessionIds({ isEnabled: async () => false, listAgentsSnapshot: async () => ({ sessions: [] }) })).toEqual(new Set());
    expect(await workingSessionIds({ isEnabled: async () => true, listAgentsSnapshot: async () => { throw new Error('x'); } })).toBeNull();
  });
});
