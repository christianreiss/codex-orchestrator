import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { finishObservationReport, registerAgentPortalAdminHostRoutes } from '../../../src/routes/agent-portal/admin-host.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { AgentCoordination } from '../../../src/services/agent-coordination/index.js';
import { WatchdogsService } from '../../../src/services/watchdogs.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import type { Database } from '../../../src/db/client.js';

const ID = 'a'.repeat(32);
// What a cxx 0.9.222 broker carries on Finish (agentportal/observations.go `finishBody`).
const carried = {
  observation_id: ID,
  engine: 'claude',
  failure: 'capacity',
  observed_at: '2026-11-29T10:00:00Z',
  binding_generation: 1,
  native_session_id: 'native-1',
  quota_limit: true,
  retry_not_before: '2026-11-29T15:00:00Z',
  account_id: 7,
};

describe('a Finish watchdog_observation', () => {
  it('maps to the activity report it stands for, and ignores what is not one', () => {
    expect(finishObservationReport(carried)).toEqual({
      last_progress_at: '2026-11-29T10:00:00Z',
      failure: 'capacity',
      observation_id: ID,
      native_session_id: 'native-1',
      quota_limit: true,
      retry_not_before: '2026-11-29T15:00:00Z',
      account_id: 7,
      binding_generation: 1,
    });
    // An unknown account (0) or generation is left out, not sent as a stamp.
    expect(finishObservationReport({ ...carried, account_id: 0, binding_generation: 0 })).not.toHaveProperty('account_id');
    expect(finishObservationReport({ ...carried, last_progress_at: '2026-11-29T09:59:00Z' })).toMatchObject({ last_progress_at: '2026-11-29T09:59:00Z' });
    // The exact JSON of agentportal/observations.go `Observation` (cxx 0.9.222): version and session_id
    // ride along, account_id is omitted when unknown (`omitempty`) and binding_generation is then 0.
    const wire = JSON.parse(JSON.stringify({ version: 1, observation_id: ID, session_id: 'sess-1', engine: 'claude', native_session_id: 'native-1',
      failure: 'capacity', quota_limit: true, last_progress_at: '2026-11-29T09:58:00Z', binding_generation: 0, observed_at: '2026-11-29T10:00:00Z' }));
    expect(finishObservationReport(wire)).toEqual({ last_progress_at: '2026-11-29T09:58:00Z', failure: 'capacity', observation_id: ID, native_session_id: 'native-1', quota_limit: true });
    for (const bad of [null, 'x', {}, { ...carried, observation_id: 'short' }, { ...carried, failure: 'weird' }, { ...carried, observed_at: undefined }])
      expect(finishObservationReport(bad)).toBeNull();
  });

  describe('on the Finish route', () => {
    const spies: Array<{ mockRestore(): void }> = [];
    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });
    async function finish(payload: Record<string, unknown>, activity: () => Promise<unknown>) {
      const order: string[] = [];
      const applied = vi.spyOn(WatchdogsService.prototype, 'activity').mockImplementation(async () => {
        order.push('activity');
        return (await activity()) as Awaited<ReturnType<WatchdogsService['activity']>>;
      });
      spies.push(
        applied,
        vi.spyOn(AgentPortalService.prototype, 'isEnabled').mockResolvedValue(false),
        vi.spyOn(AgentMessagingService.prototype, 'isEnabled').mockResolvedValue(true),
        vi.spyOn(AgentMessagingService.prototype, 'finishSession').mockImplementation(async () => {
          order.push('finish');
          return { enabled: true, status: 'completed' };
        }),
        vi.spyOn(AgentCoordination.prototype, 'enabled').mockResolvedValue(false),
      );
      const app = Fastify();
      await registerAgentPortalAdminHostRoutes(app, { db: createDbFake(new Map()) as unknown as Database, env: loadTestEnv(), keyring: testKeyring() });
      const id = randomUUID();
      const response = await app.inject({ method: 'POST', url: `/host/agent-sessions/${id}/finish`, headers: { 'x-agent-bridge-token': 'tok' }, payload });
      await app.close();
      return { response, applied, order, id };
    }

    it('applies the observation as its report before the session is finished', async () => {
      const { response, applied, order, id } = await finish({ status: 'failed', watchdog_failure: 'capacity', watchdog_observation: carried }, async () => ({}));
      expect(response.statusCode, response.body).toBe(200);
      expect(order).toEqual(['activity', 'finish']);
      expect(applied).toHaveBeenCalledWith(id, 'tok', finishObservationReport(carried), { finishing: true });
    });

    it('never fails the Finish because of the observation', async () => {
      const { response, applied, order } = await finish({ status: 'failed', watchdog_observation: carried }, async () => {
        throw new Error('watchdog bridge gone');
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(order).toEqual(['activity', 'finish']);
      applied.mockClear();
      const ignored = await finish({ status: 'completed', watchdog_observation: { nonsense: true } }, async () => ({}));
      expect(ignored.response.statusCode).toBe(200);
      expect(ignored.applied).not.toHaveBeenCalled();
    });
  });
});
