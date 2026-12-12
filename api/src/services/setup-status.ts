import { visibleHost } from './internal-hosts.js';
import { eq, sql } from 'drizzle-orm';
import { join, resolve } from 'node:path';
import type { Database } from '../db/client.js';
import {
  adminUsers,
  clientConfigDocuments,
  hosts,
  schemaMigrations,
  wrapperSigningKeys,
} from '../db/schema.js';
import type { Env } from '../env.js';
import type { Keyring } from '../security/keyring.js';
import { isEnvelope } from '../security/secret-box.js';
import { loadMigrations } from '../db/migrator.js';
import {
  CXX_ARTIFACT,
  SUPPORTED_WRAPPER_PLATFORMS,
  wrapperPlatformsForVersion,
  createWrapperBinRegistry,
  type WrapperBinRegistry,
} from './wrapper-bin-registry.js';
import { createWrapperSigningKeyService } from './wrapper-signing-key.js';
import { parseEnginesInput } from './host-management.js';
import { createSetupWizardService, type SetupWizardState } from './setup-wizard.js';
import { ENGINE_CODEX, ENGINE_LABELS, type Engine } from '../util/engine.js';
import { ALL_ENGINES_ENABLED, readFleetEngineState } from './engine-switch.js';
import { ownerStateWarnings, type OwnerStateWarning } from '../control-plane/state/limits.js';
import { serverRetentionPolicy } from './server-retention/policy.js';
import { ownerRuntimeFor, type OwnerRuntime } from '../control-plane/state/runtime.js';
import { createRunnerValidationService, enabledProviderAccountIds, resolvePooledCanonicalPayload } from './runner-validation.js';

// The deployed migration files cannot change during one owner epoch. A new
// process hydrates and verifies its own bundle before admitting traffic.
const ownerMigrationFiles = new WeakMap<OwnerRuntime, ReturnType<typeof loadMigrations>>();
function migrationFiles(db: Database, directory: string | undefined) {
  const owner=ownerRuntimeFor(db);
  if(!owner)return loadMigrations(directory);
  let files=ownerMigrationFiles.get(owner);
  if(!files){files=loadMigrations(directory);ownerMigrationFiles.set(owner,files);files.catch(()=>ownerMigrationFiles.delete(owner));}
  return files;
}

export interface SetupCheck {
  id: string;
  label: string;
  ok: boolean;
  critical: boolean;
  detail: string;
}

export interface SetupStatus {
  critical_complete: boolean;
  owner_created: boolean;
  setup_complete: boolean;
  checks: SetupCheck[];
  configured_engines: string[];
  /**
   * Engines the setup checklist is built for: the wizard's engine answer when
   * the operator gave a non-empty one, otherwise `configured_engines`.
   */
  default_engines: Engine[];
  canonical_auth: Record<Engine, boolean>;
  hosts: { total: number; synced: number };
  public_base_url: string | null;
  warnings: string[];
  next_actions: Array<{ id: string; complete: boolean; label: string; href: string }>;
  /**
   * First-run wizard progress. Separate from `setup_complete`, which only
   * covers infrastructure and the owner claim and therefore goes true at step
   * two of nine. See `setup-wizard.ts`.
   */
  wizard: SetupWizardState;
}

export class SetupStatusService {
  private readonly binaries: WrapperBinRegistry;

  constructor(
    private readonly db: Database,
    private readonly env: Env,
    private readonly keyring: Keyring,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    const binRoot = this.env.DATA_ROOT
      ? join(this.env.DATA_ROOT, 'wrapper', 'v2', 'bin')
      : resolve(import.meta.dirname, '..', '..', '..', '..', 'storage', 'wrapper', 'v2', 'bin');
    // Retain the registry's mtime/size-aware digest cache across status polls.
    this.binaries = createWrapperBinRegistry({ binRoot });
  }

  async readiness(): Promise<Pick<SetupStatus, 'critical_complete' | 'checks'>> {
    ownerRuntimeFor(this.db)?.assertOwner();
    return this.criticalChecks(await this.databaseCheck());
  }

  private async criticalChecks(database: SetupCheck): Promise<Pick<SetupStatus, 'critical_complete' | 'checks' | 'public_base_url'>> {
    const skipped = (id: string, label: string): SetupCheck =>
      ({ id, label, ok: false, critical: true, detail: 'skipped: database unreachable' });
    const [migrations, runner, signer, wrappers] = await Promise.all([
      database.ok ? this.migrationCheck() : skipped('migrations', 'Migrations'),
      this.runnerCheck(),
      database.ok ? this.signerCheck() : skipped('signer', 'Wrapper signer'),
      this.wrapperCheck(),
    ]);
    const publicBaseUrl = normalizePublicUrl(this.env.PUBLIC_BASE_URL);
    const checks: SetupCheck[] = [
      database,
      migrations,
      runner,
      signer,
      wrappers,
      {
        id: 'public_base_url',
        label: 'Public Base URL',
        ok: publicBaseUrl !== null,
        critical: true,
        detail: publicBaseUrl ? 'configured' : 'missing or invalid HTTP(S) URL',
      },
    ];
    const criticalComplete = checks.filter((check) => check.critical).every((check) => check.ok);
    return { checks, critical_complete: criticalComplete, public_base_url: publicBaseUrl };
  }

  async status(requestOrigin?: string | null): Promise<SetupStatus> {
    const owner = ownerRuntimeFor(this.db);
    owner?.assertOwner();
    // Probed first so a dead database reports as a failing check instead of
    // a 500: every read below it is skipped and falls back to "nothing yet".
    const database = await this.databaseCheck();
    const whenDb = <T>(read: () => Promise<T>, fallback: T): Promise<T> =>
      database.ok ? read() : Promise.resolve(fallback);
    const [readiness, users, codexAuth, claudeAuth, grokAuth, kimiAuth, hostRows, wizard, fleetDefaults] =
      await Promise.all([
        this.criticalChecks(database),
        whenDb(() => owner ? Promise.resolve(owner.state.snapshot().table('adminUsers').all().map(row=>({id:row.id}))) : this.db.select({ id: adminUsers.id }).from(adminUsers), []),
        whenDb(() => this.hasCanonicalAuth('codex'), false),
        whenDb(() => this.hasCanonicalAuth('claude'), false),
        whenDb(() => this.hasCanonicalAuth('grok'), false),
        whenDb(() => this.hasCanonicalAuth('kimi'), false),
        whenDb(
          () => owner ? Promise.resolve(owner.state.snapshot().hosts.all().filter(row => !row.internalRole).map(row => ({id:row.id,codex:row.lastRefresh,claude:row.claudeLastRefresh,grok:row.grokLastRefresh,kimi:row.kimiLastRefresh}))) : this.db
            .select({ id: hosts.id, codex: hosts.lastRefresh, claude: hosts.claudeLastRefresh, grok: hosts.grokLastRefresh, kimi: hosts.kimiLastRefresh })
            .from(hosts)
            .where(visibleHost),
          [],
        ),
        // Carried here so the dashboard resume card and the wizard itself can
        // decide what to show from one request instead of two.
        whenDb(() => createSetupWizardService(this.db).get(), {
          completed_at: null, dismissed_at: null, last_step: null, engines: null,
        } satisfies SetupWizardState),
        whenDb(() => this.hasFleetDefaults(), false),
      ]);

    const { checks, critical_complete: criticalComplete, public_base_url: publicBaseUrl } = readiness;
    const ownerCreated = users.length > 0;
    const syncedHosts = hostRows.filter((row) => Boolean(row.codex || row.claude || row.grok || row.kimi)).length;
    const configuredEngines = parseEnginesInput(this.env.DEFAULT_HOST_ENGINES, [ENGINE_CODEX]);
    const chosenEngines = wizard.engines && wizard.engines.length > 0 ? wizard.engines : configuredEngines;
    // Engines switched off fleet-wide are neither offered as defaults nor
    // reported as setup work still to do.
    const fleet = await whenDb(() => readFleetEngineState(this.db), ALL_ENGINES_ENABLED);
    const usableEngines = chosenEngines.filter((engine) => fleet[engine]);
    const defaultEngines = usableEngines.length > 0 ? usableEngines : chosenEngines;
    const warnings: string[] = [];
    if (publicBaseUrl && requestOrigin && normalizeOrigin(requestOrigin) !== normalizeOrigin(publicBaseUrl)) {
      warnings.push(`Browser origin ${normalizeOrigin(requestOrigin)} differs from PUBLIC_BASE_URL ${normalizeOrigin(publicBaseUrl)}.`);
    }
    const capacity = owner ? ownerStateWarnings(owner.state.snapshot(), owner.state.limits) : [];
    warnings.push(...capacity.map((warning) => `Record limit ${warning.text}`));
    if (!ownerCreated) warnings.push('The first-owner claim is open. Do not expose this installation publicly until an owner is created.');

    const nextActions = [
      ...defaultEngines.filter((engine) => fleet[engine]).map((engine) => ({
        id: `auth_${engine}`,
        complete: ({ codex: codexAuth, claude: claudeAuth, grok: grokAuth, kimi: kimiAuth })[engine],
        label: `Seed canonical ${ENGINE_LABELS[engine]} authentication`,
        // The wizard's auth step, not /admin/api-keys — that page manages proxy
        // bearer keys and has never had any canonical-auth UI, so this link
        // used to send the operator somewhere the task could not be done.
        href: '/admin/setup?step=auth',
      })),
      {
        id: 'fleet_defaults',
        complete: fleetDefaults,
        label: 'Save fleet model defaults',
        href: '/admin/setup?step=defaults',
      },
      { id: 'first_host', complete: hostRows.length > 0, label: 'Register the first host', href: '/admin/hosts?dialog=new-host' },
      { id: 'first_sync', complete: syncedHosts > 0, label: 'Confirm the first successful host sync', href: '/admin/hosts' },
      // On from the start on new installations; an upgraded one decides for itself.
      ...(owner ? [{
        id: 'server_cleanup',
        complete: serverRetentionPolicy(owner.state.snapshot()).armed,
        label: 'Turn on automatic cleanup of audit, quota and command history',
        href: '/admin/settings?group=retention',
      }] : []),
    ];

    return {
      critical_complete: criticalComplete,
      owner_created: ownerCreated,
      setup_complete: criticalComplete && ownerCreated,
      checks: owner ? [...checks, capacityCheck(owner, capacity)] : checks,
      configured_engines: configuredEngines,
      default_engines: defaultEngines,
      canonical_auth: { codex: codexAuth, claude: claudeAuth, grok: grokAuth, kimi: kimiAuth },
      hosts: { total: hostRows.length, synced: syncedHosts },
      public_base_url: publicBaseUrl,
      warnings,
      next_actions: nextActions,
      wizard,
    };
  }

  private async databaseCheck(): Promise<SetupCheck> {
    try {
      const owner = ownerRuntimeFor(this.db);
      if (owner) { owner.assertOwner(); return { id:'database',label:'Database',ok:true,critical:true,detail:'exclusive owner connected; boot hydration verified' }; }
      await this.db.execute(sql`SELECT 1`);
      return { id: 'database', label: 'Database', ok: true, critical: true, detail: 'query succeeded' };
    } catch (error) {
      return { id: 'database', label: 'Database', ok: false, critical: true, detail: safeError(error) };
    }
  }

  /**
   * Same row the managed feature context reads (`host-agents.ts`): without a
   * Codex `client_config_documents` row it reports `config_missing` and turns
   * skills, memory, projects and secrets off for every host.
   */
  private async hasFleetDefaults(): Promise<boolean> {
    const owner = ownerRuntimeFor(this.db);
    if (owner) { owner.assertOwner(); return owner.state.snapshot().table('clientConfigDocuments').by('engine',ENGINE_CODEX).length > 0; }
    const rows = await this.db
      .select({ id: clientConfigDocuments.id, engine: clientConfigDocuments.engine })
      .from(clientConfigDocuments)
      .where(eq(clientConfigDocuments.engine, ENGINE_CODEX))
      .limit(1);
    // Fakes may ignore WHERE; never count another engine's row.
    return rows.some((row) => row.engine === ENGINE_CODEX);
  }

  private async migrationCheck(): Promise<SetupCheck> {
    try {
      const [files, applied] = await Promise.all([
        migrationFiles(this.db,this.env.MIGRATIONS_DIR),
        ownerRuntimeFor(this.db) ? Promise.resolve(ownerRuntimeFor(this.db)!.state.snapshot().table('schemaMigrations').all()) : this.db.select().from(schemaMigrations),
      ]);
      const ledger = new Map(applied.map((row) => [row.version, row.checksum]));
      const pending = files.filter((file) => !ledger.has(file.version));
      const drifted = files.filter((file) => ledger.has(file.version) && ledger.get(file.version) !== file.checksum);
      const ok = pending.length === 0 && drifted.length === 0;
      return {
        id: 'migrations', label: 'Migrations', ok, critical: true,
        detail: ok ? `${files.length} applied` : `${pending.length} pending, ${drifted.length} drifted`,
      };
    } catch (error) {
      return { id: 'migrations', label: 'Migrations', ok: false, critical: true, detail: safeError(error) };
    }
  }

  private async runnerCheck(): Promise<SetupCheck> {
    const raw = this.env.AUTH_RUNNER_URL?.trim();
    if (!raw || !this.env.AUTH_RUNNER_SHARED_SECRET) {
      return { id: 'runner', label: 'Auth runner', ok: false, critical: true, detail: 'runner URL or shared secret missing' };
    }
    const owner = ownerRuntimeFor(this.db);
    if (owner) {
      owner.assertOwner();
      const snapshot = owner.state.snapshot();
      const engines = parseEnginesInput(this.env.DEFAULT_HOST_ENGINES,[ENGINE_CODEX]).filter(engine => !['1','true','yes','on'].includes(snapshot.setting(`${engine}_engine_disabled`)?.toLowerCase() ?? ''));
      const ok = engines.every(engine => snapshot.setting(engine === 'codex' ? 'runner_state' : `runner_state_${engine}`) === 'ok');
      return { id:'runner',label:'Auth runner',ok,critical:true,detail:ok ? 'last observed health is healthy' : 'runner health is missing or failed' };
    }
    const healthUrl = raw.replace(/\/verify(?:\?.*)?$/, '/health');
    try {
      const response = await this.fetchImpl(healthUrl, { signal: AbortSignal.timeout(Math.max(1000, (this.env.AUTH_RUNNER_TIMEOUT ?? 8) * 1000)) });
      const body = (await response.json().catch(() => null)) as { status?: string } | null;
      const ok = response.ok && body?.status === 'ok';
      return { id: 'runner', label: 'Auth runner', ok, critical: true, detail: ok ? 'healthy' : `health returned HTTP ${response.status}` };
    } catch {
      return { id: 'runner', label: 'Auth runner', ok: false, critical: true, detail: 'runner health request failed' };
    }
  }

  private async signerCheck(): Promise<SetupCheck> {
    // Several keys may be active at once during a rotation; all of them sign,
    // so the check passes only when every active row is encrypted and loadable.
    const owner = ownerRuntimeFor(this.db);
    const activeRows = owner ? owner.state.snapshot().table('wrapperSigningKeys').all().filter(row => row.active === 1) : await this.db.select().from(wrapperSigningKeys).where(eq(wrapperSigningKeys.active, 1));
    const encrypted = activeRows.length > 0 && (Boolean(owner) || activeRows.every(row => 'privateKeyEnc' in row && typeof row.privateKeyEnc === 'string' && isEnvelope(row.privateKeyEnc)));
    const signers = encrypted
      ? await createWrapperSigningKeyService({ db: this.db, keyring: this.keyring }).allActive()
      : [];
    const ok = encrypted && signers.length === activeRows.length;
    return {
      id: 'signer', label: 'Wrapper signer', ok, critical: true,
      detail: ok
        ? signers.length === 1
          ? `active key ${signers[0]!.kid}`
          : `${signers.length} active keys, primary ${signers[0]!.kid}`
        : activeRows.length === 0
          ? 'no active encrypted signing key'
          : `${activeRows.length - signers.length} of ${activeRows.length} active signing keys unusable`,
    };
  }

  private async wrapperCheck(): Promise<SetupCheck> {
    const first = await this.binaries.manifestForPlatform(CXX_ARTIFACT, SUPPORTED_WRAPPER_PLATFORMS[0]);
    if (!first) return wrapperFailure('linux-amd64 manifest missing or invalid');
    const platforms = wrapperPlatformsForVersion(first.current);
    const versions = new Set<string>();
    for (const platform of platforms) {
      const manifest = await this.binaries.manifestForPlatform(CXX_ARTIFACT, platform);
      const build = manifest?.builds.find((candidate) => candidate.version === manifest.current);
      if (!manifest || !build) return wrapperFailure(`${platform} manifest missing or invalid`);
      const [os, arch] = platform.split('-');
      const descriptor = await this.binaries.binaryDescriptor(CXX_ARTIFACT, os!, arch!, build.version);
      if (!descriptor || descriptor.sha256 !== build.sha256 || descriptor.size !== build.size_bytes) {
        return wrapperFailure(`${platform} artifact missing or checksum mismatch`);
      }
      versions.add(build.version);
    }
    if (versions.size !== 1) return wrapperFailure('platform artifacts use mixed versions');
    return { id: 'wrappers', label: 'Wrapper platform matrix', ok: true, critical: true, detail: `${platforms.length} platforms at ${[...versions][0]}` };
  }

  /**
   * The same pool view as the Dashboard runner badge
   * (`resolvePooledCanonicalPayload`): a verified head, or a verified payload
   * on any enabled provider account. The head alone is not engine state
   * (API-AUTH-02): it stays on its first account, so it went on reporting a
   * paused account as ready and missed healthy ones.
   */
  private async hasCanonicalAuth(engine: Engine): Promise<boolean> {
    const validation = createRunnerValidationService({ db: this.db, keyring: this.keyring });
    const row = await resolvePooledCanonicalPayload(validation, engine, await enabledProviderAccountIds(this.db, engine));
    return row?.engine === engine && row.verificationState === 'verified';
  }
}

/** Never critical: a full store still serves reads, updates and deletions. */
function capacityCheck(owner: OwnerRuntime, warnings: OwnerStateWarning[]): SetupCheck {
  const { rows, metadataBytes } = owner.state.snapshot().metadataUsage, limits = owner.state.limits;
  return {
    id: 'capacity', label: 'Record limits', ok: warnings.length === 0, critical: false,
    detail: warnings[0]?.text ??
      `${Math.round((rows * 100) / limits.totalRows)} % of rows and ${Math.round((metadataBytes * 100) / limits.metadataBytes)} % of memory for records used`,
  };
}

function wrapperFailure(detail: string): SetupCheck {
  return { id: 'wrappers', label: 'Wrapper platform matrix', ok: false, critical: true, detail };
}

function normalizePublicUrl(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString().replace(/\/$/, '') : null;
  } catch { return null; }
}

function normalizeOrigin(raw: string): string {
  try { return new URL(raw).origin; } catch { return raw.replace(/\/+$/, ''); }
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').slice(0, 240);
}

export function createSetupStatusService(db: Database, env: Env, keyring: Keyring): SetupStatusService {
  return new SetupStatusService(db, env, keyring);
}
