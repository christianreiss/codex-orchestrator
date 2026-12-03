import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerAdminAgentSessionsRoutes } from '../../../src/routes/admin/agent-sessions/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { AdminAuthService } from '../../../src/services/admin-auth.js';
import { AdminEventsService } from '../../../src/services/admin-events.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import * as sessionWork from '../../../src/services/agent-session-work.js';
import { ConflictError, NotFoundError } from '../../../src/http/errors.js';
import { registerCapabilityStack } from '../../helpers/capability-stack.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const SESSION = '11111111-1111-4111-8111-111111111111';
const MESSAGE = '22222222-2222-4222-8222-222222222222';
const URL = `/admin/agent-sessions/${SESSION}/messages/${MESSAGE}/cancel`;
const apps: ReturnType<typeof Fastify>[] = [];

async function appFor(role: string | null) {
  const app = Fastify();
  apps.push(app);
  await registerCapabilityStack(app, { role, userId: 7, mode: 'strict' });
  const ctx = { db: {}, env: loadTestEnv(), keyring: testKeyring() } as unknown as RouteContext;
  await registerAdminAgentSessionsRoutes(app, ctx);
  return app;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

describe('POST /admin/agent-sessions/:id/messages/:messageId/cancel', () => {
  it('withdraws a queued message as the console operator and audits it', async () => {
    const cancel = vi
      .spyOn(AgentPortalService.prototype, 'cancelMessage')
      .mockResolvedValue({ message_id: MESSAGE, status: 'canceled', terminal_reason: 'withdrawn', already_canceled: false });
    const record = vi.spyOn(AdminEventsService.prototype, 'record').mockResolvedValue({ createdAt: 'x' });
    const res = await (await appFor('admin')).inject({ method: 'POST', url: URL, payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'canceled', terminal_reason: 'withdrawn', already_canceled: false });
    expect(cancel).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'admin', user: expect.objectContaining({ id: 7 }) }),
      { sessionId: SESSION, messageId: MESSAGE },
    );
    expect(record).toHaveBeenCalledWith(
      { type: 'agent_portal.message.withdrawn', payload: { session_id: SESSION, message_id: MESSAGE, admin_user_id: 7 } },
      { broadcast: false },
    );
  });

  it('accepts an empty body and does not audit a repeat', async () => {
    vi.spyOn(AgentPortalService.prototype, 'cancelMessage').mockResolvedValue({ message_id: MESSAGE, status: 'canceled', already_canceled: true });
    const record = vi.spyOn(AdminEventsService.prototype, 'record').mockResolvedValue({ createdAt: 'x' });
    const res = await (await appFor('owner')).inject({ method: 'POST', url: URL });
    expect(res.statusCode).toBe(200);
    expect(res.json().already_canceled).toBe(true);
    expect(record).not.toHaveBeenCalled();
  });

  it('answers 409 for a message that is no longer queued and 404 for an unknown one', async () => {
    const cancel = vi.spyOn(AgentPortalService.prototype, 'cancelMessage');
    const record = vi.spyOn(AdminEventsService.prototype, 'record').mockResolvedValue({ createdAt: 'x' });
    const app = await appFor('owner');
    cancel.mockRejectedValueOnce(new ConflictError('Message can no longer be canceled', 'agent_message_not_cancelable', { status: 'accepted' }));
    const conflict = await app.inject({ method: 'POST', url: URL, payload: {} });
    expect(conflict.statusCode).toBe(409);
    expect(JSON.stringify(conflict.json())).toContain('agent_message_not_cancelable');
    cancel.mockRejectedValueOnce(new NotFoundError('Message not found', 'agent_message_not_found'));
    expect((await app.inject({ method: 'POST', url: URL, payload: {} })).statusCode).toBe(404);
    expect(record).not.toHaveBeenCalled();
  });

  it('rejects malformed ids (no handler stub: 500 here, 400 in the app) and refuses a viewer', async () => {
    const cancel = vi.spyOn(AgentPortalService.prototype, 'cancelMessage');
    expect((await (await appFor('owner')).inject({ method: 'POST', url: `/admin/agent-sessions/${SESSION}/messages/nope/cancel`, payload: {} })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await (await appFor('viewer')).inject({ method: 'POST', url: URL, payload: {} })).statusCode).toBe(403);
    expect(cancel).not.toHaveBeenCalled();
  });
});

describe('GET /admin/agent-sessions without agent_portal.reveal_transcript', () => {
  const session = {
    id: SESSION,
    host_id: 1,
    cwd: '/w',
    session_name: 'Build',
    task_title: 'Fix it',
    pending_prompt: { id: 'p', question: 'Drop the table?', options: ['yes'], choices: [], version: 1 },
    notices: [{ id: 1, summary: 'secret notice', severity: 'important', since: 't' }],
    attention: { summary: 'secret attention', since: 't' },
    needs_operator: { kind: 'question', since: 't', summary: 'Drop the table?', choices: ['yes'], prompt_id: 'p' },
  };
  const stub = () => {
    vi.spyOn(AdminAuthService.prototype, 'resolveSession').mockResolvedValue({ session: {}, user: { id: 7, accessLevel: 'viewer' } } as never);
    vi.spyOn(AgentPortalService.prototype, 'isEnabled').mockResolvedValue(true);
    vi.spyOn(AgentPortalService.prototype, 'listAgentsSnapshot').mockResolvedValue({ generated_at: 't', sessions: [session] } as never);
    vi.spyOn(AgentPortalService.prototype, 'timings').mockReturnValue({} as never);
    vi.spyOn(sessionWork, 'loadSessionWork').mockResolvedValue(new Map());
  };

  it('withholds question and summary text but keeps names', async () => {
    stub();
    const res = await (await appFor('viewer')).inject('/admin/agent-sessions');
    expect(res.statusCode).toBe(200);
    const [row] = res.json().sessions;
    expect(row.pending_prompt).toBeNull();
    expect(row.notices).toEqual([]);
    expect(row.attention).toEqual({ since: 't' });
    expect(row.needs_operator).toEqual({ kind: 'question', since: 't' });
    expect(row.session_name).toBe('Build');
    expect(JSON.stringify(row)).not.toMatch(/Drop the table|secret/u);
  });
});
