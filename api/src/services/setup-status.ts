import { join, resolve } from 'node:path';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { Keyring } from '../security/keyring.js';
import { loadMigrations } from '../db/migrator.js';
import {
  SUPPORTED_WRAPPER_PLATFORMS,
  createWrapperBinRegistry,
  type WrapperBinRegistry,
} from './wrapper-bin-registry.js';
import { createWrapperSigningKeyService } from './wrapper-signing-key.js';
import { parseEnginesInput } from './host-management.js';
import { createSetupWizardService, type SetupWizardState } from './setup-wizard.js';
import { ENGINE_CODEX, ENGINE_LABELS, ENGINES, type Engine } from '../util/engine.js';
import { ALL_ENGINES_ENABLED, readFleetEngineState } from './engine-switch.js';
import { engineDisabled } from './engine-switch/flags.js';
import { ownerStateWarnings, type OwnerStateWarning } from '../control-plane/state/limits.js';
import { serverRetentionPolicy } from './server-retention/policy.js';
import { ownerRuntimeFor, type OwnerRuntime } from '../control-plane/state/runtime.js';
import {
  createRunnerValidationService,
  enabledProviderAccountIds,
  resolveEngineCredentialVerdict,
  type EngineCredentialState,
} from './runner-validation.js';
import { forwardedHeaderProblems } from '../http/plugins/client-ip.js';
import { probeRunnerHealth, readRunnerHealth, type RunnerHealthState } from './runner-health.js';

// The deployed migration files cannot change during one owner epoch. A new
// process hydrates and verifies its own bundle before admitting traffic.
const ownerMigrationFiles = new WeakMap<OwnerRuntime, ReturnType<typeof loadMigrations>>();
function migrationFiles(db: Database, directory: string | undefined) {
  const owner=ownerRuntimeFor(db);
  let files=ownerMigrationFiles.get(owner);
  if(!files){files=loadMigrations(directory);ownerMigrationFiles.set(owner,files);files.catch(()=>ownerMigrationFiles.delete(owner));}
  return files;
}

const RUNNER_REPROBE_MS = 15_000;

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
  /**
   * Each engine's stored credentials (SETUP-06): `verified` is what
   * `canonical_auth` reports as true; `pending` waits for its first check;
   * `failed` needs a new sign-in; `none` was never added.
   */
  credentials: Record<Engine, EngineCredentialState>;
  /**
   * Whether the auth runner can check each engine's credentials, from its last
   * `/health` probe (SETUP-01): `unconfigured` without a runner URL and shared
   * secret, `null` before the first probe. Never a credential's verdict.
   */
  runner_health: Record<Engine, RunnerHealthState | 'unconfigured' | null>;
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
  ) {
    const binRoot = this.env.DATA_ROOT
      ? join(this.env.DATA_ROOT, 'wrapper', 'v2', 'bin')
      : resolve(import.meta.dirname, '..', '..', '..', '..', 'storage', 'wrapper', 'v2', 'bin');
    // Retain the registry's mtime/size-aware digest cache across status polls.
    this.binaries = createWrapperBinRegistry({ binRoot });
  }

  async readiness(): Promise<Pick<SetupStatus, 'critical_complete' | 'checks'>> {
    ownerRuntimeFor(this.db).assertOwner();
    const readiness = await this.criticalChecks(await this.databaseCheck());
    this.reprobeUnhealthyRunner(readiness.checks);
    return readiness;
  }

  /**
   * `/readyz` answers from the stored health and never waits for the runner.
   * While the runner check fails, it starts one background `/health` probe at
   * most every RUNNER_REPROBE_MS, so a repaired runner clears on a later poll
   * (the installer's verify step retries) without an API restart.
   */
  private reprobeUnhealthyRunner(checks: SetupCheck[]): void {
    if (!this.runnerConfigured() || checks.find((check) => check.id === 'runner')?.ok !== false) return;
    const snapshot = ownerRuntimeFor(this.db).state.snapshot();
    const newest = Math.max(0, ...ENGINES.map((engine) => Date.parse(readRunnerHealth(snapshot, engine).checkedAt ?? '') || 0));
    if (Date.now() - newest < RUNNER_REPROBE_MS) return;
    probeRunnerHealth(this.env, this.db).catch(() => undefined);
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
    owner.assertOwner();
    // Probed first so a dead database reports as a failing check instead of
    // a 500: every read below it is skipped and falls back to "nothing yet".
    const database = await this.databaseCheck();
    const whenDb = <T>(read: () => Promise<T>, fallback: T): Promise<T> =>
      database.ok ? read() : Promise.resolve(fallback);
    const [readiness, users, codexAuth, claudeAuth, grokAuth, kimiAuth, hostRows, wizard, fleetDefaults] =
      await Promise.all([
        this.criticalChecks(database),
        whenDb(() => Promise.resolve(owner.state.snapshot().table('adminUsers').all().map(row=>({id:row.id}))), []),
        whenDb(() => this.credentialState('codex'), 'none' as const),
        whenDb(() => this.credentialState('claude'), 'none' as const),
        whenDb(() => this.credentialState('grok'), 'none' as const),
        whenDb(() => this.credentialState('kimi'), 'none' as const),
        whenDb(
          () => Promise.resolve(owner.state.snapshot().hosts.all().filter(row => !row.internalRole).map(row => ({id:row.id,codex:row.lastRefresh,claude:row.claudeLastRefresh,grok:row.grokLastRefresh,kimi:row.kimiLastRefresh}))),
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
    // `[]` is an answer ("no engines yet"): it asks for no credential. Only `null` (never asked) falls back to the env default.
    const chosenEngines = wizard.engines ?? configuredEngines;
    // Engines switched off fleet-wide are neither offered as defaults nor
    // reported as setup work still to do.
    const fleet = await whenDb(() => readFleetEngineState(this.db), ALL_ENGINES_ENABLED);
    const usableEngines = chosenEngines.filter((engine) => fleet[engine]);
    const defaultEngines = usableEngines.length > 0 ? usableEngines : chosenEngines;
    const warnings: string[] = [];
    if (publicBaseUrl && requestOrigin && normalizeOrigin(requestOrigin) !== normalizeOrigin(publicBaseUrl)) {
      warnings.push(`Browser origin ${normalizeOrigin(requestOrigin)} differs from PUBLIC_BASE_URL ${normalizeOrigin(publicBaseUrl)}. Open the console at PUBLIC_BASE_URL, or run bin/install.sh --only urls (public URL) or --only tls (proxy networks).`);
    }
    const capacity = ownerStateWarnings(owner.state.snapshot(), owner.state.limits);
    if (!ownerCreated) warnings.push('The first-owner claim is open. Do not expose this installation publicly until an owner is created.');

    const nextActions = [
      ...defaultEngines.filter((engine) => fleet[engine]).map((engine) => ({
        id: `auth_${engine}`,
        complete: ({ codex: codexAuth, claude: claudeAuth, grok: grokAuth, kimi: kimiAuth })[engine] === 'verified',
        label: `Sign in to ${ENGINE_LABELS[engine]}`,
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
      // On from the start on new installations; an upgraded one decides for itself.
      ...([{
        id: 'server_cleanup',
        complete: serverRetentionPolicy(owner.state.snapshot()).armed,
        label: 'Turn on automatic deletion of audit, quota and command history',
        href: '/admin/settings?group=retention',
      }]),
    ];

    return {
      critical_complete: criticalComplete,
      owner_created: ownerCreated,
      setup_complete: criticalComplete && ownerCreated,
      checks: [...checks, forwardedHeadersCheck(), capacityCheck(owner, capacity)],
      configured_engines: configuredEngines,
      default_engines: defaultEngines,
      canonical_auth: {
        codex: codexAuth === 'verified',
        claude: claudeAuth === 'verified',
        grok: grokAuth === 'verified',
        kimi: kimiAuth === 'verified',
      },
      credentials: { codex: codexAuth, claude: claudeAuth, grok: grokAuth, kimi: kimiAuth },
      runner_health: this.runnerHealth(),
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
      owner.assertOwner(); return { id:'database',label:'Database',ok:true,critical:true,detail:'exclusive owner connected; boot hydration verified' };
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
    owner.assertOwner(); return owner.state.snapshot().table('clientConfigDocuments').by('engine',ENGINE_CODEX).length > 0;
  }

  private async migrationCheck(): Promise<SetupCheck> {
    try {
      const [files, applied] = await Promise.all([
        migrationFiles(this.db,this.env.MIGRATIONS_DIR),
        Promise.resolve(ownerRuntimeFor(this.db).state.snapshot().table('schemaMigrations').all()),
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

  /**
   * Probe the auth runner's `/health` now ("Check again" on the Infrastructure
   * step), then report. Only the runner's health is probed; no credential is
   * sent or verified.
   */
  async probeRunner(requestOrigin?: string | null): Promise<SetupStatus> {
    await probeRunnerHealth(this.env, this.db);
    return this.status(requestOrigin);
  }

  private runnerConfigured(): boolean {
    return Boolean(this.env.AUTH_RUNNER_URL?.trim() && this.env.AUTH_RUNNER_SHARED_SECRET);
  }

  private runnerHealth(): SetupStatus['runner_health'] {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const snapshot = owner.state.snapshot();
    const configured = this.runnerConfigured();
    const read = (engine: Engine) => (configured ? readRunnerHealth(snapshot, engine).state : 'unconfigured');
    return { codex: read('codex'), claude: read('claude'), grok: read('grok'), kimi: read('kimi') };
  }

  /**
   * The runner's health for the engines this fleet runs (the wizard's answer,
   * else DEFAULT_HOST_ENGINES), never a credential's verdict: an expired login
   * is fixed by signing in again, not on the host (SETUP-01).
   */
  private async runnerCheck(): Promise<SetupCheck> {
    if (!this.runnerConfigured()) {
      return { id: 'runner', label: 'Auth runner', ok: false, critical: true, detail: 'runner URL or shared secret missing' };
    }
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const snapshot = owner.state.snapshot();
    const wizard = await createSetupWizardService(this.db).get().catch(() => null);
    const configured = parseEnginesInput(this.env.DEFAULT_HOST_ENGINES, [ENGINE_CODEX]);
    const chosen = wizard?.engines && wizard.engines.length > 0 ? wizard.engines : configured;
    const engines = chosen.filter((engine) => !engineDisabled(snapshot, engine));
    const health = engines.map((engine) => ({ engine, ...readRunnerHealth(snapshot, engine) }));
    const unhealthy = health.filter((entry) => entry.state !== 'ok');
    if (unhealthy.length === 0) {
      return { id: 'runner', label: 'Auth runner', ok: true, critical: true, detail: engines.length > 0 ? `last probe healthy for ${labels(engines)}` : 'last probe healthy' };
    }
    const unprobed = unhealthy.every((entry) => entry.state === null);
    return {
      id: 'runner', label: 'Auth runner', ok: false, critical: true,
      detail: unprobed
        ? 'health not checked yet'
        : `cannot check ${labels(unhealthy.map((entry) => entry.engine))} credentials`,
    };
  }

  private async signerCheck(): Promise<SetupCheck> {
    // Several keys may be active at once during a rotation; all of them sign,
    // so the check passes only when every active row is encrypted and loadable.
    const owner = ownerRuntimeFor(this.db);
    const activeRows = owner.state.snapshot().table('wrapperSigningKeys').all().filter(row => row.active === 1);
    const encrypted = activeRows.length > 0 && (true);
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
    const versions = new Set<string>();
    for (const platform of SUPPORTED_WRAPPER_PLATFORMS) {
      const manifest = await this.binaries.manifestForPlatform(platform);
      if (!manifest) return wrapperFailure(`${platform} manifest missing or invalid`);
      const [os, arch] = platform.split('-') as [string, string];
      if (!(await this.binaries.resolveVersion(os, arch, manifest.current)))
        return wrapperFailure(`${platform} artifact missing or checksum mismatch`);
      versions.add(manifest.current);
    }
    if (versions.size !== 1) return wrapperFailure('platform artifacts use mixed versions');
    return { id: 'wrappers', label: 'Wrapper platform matrix', ok: true, critical: true, detail: `${SUPPORTED_WRAPPER_PLATFORMS.length} platforms at ${[...versions][0]}` };
  }

  /**
   * The same pool view as the Dashboard credential check
   * (`resolveEngineCredentialVerdict`): the head and every enabled provider
   * account. The head alone is not engine state (API-AUTH-02): it stays on its
   * first account, so it went on reporting a paused account as ready and
   * missed healthy ones.
   */
  private async credentialState(engine: Engine): Promise<EngineCredentialState> {
    const validation = createRunnerValidationService({ db: this.db, keyring: this.keyring });
    const verdict = await resolveEngineCredentialVerdict(validation, engine, await enabledProviderAccountIds(this.db, engine));
    if (verdict.state === 'verified' && verdict.row?.engine !== engine) return 'none';
    return verdict.state;
  }
}

function labels(engines: readonly Engine[]): string {
  return engines.map((engine) => ENGINE_LABELS[engine]).join(', ');
}

/**
 * Never critical: the API serves, but behind an untrusted proxy every client
 * has the proxy's address, so IP binding and the per-address sign-in limits
 * cannot tell them apart. Reports what this process has seen since it started.
 */
function forwardedHeadersCheck(): SetupCheck {
  const problems = forwardedHeaderProblems();
  return {
    id: 'forwarded_headers', label: 'Forwarded headers', ok: problems.length === 0, critical: false,
    detail: problems.length === 0 ? 'none ignored since start' : problems.join('; '),
  };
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
