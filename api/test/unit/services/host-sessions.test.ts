import { describe, expect, it } from 'vitest';
import type { Database } from '../../../src/db/client.js';
import { hosts, logs } from '../../../src/db/schema.js';
import { HostSessionsService } from '../../../src/services/host-sessions.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { storedRow } from '../../helpers/owner-rows.js';

describe('HostSessionsService.fleetCounts', () => {
  it('answers zeros and never reads the retired sync signal', async () => {
    const db = createDbFake(
      new Map<unknown, Record<string, unknown>[]>([
        [hosts, [storedRow(hosts, { id: 1, fqdn: 'host.example.com', apiKey: 'counted-host-key' })]],
        [logs, [{ id: 1, hostId: 1, action: 'agents.retrieve', details: null, engine: null, createdAt: new Date().toISOString() }]],
      ]),
    );
    expect(await new HostSessionsService(db as unknown as Database).fleetCounts()).toEqual({ now: 0, today: 0, month: 0 });
  });
});
