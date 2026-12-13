/**
 * Provision the Fleet Advisor's server-owned host at boot.
 *
 * The `advisor` compose container is part of this stack, not a fleet machine:
 * nobody registers it, picks it or sees it. This step makes sure exactly one
 * `internal_role = 'advisor'` host exists with an enabled daemon, and writes its
 * credential where the container (and only it) can read it. Idempotent; it
 * never rotates an existing key, because the container's signed configs and
 * native transcripts live on in its volume.
 *
 * Runs before the owner reads its state, so it writes plain rows.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { Keyring } from '../security/keyring.js';
import { hostDaemons, hosts, versions, type Host } from '../db/schema.js';
import { decryptOrNull, encrypt } from '../security/secret-box.js';
import { nowIso } from '../util/timestamp.js';
import { ENGINES } from '../util/engine.js';
import { destroyRequestsFrom, ENGINE_DESTROY_FLAGS } from '../services/engine-destroy.js';
import { ADVISOR_FQDN, ADVISOR_ROLE } from '../services/internal-hosts.js';
import { daemonSettingsSchema } from '../services/host-daemon/policy.js';
import { sha256Hex } from '../security/hash.js';

export interface AdvisorHostBootstrapResult {
  status: 'created' | 'present';
  host_id: number;
  bootstrap: 'written' | 'unchanged' | 'skipped' | 'unwritable';
}

/**
 * Every engine except those with an open destroy request: a destroyed engine
 * must not come back to the advisor host on the next boot after purge
 * unassigned it. Cancelling the request restores it on the following boot.
 */
export async function advisorHostEngines(db: Pick<Database, 'select'>): Promise<string> {
  const rows = await db.select().from(versions).where(inArray(versions.name, Object.values(ENGINE_DESTROY_FLAGS)));
  const values = new Map(rows.map((row) => [row.name, row.version]));
  const destroyed = new Set(destroyRequestsFrom((name) => values.get(name)).map((request) => request.engine));
  const engines = ENGINES.filter((engine) => !destroyed.has(engine));
  return (engines.length ? engines : ENGINES).join(',');
}

async function create(db: Database, keyring: Keyring, engines: string): Promise<Host> {
  const apiKey = `sk-codex-${randomBytes(32).toString('hex')}`;
  const apiKeyHash = sha256Hex(apiKey);
  const now = nowIso();
  await db.insert(hosts).values({
    fqdn: ADVISOR_FQDN,
    apiKey: apiKeyHash,
    apiKeyHash,
    apiKeyEnc: encrypt(apiKey, keyring),
    status: 'active',
    secure: 1,
    // A bridge-network address changes when the container is recreated and
    // has no PTR record.
    allowRoamingIps: 1,
    reverseDnsMode: 0,
    engines,
    internalRole: ADVISOR_ROLE,
    createdAt: now,
    updatedAt: now,
  });
  const [host] = await db.select().from(hosts).where(eq(hosts.fqdn, ADVISOR_FQDN)).limit(1);
  return host!;
}

/** Write `<DATA_ROOT>/advisor/bootstrap.json` (0600) only when its content changes. */
async function writeBootstrap(env: Env, host: Host, keyring: Keyring): Promise<AdvisorHostBootstrapResult['bootstrap']> {
  const apiKey = decryptOrNull(host.apiKeyEnc, keyring);
  const baseUrl = env.PUBLIC_BASE_URL ?? env.CODEX_SYNC_BASE_URL;
  if (!env.DATA_ROOT || !apiKey || !baseUrl) return 'skipped';
  const dir = join(env.DATA_ROOT, 'advisor');
  const path = join(dir, 'bootstrap.json');
  const body = `${JSON.stringify({ fqdn: host.fqdn, api_key: apiKey, base_url: baseUrl.replace(/\/+$/, '') })}\n`;
  if ((await readFile(path, 'utf8').catch(() => null)) === body) return 'unchanged';
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(`${path}.tmp`, body, { mode: 0o600 });
    await rename(`${path}.tmp`, path);
    return 'written';
  } catch {
    // deploy.sh / install.sh create store/advisor owned by uid 10001.
    return 'unwritable';
  }
}

export async function ensureAdvisorHost(db: Database, env: Env, keyring: Keyring): Promise<AdvisorHostBootstrapResult> {
  let status: AdvisorHostBootstrapResult['status'] = 'present';
  const engines = await advisorHostEngines(db);
  let [host] = await db.select().from(hosts).where(eq(hosts.internalRole, ADVISOR_ROLE)).limit(1);
  if (!host) {
    host = await create(db, keyring, engines);
    status = 'created';
  }
  if (host.status !== 'active' || host.fqdn !== ADVISOR_FQDN || host.secure !== 1 || host.engines !== engines) {
    // Every engine that is not being destroyed, so callers may pick any the fleet has enabled.
    await db
      .update(hosts)
      .set({ status: 'active', fqdn: ADVISOR_FQDN, secure: 1, allowRoamingIps: 1, reverseDnsMode: 0, expiresAt: null, engines, updatedAt: nowIso() })
      .where(eq(hosts.id, host.id));
    [host] = await db.select().from(hosts).where(eq(hosts.id, host.id)).limit(1);
  }
  const [daemon] = await db.select().from(hostDaemons).where(eq(hostDaemons.hostId, host!.id)).limit(1);
  const wanted = {
    enabled: true,
    username: 'advisor',
    default_cwd: '/work',
    max_parallel: env.ADVISOR_MAX_PARALLEL,
    idle_minutes: 60,
  };
  const current = daemon?.settings;
  if (
    !current ||
    current.enabled !== wanted.enabled ||
    current.username !== wanted.username ||
    current.default_cwd !== wanted.default_cwd ||
    current.max_parallel !== wanted.max_parallel ||
    current.idle_minutes !== wanted.idle_minutes ||
    current.lifetime_minutes
  ) {
    const at = nowIso();
    const values = {
      settings: daemonSettingsSchema.parse({ ...current, ...wanted, lifetime_minutes: null, question_minutes: current?.question_minutes ?? 1440 }),
      updatedAt: at,
      enabledAt: current?.enabled ? daemon!.enabledAt : at,
    };
    await db.insert(hostDaemons).values({ hostId: host!.id, ...values }).onDuplicateKeyUpdate({ set: values });
  }
  return { status, host_id: host!.id, bootstrap: await writeBootstrap(env, host!, keyring) };
}
