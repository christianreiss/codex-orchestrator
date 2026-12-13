import { afterAll, describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { hosts, versions } from '../../../src/db/schema.js';
import { InsecureWindowAdminService } from '../../../src/services/insecure-window-admin.js';
import { createInsecureWindowService } from '../../../src/services/insecure-window.js';
import { messagingHostEligible } from '../../../src/services/agent-messaging/eligibility.js';
import { requestHost } from '../../../src/control-plane/state/admission.js';
import { INSECURE_FLEET_WINDOW_KEY } from '../../../src/services/insecure-fleet-window.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { changeRow } from '../../helpers/owner-rows.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';
import type { Env } from '../../../src/env.js';

/**
 * The fleet window against real MySQL, for the one property `db-fake` cannot
 * model: the type boundary the grant crosses.
 *
 * `hosts.insecure_enabled_until` is one of only two real DATETIME columns in
 * the schema, and the pool sets `dateStrings: true`, so a stamped deadline is
 * read back as `"YYYY-MM-DD HH:MM:SS"` with no zone marker — while the fleet
 * deadline it was written from is a true UTC instant out of the `versions`
 * VARCHAR. The fake stores whatever it is handed and compares Dates to Dates,
 * so it agrees with itself no matter what the driver would do.
 *
 * The owner keeps its own copy in memory, so a wrong stamp would show only
 * after the next start. These cases therefore judge the stored row and what a
 * newly started owner reads from it.
 */

const FQDN = 'ztest-fleetwindow.example';
const SECURE_FQDN = 'ztest-fleetwindow-secure.example';

const handle = await getTestDb();

describe.skipIf(!handle)('fleet insecure window against a real database', () => {
  let db: TestDb;
  let owner: SqlOwner;
  let admin: InsecureWindowAdminService;
  let hostId: number;

  const exec = async (q: string) => db.execute(sql.raw(q));
  const env = () => ({ INSECURE_GRACE_MINUTES: 60 }) as Env;

  const reload = async (fqdn: string) =>
    (await db.select().from(hosts).where(eq(hosts.fqdn, fqdn)).limit(1))[0]!;

  /** Whether a host is addressable for an owner that starts now. */
  const eligibleAfterRestart = async (id: number) => {
    await owner.sync();
    return messagingHostEligible(owner.runtime.state.snapshot().hosts.get(id)!);
  };

  beforeAll(async () => {
    db = handle!.db;
    owner = await sqlOwner(db);
    admin = new InsecureWindowAdminService({
      db: owner.db,
      env: env(),
      events: makeAdminEventsWriter(owner.db),
    });
  });
  afterAll(async () => {
    owner.close();
    await db.delete(hosts).where(inArray(hosts.fqdn, [FQDN, SECURE_FQDN]));
    await db.delete(versions).where(eq(versions.name, INSECURE_FLEET_WINDOW_KEY));
    await handle!.pool.end();
  });

  beforeEach(async () => {
    const now = new Date().toISOString();
    for (const [fqdn, secure] of [
      [FQDN, 0],
      [SECURE_FQDN, 1],
    ] as const) {
      await exec(`DELETE FROM hosts WHERE fqdn = '${fqdn}'`);
      await exec(
        `INSERT INTO hosts (fqdn, api_key, status, secure, created_at, updated_at)
         VALUES ('${fqdn}', SHA2('${fqdn}', 256), 'active', ${secure}, '${now}', '${now}')`,
      );
    }
    hostId = Number((await reload(FQDN)).id);
    await db.delete(versions).where(eq(versions.name, INSECURE_FLEET_WINDOW_KEY));
    await owner.sync();
  });

  it('stamps a deadline that still opens the host after a restart', async () => {
    // Before: an insecure host with no window is not addressable.
    expect(await eligibleAfterRestart(hostId)).toBe(false);

    await admin.openFleetWindow(480);

    expect(await eligibleAfterRestart(hostId)).toBe(true);
  });

  it('reads its own stamp back as a future instant', async () => {
    // The round trip the fake cannot fail: written as a Date through drizzle,
    // returned as a zoneless string by the driver, compared against now.
    const { until } = await admin.openFleetWindow(480);
    const row = await reload(FQDN);

    expect(row.insecureEnabledUntil).not.toBeNull();
    const readBack = new Date(row.insecureEnabledUntil as unknown as string);
    expect(readBack.getTime()).toBeGreaterThan(Date.now());
    expect(Math.abs(readBack.getTime() - until.getTime())).toBeLessThan(60_000);
  });

  it('does not touch secure hosts, and enforce() holds the deadline for insecure ones', async () => {
    await admin.openFleetWindow(480);
    expect((await reload(SECURE_FQDN)).insecureEnabledUntil).toBeNull();

    // A poll from a host whose stored window is ten minutes must not shorten
    // the grant -- the regression the whole design turns on, exercised here
    // through the driver rather than the fake.
    await changeRow(owner.db, 'hosts', hostId, { insecureWindowMinutes: 10 });
    const svc = createInsecureWindowService({ db: owner.db, env: env() });
    await svc.enforce(requestHost(owner.runtime.state.snapshot().hosts.get(hostId)!, (await reload(FQDN)).apiKey), 'retrieve');

    const after = new Date((await reload(FQDN)).insecureEnabledUntil as unknown as string);
    expect(after.getTime()).toBeGreaterThan(Date.now() + 60 * 60_000);
  });

  it('closes everything and leaves nothing eligible', async () => {
    await admin.openFleetWindow(480);
    const result = await admin.closeFleetWindow('manual');

    expect(result.closed).toBe(true);
    const row = await reload(FQDN);
    expect(row.insecureEnabledUntil).toBeNull();
    expect(row.insecureGraceUntil).toBeNull();
    expect(await db.select().from(versions).where(eq(versions.name, INSECURE_FLEET_WINDOW_KEY))).toEqual([]);

    expect(await eligibleAfterRestart(hostId)).toBe(false);
  });
});
