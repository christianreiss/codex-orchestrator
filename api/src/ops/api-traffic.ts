import { eq } from 'drizzle-orm';
import { acquireOfflineDatabase } from './offline-database.js';
import { loadEnv } from '../env.js';
import { createDb } from '../db/client.js';
import { logs, versions } from '../db/schema.js';
import { isTruthyFlagValue } from '../services/settings.js';
import { nowIso } from '../util/timestamp.js';

/**
 * Server-side recovery for the global API kill switch (`versions.api_disabled`).
 *
 * The kill switch blocks every HTTP route except `/admin/api/state` and the health
 * probes (`KILL_SWITCH_EXEMPT`), console sign-in and session status included. An operator who turns API traffic off
 * and then loses the console tab or session cannot sign in to turn it back on.
 * `bin/install.sh api-traffic on|off|status` runs this in the API image.
 *
 * Deliberately not an HTTP route: whoever runs this controls the server
 * (Docker and the `.env`), the same proof of authority as
 * `reset-owner-password`.
 *
 * Why `on`/`off` need the API stopped: the running API caches the flag. The
 * kill-switch plugin reads it through `SettingsService.getFlag`, which answers
 * from the owner's in-memory state (`owner.state.snapshot()`), never from the
 * database. A row written behind a running API would not reach it until the
 * next boot, and its next settings write could not see it either. So the
 * installer stops the writers (owner_cutover), this tool takes the offline
 * ownership lock (it refuses a running API) and writes, and the installer
 * starts them again; boot hydrates the new value.
 *
 * `status` takes no lock and runs while the API is up: the owner commits every
 * settings change to `versions` in its persistence transaction before it
 * answers, so the row is the current value.
 *
 * The paper trail matches the console toggle (`POST /admin/api/state`): one
 * `logs` row with action `admin.api.state` and `{ disabled }`, plus
 * `via: "installer"`. `owner_latest_log_at` is left alone: boot hydration
 * recomputes it from `MAX(logs.created_at)`.
 *
 * "API traffic: On" means the kill switch is off (`api_disabled` = '0' or no
 * row); "Off" means it is on (`api_disabled` = '1').
 */

const USAGE = 'usage: node api-traffic.js status|on|off';
const KEY = 'api_disabled';
const AUDIT_ACTION = 'admin.api.state';

type Action = 'status' | 'on' | 'off';

function parseArgs(argv: string[]): Action {
  const [action, ...rest] = argv;
  if (rest.length === 0 && (action === 'status' || action === 'on' || action === 'off')) return action;
  throw new Error(USAGE);
}

const traffic = (disabled: boolean) => (disabled ? 'off' : 'on');

async function main(): Promise<void> {
  const action = parseArgs(process.argv.slice(2));
  const env = loadEnv();
  const { db: readDb, pool } = createDb(env);
  let offline: Awaited<ReturnType<typeof acquireOfflineDatabase>> | undefined;
  try {
    if (action === 'status') {
      const [row] = await readDb.select().from(versions).where(eq(versions.name, KEY));
      const disabled = isTruthyFlagValue(row?.version, false);
      process.stdout.write(JSON.stringify({
        ok: true, api_traffic: traffic(disabled), disabled, updated_at: row?.updatedAt ?? null,
      }) + '\n');
      return;
    }

    const disabled = action === 'off';
    offline = await acquireOfflineDatabase(pool, env.DB_DATABASE);
    const report = await offline.db.transaction(async (tx) => {
      const [row] = await tx.select().from(versions).where(eq(versions.name, KEY)).for('update');
      const before = isTruthyFlagValue(row?.version, false);
      if (before === disabled) return { changed: false };
      const at = nowIso();
      // Exactly '1'/'0', as the console writes it: several readers compare `=== '1'`.
      const value = disabled ? '1' : '0';
      await tx.insert(versions).values({ name: KEY, version: value, updatedAt: at })
        .onDuplicateKeyUpdate({ set: { version: value, updatedAt: at } });
      await tx.insert(logs).values({
        hostId: null,
        action: AUDIT_ACTION,
        details: JSON.stringify({ disabled, via: 'installer' }),
        createdAt: at,
      });
      return { changed: true };
    });
    process.stdout.write(JSON.stringify({ ok: true, api_traffic: traffic(disabled), disabled, ...report }) + '\n');
  } finally {
    await offline?.close();
    await pool.end();
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
