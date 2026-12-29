import { readModelPolicy } from './model-policy.js';
import { gateClosedMessage, modelEntitlement } from './model-entitlements.js';
import { assertCodexModelVersion } from './codex-model-support.js';
import { assertClaudeModelVersion } from './claude-model-support.js';
import {persistAuditLog} from './audit-log.js';
import { projectHostDeletion } from '../control-plane/state/deletion.js';
import { mutateOwnerState, ownerRuntimeFor, type OwnerMutationContext } from '../control-plane/state/runtime.js';
import { materializeHost, stageHostRegistration, type ManagedHost } from '../control-plane/state/host-registration.js';
import { suspendOwnedMessaging } from '../control-plane/state/suspension.js';
import { adminAudit } from '../control-plane/state/admin.js';
import { wsPublisher } from '../ws/publisher.js';
import { isTruthyFlagValue } from './settings.js';
import type { Json } from '../control-plane/commands.js';
import { normalizeHostAgentsExtra, summarizeHostAgentsExtra } from './host-agents-extra.js';
import { normalizeSecretScope } from './secret-scope.js';
import { RESCUE_MEDIA_NAMES, isRescueMediaHost, rescueToken } from './rescue-identity.js';
/**
 * Admin-side host management: register / clear / delete / toggle flags / set
 * version overrides. Covers the admin host routes
 * and the register path; the WS publish + audit write is folded into `admin-events-writer` so the call sites are short.
 */
import { eq } from 'drizzle-orm';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Database } from '../db/client.js';
import type { Keyring } from '../security/keyring.js';
import type { Env } from '../env.js';
import { hosts, installTokens, hostAuthDigests} from '../db/schema.js';
import type { Host } from '../db/schema.js';
import { decryptOrNull, encrypt as sboxEncrypt } from '../security/secret-box.js';
import { nowIso, isoOffsetSeconds } from '../util/timestamp.js';
import { ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI, ENGINES, ENGINE_HOST_FIELDS, ENGINE_LABELS, isEngine, type Engine } from '../util/engine.js';
import { normalizeGrokEffort, normalizeGrokModel } from './grok-models.js';
import { normalizeKimiEffort, normalizeKimiModel } from './kimi-models.js';
import { normalizeClaudeModelReference } from './claude-models.js';
import { NotFoundError, ValidationError, ApiError, ConflictError } from '../http/errors.js';
import type { AdminEventsWriter } from './admin-events-writer.js';
import {
  parseReverseDnsModeInput,
  modeStringToTinyint,
  type ReverseDnsModeInput,
} from './reverse-dns.js';
import {
  normalizeStoredCodexEffort,
  defaultCodexReasoningEffortForModel,
  isLegacyModelUpgrade,
  normalizeReasoningEffortForModel,
  normalizeSupportedModel,
  REASONING_EFFORTS,
  SUPPORTED_MODELS,
} from './config-normalizer.js';
import { coerceCodexVersionToMinimum, GROK_MIN_CLIENT_VERSION, KIMI_MIN_CLIENT_VERSION, isSemanticVersion, isSupportedGrokVersion, isSupportedKimiVersion } from './client-versions.js';
import { stageRevokeHostMcpSessions } from './mcp-session.js';
import {
  clampInsecureMinutes,
  computeGraceUntil,
  DEFAULT_INSECURE_WINDOW_MINUTES,
  MAX_INSECURE_WINDOW_MINUTES,
  MIN_INSECURE_WINDOW_MINUTES,
  PROVISIONING_WINDOW_MINUTES,
} from './insecure-window.js';
import { ModelDefaultsService } from './model-defaults.js';
import { readFleetEngineState } from './engine-switch.js';
import { fleetEngineConflictError, type FleetEngineState } from './host-engine-policy.js';
import { sha256Hex } from '../security/hash.js';
import { supersedeAgentGrants } from './insecure-agent-grants.js';

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

export {
  clampInsecureMinutes,
  computeGraceUntil,
  DEFAULT_INSECURE_WINDOW_MINUTES,
  MAX_INSECURE_WINDOW_MINUTES,
  MIN_INSECURE_WINDOW_MINUTES,
};
export const QUICK_REGISTER_TTL_SECONDS = 7200;
export const INSTALL_TOKEN_TTL_SECONDS_DEFAULT = 1800;

// ────────────────────────────────────────────────────────────────────────────
// Engine parsing
// ────────────────────────────────────────────────────────────────────────────

export function parseEnginesInput(raw: unknown, fallback: Engine[]): Engine[] {
  if (raw === undefined || raw === null) return fallback.length ? fallback : [ENGINE_CODEX];
  const parts: string[] = [];
  if (Array.isArray(raw)) {
    for (const r of raw) if (typeof r === 'string') parts.push(r);
  } else if (typeof raw === 'string') {
    for (const r of raw.split(',')) parts.push(r);
  } else {
    return fallback.length ? fallback : [ENGINE_CODEX];
  }
  const out: Engine[] = [];
  for (const p of parts) {
    const t = p.trim().toLowerCase();
    if (isEngine(t)) {
      if (!out.includes(t as Engine)) out.push(t as Engine);
    }
  }
  return out;
}

export function serializeEngines(engines: Engine[]): string {
  if (!engines.length) return ENGINE_CODEX;
  // canonical order: codex,claude
  const order = ENGINES.filter(engine => engines.includes(engine));
  return order.join(',');
}

export type InstallerMode = Engine | 'both' | 'codex,grok' | 'claude,grok' | 'codex,claude,grok';
export function installerModeForEngines(engines: Engine[]): InstallerMode {
  const s = serializeEngines(engines);
  if (s === `${ENGINE_CODEX},${ENGINE_CLAUDE}`) return 'both';
  return s as InstallerMode;
}

export function installerModeLabel(mode: InstallerMode): string {
  if (mode === 'both') return 'Codex + Claude';
  return mode.split(',').map(engine => ENGINE_LABELS[engine as Engine]).join(' + ');
}

/**
 * Refuse to newly assign an engine that is switched off fleet-wide. Engines
 * already in `current` stay assignable: a suspension keeps assignments, and an
 * edit that leaves them in place must not fail because of it.
 */
export function assertEnginesAddable(next: Engine[], current: Engine[], fleet: FleetEngineState): void {
  for (const engine of next) {
    if (!current.includes(engine) && !fleet[engine]) throw fleetEngineConflictError(engine);
  }
}

export function installerCommand(url: string, curlInsecure: boolean): string {
  return curlInsecure
    ? `curl -k -fsSL ${url} | CODEX_INSTALL_CURL_INSECURE=1 sh`
    : `curl -fsSL ${url} | sh`;
}

export function normalizeSemver(input: string): string {
  let v = input.trim();
  if (v.startsWith('v') || v.startsWith('V')) v = v.slice(1);
  return v;
}

// ────────────────────────────────────────────────────────────────────────────
// Duplicate-key detection (register() TOCTOU on the `fqdn` unique index)
// ────────────────────────────────────────────────────────────────────────────

// ────────────────────────────────────────────────────────────────────────────
// Service
// ────────────────────────────────────────────────────────────────────────────

export interface HostManagementOptions {
  db: Database;
  env: Env;
  keyring: Keyring;
  events: AdminEventsWriter;
}

export interface InstallerInfo {
  token: string;
  mode: InstallerMode;
  label: string;
  url: string;
  command: string;
  expires_at: string;
}

/** Everything a rescue medium needs to call `POST /rescue/v1/session`. */
export interface RescueIdentity {
  host: string;
  base_url: string;
  token: string;
}

/** `createOnly` refuses a known name; `rotateId` requires exactly that existing host (key renewal). */
export interface RegisterOptions {
  createOnly?: boolean;
  rotateId?: number;
}

/** How hostnames are compared for "already registered": case and a trailing dot do not matter. */
export function hostnameKey(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, '');
}

export interface RegisterRequest {
  fqdn: string;
  secure?: boolean;
  vip?: boolean;
  temporary?: boolean;
  curl_insecure?: boolean;
  reverse_dns_mode?: ReverseDnsModeInput | null;
  duration_minutes?: number | null;
  engines?: Engine[];
  /**
   * Secret scope for a NEW host (`secret-scope.ts`). Applied only when the
   * host is created, so a re-registration never widens or clears a scope.
   */
  secret_scope?: readonly string[] | null;
}

export interface QuickRegisterRequest {
  engines?: Engine[];
  duration_minutes?: number | null;
}

export interface MintInstallerOptions {
  curlInsecure?: boolean;
}

/** What differs between the engines' per-host client version pins. */
const VERSION_OVERRIDES: Record<Engine, {
  notSemver: string;
  /** Same floor the fleet-wide lock applies (Codex): coerce, do not refuse. */
  pin?: (normalized: string) => string;
  unsupported?: { accepts: (normalized: string) => boolean; message: string };
}> = {
  codex: { notSemver: 'selection must be a semantic version like 0.125.0', pin: coerceCodexVersionToMinimum },
  claude: { notSemver: 'selection must be a semantic version like 1.2.3' },
  grok: {
    notSemver: `selection must be a semantic version like ${GROK_MIN_CLIENT_VERSION}`,
    unsupported: { accepts: isSupportedGrokVersion, message: `Grok requires version ${GROK_MIN_CLIENT_VERSION} or later` },
  },
  kimi: {
    notSemver: `selection must be a semantic version like ${KIMI_MIN_CLIENT_VERSION}`,
    unsupported: { accepts: isSupportedKimiVersion, message: `Kimi requires version ${KIMI_MIN_CLIENT_VERSION} or later` },
  },
};

export class HostManagementService {
  constructor(private readonly opts: HostManagementOptions) {}

  get db(): Database {
    return this.opts.db;
  }
  get env(): Env {
    return this.opts.env;
  }
  get keyring(): Keyring {
    return this.opts.keyring;
  }

  private ownedFleet(ctx: OwnerMutationContext): FleetEngineState {
    return Object.fromEntries(ENGINES.map(engine => [engine, !isTruthyFlagValue(ctx.draft.table('versions').get(`${engine}_engine_disabled`)?.version)])) as FleetEngineState;
  }

  private async patchOwned(id: number, patch: Partial<Host> | ((host: ManagedHost) => Partial<Host>), action: string, details: Record<string, unknown>, expected?: ManagedHost): Promise<ManagedHost> {
    const owner = ownerRuntimeFor(this.db);
    await mutateOwnerState(owner, { kind: action, payload: { id, details: JSON.parse(JSON.stringify(details)) as Json }, prepare: ctx => {
      const current = ctx.draft.table('hosts').get(id);
      if (!current) throw new NotFoundError('Host not found', 'host_not_found');
      if (expected && JSON.stringify(current) !== JSON.stringify(expected)) throw new ConflictError('Host changed; retry the operation', 'host_changed');
      const changes = typeof patch === 'function' ? patch(current) : patch;
      ctx.draft.upsert('hosts', { ...current, ...changes });
      ctx.write(async tx => tx.update(hosts).set(changes).where(eq(hosts.id, id)));
      ctx.write(async tx => persistAuditLog(tx, { hostId: id, action, details: JSON.stringify({ fqdn: current.fqdn, ...details }), createdAt: nowIso() }));
      adminAudit(ctx, 'host.updated', { host_id: id, fqdn: current.fqdn, ...details }, nowIso(), id);
      return null;
    } });
    const fresh = await this.requireById(id);
    wsPublisher.publish('host.updated', { id, fqdn: fresh.fqdn });
    return fresh;
  }

  private stageInstaller(ctx: OwnerMutationContext, host: ManagedHost, apiKeyPlain: string, engines: Engine[], token: string, requestedEngines?: Engine[]): InstallerInfo {
    const fleet = this.ownedFleet(ctx);
    const installable = engines.filter(engine => fleet[engine]);
    if (requestedEngines?.length === 1 && !fleet[requestedEngines[0]!]) throw fleetEngineConflictError(requestedEngines[0]!);
    if (!installable.length) throw fleetEngineConflictError(engines[0] ?? ENGINE_CODEX);
    const installerEngine = requestedEngines?.length === 1 ? requestedEngines[0]! : installable.includes(ENGINE_CODEX) ? ENGINE_CODEX : installable[0]!;
    const baseUrl = this.resolveInstallerBaseUrl(); const expiresAt = isoOffsetSeconds(INSTALL_TOKEN_TTL_SECONDS_DEFAULT);
    for (const old of ctx.draft.table('installTokens').by('hostId', host.id)) ctx.draft.remove('installTokens', old.id);
    ctx.write(async tx => tx.delete(installTokens).where(eq(installTokens.hostId, host.id)));
    const values = { token: sha256Hex(token), tokenEnc: sboxEncrypt(token, this.keyring), hostId: host.id, apiKey: sha256Hex(apiKeyPlain), apiKeyEnc: sboxEncrypt(apiKeyPlain, this.keyring), fqdn: host.fqdn, baseUrl, engine: installerEngine, expiresAt, usedAt: null, createdAt: nowIso() };
    ctx.write(async tx => {
      const result = await tx.insert(installTokens).values(values); const id = Number(result[0]?.insertId);
      if (!Number.isSafeInteger(id) || id < 1) throw new Error('Installer insert returned no identity');
      ctx.draft.upsert('installTokens', { ...values, id });
    });
    const mode = installerModeForEngines(engines);
    ctx.write(async tx => persistAuditLog(tx, { hostId: host.id, action: 'admin.install_token.create', details: JSON.stringify({ fqdn: host.fqdn, expires_at: expiresAt, installer_mode: mode, token: `${token.slice(0, 8)}…` }), createdAt: nowIso() }));
    const url = `${baseUrl.replace(/\/+$/, '')}/install/${token}`;
    return { token, mode, label: installerModeLabel(mode), url, command: installerCommand(url, host.curlInsecure === 1), expires_at: expiresAt };
  }

  /** Compose host, installer and caller-owned operation in one owner command. */
  stageRegisterOwned(ctx: OwnerMutationContext, req: RegisterRequest, options: RegisterOptions, completed: (result: {host: ManagedHost; apiKeyPlain: string; installer: InstallerInfo}) => void): void {
    const fqdn = req.fqdn.trim();
    const apiKeyPlain = `sk-codex-${randomBytes(32).toString('hex')}`;
    const apiKeyHash = sha256Hex(apiKeyPlain), apiKeyEnc = sboxEncrypt(apiKeyPlain, this.keyring), token = randomUUID();
    let hostId = 0; let installer!: InstallerInfo; let created = false;
    const optional: Partial<Host> = {};
    if (typeof req.vip === 'boolean') optional.vip = req.vip ? 1 : 0;
    if (typeof req.temporary === 'boolean') optional.expiresAt = req.temporary ? isoOffsetSeconds(QUICK_REGISTER_TTL_SECONDS) : null;
    if (typeof req.curl_insecure === 'boolean') optional.curlInsecure = req.curl_insecure ? 1 : 0;
    if (req.reverse_dns_mode) {
      const mode = parseReverseDnsModeInput(req.reverse_dns_mode);
      if (mode === null) throw new ValidationError('reverse_dns_mode must be one of: global, enabled, disabled', { param: 'reverse_dns_mode' });
      optional.reverseDnsMode = modeStringToTinyint(mode);
    }
      const previous = ctx.draft.table('hosts').by('fqdn', fqdn)[0];
      // A server-owned host (the advisor, external clients) is repaired at boot
      // and never re-keyed by name: that would suspend its sessions and hand
      // its key out with an installer. `rotateKey` refuses it the same way.
      const owned = previous?.internalRole ? previous : ctx.draft.table('hosts').all().find((host) => host.internalRole && hostnameKey(host.fqdn) === hostnameKey(fqdn));
      if (owned) throw new ConflictError(`Host "${owned.fqdn}" is already registered`, 'host_fqdn_conflict');
      if (options.createOnly) {
        // Compared like the console does: a different case or a trailing dot names the same machine.
        const key = hostnameKey(fqdn);
        const clash = previous ?? ctx.draft.table('hosts').all().find((host) => hostnameKey(host.fqdn) === key);
        if (clash) throw new ConflictError(`Host "${clash.fqdn}" is already registered`, 'host_fqdn_conflict', clash.internalRole ? undefined : { host_id: clash.id, fqdn: clash.fqdn });
      }
      if (options.rotateId !== undefined && (!previous || previous.id !== options.rotateId)) throw new NotFoundError('Host not found', 'host_not_found');
      let engines = req.engines?.length ? req.engines : previous ? parseEnginesInput(previous.engines, [ENGINE_CODEX]) : parseEnginesInput(this.env.DEFAULT_HOST_ENGINES, [ENGINE_CODEX]);
      const fleet = this.ownedFleet(ctx);
      if (!req.engines?.length && !previous) { const enabled = engines.filter(engine => fleet[engine]); if (enabled.length) engines = enabled; }
      assertEnginesAddable(engines, previous ? parseEnginesInput(previous.engines, [ENGINE_CODEX]) : [], fleet);
      if (!engines.some(engine => fleet[engine])) throw fleetEngineConflictError(engines[0] ?? ENGINE_CODEX);
      if (engines.includes(ENGINE_GROK)) new ModelDefaultsService(this.db).stageGrokDefaults(ctx);
      if (engines.includes(ENGINE_KIMI)) new ModelDefaultsService(this.db).stageKimiDefaults(ctx);
      const now = nowIso(); const secure = req.secure ?? (previous ? previous.secure === 1 : true);
      const patch: Partial<Host> = { ...optional, apiKey: apiKeyHash, apiKeyHash, apiKeyEnc, secure: secure ? 1 : 0, engines: serializeEngines(engines), updatedAt: now };
      if (!secure) {
        const provision = clampInsecureMinutes(req.duration_minutes ?? PROVISIONING_WINDOW_MINUTES, PROVISIONING_WINDOW_MINUTES);
        // Renew key keeps the host's own extension length; only the provisioning window opens.
        const kept = options.rotateId !== undefined ? previous?.insecureWindowMinutes ?? null : null;
        const stored = clampInsecureMinutes(req.duration_minutes ?? kept ?? DEFAULT_INSECURE_WINDOW_MINUTES, DEFAULT_INSECURE_WINDOW_MINUTES);
        const until = new Date(Date.now() + provision * 60_000);
        Object.assign(patch, { insecureEnabledUntil: until, insecureSessionRenewalBlocked: 0, insecureGraceUntil: computeGraceUntil(until, stored, clampInsecureMinutes(this.env.INSECURE_GRACE_MINUTES, 60)), insecureWindowMinutes: stored });
        if (previous) supersedeAgentGrants(ctx, previous.id, now);
      }
      const finish = () => {
        const host = ctx.draft.table('hosts').get(hostId)!;
        stageHostRegistration(ctx, hostId, created ? 'host.created' : 'host.rotated', { fqdn, engines: host.engines }, now);
        installer = this.stageInstaller(ctx, host, apiKeyPlain, engines, token);
        adminAudit(ctx, created ? 'host.created' : options.rotateId !== undefined ? 'host.key_rotated' : 'host.updated', { host_id: hostId, fqdn, engines: host.engines, secure }, now, hostId);
        completed({ host: ctx.draft.table('hosts').get(hostId)!, apiKeyPlain, installer });
      };
      if (previous) {
        hostId = previous.id;
        suspendOwnedMessaging(ctx, hostId, 'host_auth_rotated', undefined, now);
        stageRevokeHostMcpSessions(ctx, hostId);
        ctx.draft.upsert('hosts', { ...previous, ...patch });
        ctx.write(async tx => tx.update(hosts).set(patch).where(eq(hosts.id, hostId)));
        finish();
      } else {
        created = true;
        const values = { fqdn, status: 'active', createdAt: now, ...patch, apiKey: apiKeyHash, updatedAt: now,
          ...(req.secret_scope !== undefined ? { secretScope: req.secret_scope === null ? null : [...req.secret_scope] } : {}) };
        ctx.write(async tx => {
          const result = await tx.insert(hosts).values(values); hostId = Number(result[0]?.insertId);
          if (!Number.isSafeInteger(hostId) || hostId < 1) throw new Error('Host insert returned no identity');
          ctx.draft.upsert('hosts', materializeHost({ ...values, id: hostId })); finish();
        });
      }
  }

  private async registerOwned(req: RegisterRequest, options: RegisterOptions): Promise<{ host: ManagedHost; apiKeyPlain: string; installer: InstallerInfo }> {
    const owner = ownerRuntimeFor(this.db);
    let created = false;
    const result = await mutateOwnerState(owner, { kind: 'host.register', responseAuthorization:'commit', payload: { request: JSON.parse(JSON.stringify(req)) as Json, createOnly: options.createOnly ?? false, rotateId: options.rotateId ?? null }, prepare: ctx => {
      let result!: {host: ManagedHost; apiKeyPlain: string; installer: InstallerInfo};
      created = ctx.draft.table('hosts').by('fqdn', req.fqdn.trim()).length === 0;
      this.stageRegisterOwned(ctx, req, options, value => { result = value; });
      return () => JSON.parse(JSON.stringify(result)) as Json;
    } }) as unknown as {host: ManagedHost; apiKeyPlain: string; installer: InstallerInfo};
    wsPublisher.publish(created ? 'host.created' : 'host.updated', { id: result.host.id, fqdn: result.host.fqdn });
    return result;
  }

  async stageMintExistingOwned(ctx: OwnerMutationContext, id: number): Promise<InstallerInfo> {
    const host = ctx.draft.table('hosts').get(id);
    if (!host) throw new NotFoundError('Host not found', 'host_not_found');
    const [credential] = await this.db.select({ apiKey: hosts.apiKey, apiKeyEnc: hosts.apiKeyEnc }).from(hosts).where(eq(hosts.id, id)).limit(1);
    const apiKey = decryptOrNull(credential?.apiKeyEnc ?? null, this.keyring) ?? (credential?.apiKey && !/^[a-f0-9]{64}$/.test(credential.apiKey) ? credential.apiKey : null);
    if (!apiKey || host.credentialLookupHash !== sha256Hex(apiKey)) throw new ConflictError('Host credential unavailable or changed', 'host_changed');
    return this.stageInstaller(ctx, host, apiKey, parseEnginesInput(host.engines, [ENGINE_CODEX]), randomUUID());
  }

  // ────────── Lookup ──────────

  async findById(id: number): Promise<ManagedHost | null> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner(); return owner.state.snapshot().hosts.get(id) ?? null;
  }

  async findByFqdn(fqdn: string): Promise<ManagedHost | null> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner(); return owner.state.snapshot().hosts.by('fqdn', fqdn)[0] ?? null;
  }

  async requireById(id: number): Promise<ManagedHost> {
    const host = await this.findById(id);
    if (!host) throw new NotFoundError('Host not found');
    return host;
  }

  // ────────── Logs ──────────

  async writeLog(hostId: number | null, action: string, details: Record<string, unknown>): Promise<void> {
    const owner = ownerRuntimeFor(this.db);
    await mutateOwnerState(owner, { kind: 'host.audit', payload: { hostId, action }, prepare(ctx) {
      ctx.write(async tx => persistAuditLog(tx, { hostId, action, details: JSON.stringify(details), createdAt: nowIso() })); return null;
    } });
    return;
  }

  // ────────── Register / Quick register ──────────

  async register(
    req: RegisterRequest,
    options: { createOnly?: boolean } = {},
  ): Promise<{ host: ManagedHost; apiKeyPlain: string; installer: InstallerInfo }> {
    const fqdn = (req.fqdn ?? '').trim();
    if (!fqdn) throw new ValidationError('fqdn is required', { param: 'fqdn' });
    return this.registerOwned(req, options);
  }

  /**
   * Gives an existing host a new key and an install command for it (D-3).
   * Changes only the key: trust, VIP, TLS, expiry, engines and remote sessions
   * stay. The old key is not read, so this is also the way out when it cannot
   * be decrypted (`host_api_key_unavailable`). The installed host stops working
   * until the new command runs; an untrusted host gets the usual provisioning
   * window for that. `confirmFqdn` must name the host exactly.
   */
  async rotateKey(
    id: number,
    confirmFqdn: string,
  ): Promise<{ host: ManagedHost; apiKeyPlain: string; installer: InstallerInfo }> {
    const host = await this.findById(id);
    if (!host || host.internalRole) throw new NotFoundError('Host not found', 'host_not_found');
    if (confirmFqdn.trim() !== host.fqdn) {
      throw new ApiError('Type the host name exactly to renew its key', { status: 422, code: 'host_fqdn_mismatch', type: 'invalid_request_error', param: 'fqdn' });
    }
    return this.registerOwned({ fqdn: host.fqdn }, { rotateId: id });
  }

  async quickRegister(
    req: QuickRegisterRequest,
  ): Promise<{ host: ManagedHost; apiKeyPlain: string; installer: InstallerInfo }> {
    const fleet = await readFleetEngineState(this.db);
    const defaults = parseEnginesInput(this.env.DEFAULT_HOST_ENGINES, [ENGINE_CODEX]);
    const usableDefaults = defaults.filter((engine) => fleet[engine]);
    const engines =
      req.engines && req.engines.length
        ? req.engines
        : usableDefaults.length > 0
          ? usableDefaults
          : defaults;
    if (!engines.length) {
      throw new ValidationError('engines must contain at least one of: codex, claude, grok, kimi', { param: 'engines' });
    }
    const fqdn = await this.generateQuickHostName();
    const result = await this.register({
      fqdn,
      secure: false,
      vip: false,
      temporary: true,
      curl_insecure: false,
      duration_minutes: req.duration_minutes ?? null,
      engines,
    });
    await this.writeLog(result.host.id, 'admin.host.quick_register', {
      fqdn,
      engines: serializeEngines(engines),
      expires_at: result.host.expiresAt,
    });
    return result;
  }

  async mintInstaller(
    id: number,
    additionalEngines?: Engine[],
    options: MintInstallerOptions = {},
  ): Promise<{ host: ManagedHost; installer: InstallerInfo }> {
    let host = await this.requireById(id);
    // Only installer minting requests credential material; management views stay metadata-only.
    const [credential] = await this.db.select({ apiKey: hosts.apiKey, apiKeyEnc: hosts.apiKeyEnc }).from(hosts).where(eq(hosts.id, id)).limit(1);
    const legacyPlainApiKey = credential?.apiKey && !/^[a-f0-9]{64}$/.test(credential.apiKey) ? credential.apiKey : null;
    const apiKeyPlain = decryptOrNull(credential?.apiKeyEnc ?? null, this.keyring) ?? legacyPlainApiKey;
    if (!apiKeyPlain) {
      throw new ApiError('Host API key is not recoverable; renew the key (Renew key… on the host page) to get a new install command', {
        status: 409,
        code: 'host_api_key_unavailable',
      });
    }
    const parsedEngines = parseEnginesInput(host.engines, [ENGINE_CODEX]);
    const currentEngines: Engine[] = parsedEngines.length ? parsedEngines : [ENGINE_CODEX];
    // Union with any caller-supplied engines (e.g. "add Claude" flow).
    const union: Engine[] = [...currentEngines];
    if (additionalEngines && additionalEngines.length) {
      for (const e of additionalEngines) {
        if (!union.includes(e)) union.push(e);
      }
    }
    const engines = union.length ? union : [ENGINE_CODEX];
    assertEnginesAddable(engines, currentEngines, await readFleetEngineState(this.db));
    const enginesChanged = serializeEngines(engines) !== serializeEngines(currentEngines);
    const curlInsecureChanged =
      typeof options.curlInsecure === 'boolean' && (host.curlInsecure === 1) !== options.curlInsecure;

    const owner = ownerRuntimeFor(this.db);
    const token = randomUUID(); let installer!: InstallerInfo;
    await mutateOwnerState(owner, { kind: 'host.installer.mint', payload: { id, engines, curlInsecure: options.curlInsecure ?? null }, prepare: ctx => {
      const current = ctx.draft.table('hosts').get(id);
      if (!current) throw new NotFoundError('Host not found', 'host_not_found');
      if (current.credentialLookupHash !== sha256Hex(apiKeyPlain) || current.engines !== host.engines) throw new ConflictError('Host changed; retry installer mint', 'host_changed');
      assertEnginesAddable(engines, parseEnginesInput(current.engines, [ENGINE_CODEX]), this.ownedFleet(ctx));
      const patch: Partial<Host> = { updatedAt: nowIso() };
      if (enginesChanged) patch.engines = serializeEngines(engines);
      if (curlInsecureChanged) patch.curlInsecure = options.curlInsecure ? 1 : 0;
      const updated = { ...current, ...patch };
      if (enginesChanged || curlInsecureChanged) {
        ctx.draft.upsert('hosts', updated);
        ctx.write(async tx => tx.update(hosts).set(patch).where(eq(hosts.id, id)));
        if (enginesChanged) ctx.write(async tx => persistAuditLog(tx, { hostId: id, action: 'admin.host.engines_added', details: JSON.stringify({ fqdn: current.fqdn, previous: serializeEngines(currentEngines), engines: serializeEngines(engines) }), createdAt: nowIso() }));
        if (curlInsecureChanged) ctx.write(async tx => persistAuditLog(tx, { hostId: id, action: 'admin.host.curl_insecure', details: JSON.stringify({ fqdn: current.fqdn, curl_insecure: options.curlInsecure, source: 'installer_mint' }), createdAt: nowIso() }));
      }
      if (engines.includes(ENGINE_GROK)) new ModelDefaultsService(this.db).stageGrokDefaults(ctx);
      if (engines.includes(ENGINE_KIMI)) new ModelDefaultsService(this.db).stageKimiDefaults(ctx);
      installer = this.stageInstaller(ctx, updated, apiKeyPlain, engines, token, additionalEngines);
      adminAudit(ctx, 'host.installer.minted', { host_id: id, fqdn: current.fqdn, engines: serializeEngines(engines), installer_mode: installer.mode, expires_at: installer.expires_at, engines_changed: enginesChanged, curl_insecure: updated.curlInsecure === 1 }, nowIso(), id);
      return null;
    } });
    host = await this.requireById(id);
    wsPublisher.publish('host.updated', { id, fqdn: host.fqdn });
    return { host, installer };
  }

  /**
   * What a rescue medium carries instead of the host API key it derives from, which stays on the server.
   * Audited, not stored: asking again gives the same token until `rotateKey` revokes every copy.
   */
  async issueRescueIdentity(id: number): Promise<RescueIdentity> {
    const host = await this.requireById(id);
    if (!isRescueMediaHost(host)) {
      throw new ConflictError(`Only an untrusted host without VIP named ${RESCUE_MEDIA_NAMES.join(', ')} has a media identity`, 'rescue_media_host_required');
    }
    const [credential] = await this.db.select({ apiKeyEnc: hosts.apiKeyEnc }).from(hosts).where(eq(hosts.id, id)).limit(1);
    // The same source `POST /rescue/v1/session` verifies against; no legacy plaintext key, which it would refuse.
    const apiKeyPlain = decryptOrNull(credential?.apiKeyEnc ?? null, this.keyring);
    if (!apiKeyPlain) {
      throw new ApiError('Host API key is not recoverable; renew the key (Renew key… on the host page) to get a media identity', {
        status: 409,
        code: 'host_api_key_unavailable',
      });
    }
    const baseUrl = this.resolveInstallerBaseUrl().replace(/\/+$/, '');
    await mutateOwnerState(ownerRuntimeFor(this.db), { kind: 'host.rescue_identity.issue', payload: { id }, prepare: ctx => {
      const current = ctx.draft.table('hosts').get(id);
      if (!current) throw new NotFoundError('Host not found', 'host_not_found');
      if (current.credentialLookupHash !== sha256Hex(apiKeyPlain) || !isRescueMediaHost(current)) throw new ConflictError('Host changed; retry the operation', 'host_changed');
      adminAudit(ctx, 'host.rescue_identity.issued', { host_id: id, fqdn: current.fqdn }, nowIso(), id);
      return null;
    } });
    return { host: host.fqdn, base_url: baseUrl, token: rescueToken(id, apiKeyPlain) };
  }

  private async generateQuickHostName(): Promise<string> {
    for (let i = 0; i < 5; i++) {
      const stamp = nowIso().replace(/[-:]/g, '').replace('T', '-').replace(/Z$/, '').slice(0, 15);
      const suffix = randomBytes(3).toString('hex');
      const candidate = `tmp-${stamp}-${suffix}`;
      if (!(await this.findByFqdn(candidate))) return candidate;
    }
    const stamp = nowIso().replace(/[-:]/g, '').replace('T', '-').replace(/Z$/, '').slice(0, 15);
    return `tmp-${stamp}-${randomBytes(6).toString('hex')}`;
  }

  // ────────── Installer tokens ──────────

  private resolveInstallerBaseUrl(): string {
    const candidate = this.env.PUBLIC_BASE_URL ?? this.env.CODEX_SYNC_BASE_URL;
    if (!candidate || !candidate.trim()) {
      if (this.env.PUBLIC_BASE_URL_REQUIRED) {
        throw new ApiError('Unable to determine public base URL for installer. Set PUBLIC_BASE_URL.', {
          status: 500,
          code: 'server_misconfigured',
        });
      }
      return 'http://localhost';
    }
    return candidate.trim();
  }

  // ────────── Delete + clear ──────────

  async delete(id: number): Promise<{ host: ManagedHost }> {
    const host = await this.requireById(id);
    const owner = ownerRuntimeFor(this.db);
    await mutateOwnerState(owner, { kind: 'host.delete', payload: { id }, prepare(ctx) {
      const current = ctx.draft.table('hosts').get(id);
      if (!current) throw new NotFoundError('Host not found', 'host_not_found');
      suspendOwnedMessaging(ctx, id, 'host_inactive');
      for (const table of ['installTokens', 'hostAuthDigests'] as const) {
        for (const row of ctx.draft.table(table).by('hostId', id)) ctx.draft.removeRow(table, row);
      }
      projectHostDeletion(ctx.draft, id);
      ctx.draft.remove('hosts', id);
      ctx.write(async tx => persistAuditLog(tx, { hostId: null, action: 'admin.host.delete', details: JSON.stringify({ host_id: id, fqdn: current.fqdn }), createdAt: nowIso() }));
      ctx.write(async tx => tx.delete(installTokens).where(eq(installTokens.hostId, id)));
      ctx.write(async tx => tx.delete(hostAuthDigests).where(eq(hostAuthDigests.hostId, id)));
      ctx.write(async tx => tx.delete(hosts).where(eq(hosts.id, id)));
      adminAudit(ctx, 'host.deleted', { host_id: id, fqdn: current.fqdn });
      return null;
    } });
    wsPublisher.publish('host.deleted', { id, fqdn: host.fqdn });
    return { host };
  }

  /**
   * Clear static IPv4/IPv6 bindings before a planned network move. The next
   * authenticated host request establishes a fresh binding under the existing
   * secure/roaming policy.
   */
  async releaseIpBinding(id: number): Promise<ManagedHost> {
    const host = await this.requireById(id);
    const previousIp4 = host.ip4 ?? null;
    const previousIp6 = host.ip6 ?? null;
    return this.patchOwned(id, { ip4: null, ip6: null, updatedAt: nowIso() }, 'admin.host.ip_binding_released', {
      fqdn: host.fqdn,
      previous_ip4: previousIp4,
      previous_ip6: previousIp6,
    }, host);
  }

  // ────────── Toggles ──────────

  async setRoaming(id: number, allow: boolean): Promise<ManagedHost> {
    const host = await this.requireById(id);
    return this.patchOwned(id, { allowRoamingIps: allow ? 1 : 0, updatedAt: nowIso() }, 'admin.host.roaming', {
      fqdn: host.fqdn,
      allow_roaming: allow,
    }, host);
  }

  async setSecure(id: number, secure: boolean, graceMinutes?: number | null): Promise<ManagedHost> {
    const host = await this.requireById(id);
    const patch: Partial<Host> = { secure: secure ? 1 : 0, updatedAt: nowIso() };
    if (secure) {
      // Re-securing clears any open insecure window. If the host had an
      // unexpired window, we set a grace until = now + graceMinutes (default
      // env INSECURE_GRACE_MINUTES) so trailing operations still finish.
      const hadOpenWindow =
        host.insecureEnabledUntil instanceof Date && host.insecureEnabledUntil.getTime() > Date.now();
      patch.insecureEnabledUntil = null;
      if (hadOpenWindow) {
        const gm = clampInsecureMinutes(graceMinutes ?? this.env.INSECURE_GRACE_MINUTES ?? 60, 60);
        patch.insecureGraceUntil = gm > 0 ? new Date(Date.now() + gm * 60_000) : null;
      } else {
        patch.insecureGraceUntil = null;
      }
    }
    // Demoting a host to insecure no longer suspends Agent Messaging. Insecure
    // is not disqualifying, only window-bounded: in-flight work stays queued
    // and resumes when an operator reopens the window, or expires on its TTL.
    return this.patchOwned(id, patch, 'admin.host.secure', { fqdn: host.fqdn, secure }, host);
  }

  async setVip(id: number, vip: boolean): Promise<ManagedHost> {
    const host = await this.requireById(id);
    return this.patchOwned(id, { vip: vip ? 1 : 0, updatedAt: nowIso() }, 'admin.host.vip', { fqdn: host.fqdn, vip }, host);
  }

  /**
   * Keep a temporary host: clear its expiry so only the ordinary pruning rules apply. Making a host
   * temporary again is not offered; that is a fresh registration. Idempotent for a host that is not
   * temporary. A host already past its expiry is refused: it is no longer let in and the pruner is
   * due to remove it.
   */
  async keepTemporaryHost(id: number): Promise<ManagedHost> {
    const host = await this.requireById(id);
    if (!host.expiresAt) return host;
    // No expected-row check: every host contact rewrites `expiresAt`, so it would race the button.
    return this.patchOwned(id, (current) => {
      if (current.expiresAt && Date.parse(current.expiresAt) <= Date.now())
        throw new ConflictError('Temporary host already expired', 'host_expired');
      return { expiresAt: null, updatedAt: nowIso() };
    }, 'admin.host.temporary', { temporary: false });
  }

  async setAutoUpdateOverride(id: number, override: boolean | null): Promise<ManagedHost> {
    const host = await this.requireById(id);
    const value = override === null ? null : override ? 1 : 0;
    return this.patchOwned(id, { autoUpdateOverride: value, updatedAt: nowIso() }, 'admin.host.auto_update', { fqdn: host.fqdn, override }, host);
  }

  async setLaunchPickerOverride(id: number, override: boolean | null): Promise<ManagedHost> {
    const host = await this.requireById(id);
    const value = override === null ? null : override ? 1 : 0;
    return this.patchOwned(id, { launchPickerOverride: value, updatedAt: nowIso() }, 'admin.host.launch_picker', { fqdn: host.fqdn, override }, host);
  }

  async setCurlInsecure(id: number, allow: boolean): Promise<ManagedHost> {
    const host = await this.requireById(id);
    return this.patchOwned(id, { curlInsecure: allow ? 1 : 0, updatedAt: nowIso() }, 'admin.host.curl_insecure', {
      fqdn: host.fqdn,
      curl_insecure: allow,
    }, host);
  }

  /** Whether agents on this host may use the built-in browser. The server checks it on every call. */
  async setBrowserAccess(id: number, enabled: boolean): Promise<ManagedHost> {
    const host = await this.requireById(id);
    return this.patchOwned(id, { browserAccess: enabled ? 1 : 0, updatedAt: nowIso() }, 'admin.host.browser_access', {
      fqdn: host.fqdn,
      browser_access: enabled,
    }, host);
  }

  async setEngines(id: number, enginesIn: Engine[]): Promise<ManagedHost> {
    const host = await this.requireById(id);
    const engines = enginesIn.length ? enginesIn : [];
    if (!engines.length) {
      throw new ValidationError('engines must contain at least one of: codex, claude, grok, kimi', { param: 'engines' });
    }
    let previous = serializeEngines(parseEnginesInput(host.engines, [ENGINE_CODEX]));
    assertEnginesAddable(engines, parseEnginesInput(host.engines, [ENGINE_CODEX]), await readFleetEngineState(this.db));
    const next = serializeEngines(engines);
    if (engines.includes(ENGINE_GROK)) {
      await new ModelDefaultsService(this.db).ensureGrokDefaults();
    }
if (engines.includes(ENGINE_KIMI)) {
      await new ModelDefaultsService(this.db).ensureKimiDefaults();
    }
    const disabled = ENGINES.filter((engine) => !engines.includes(engine));
    const owner = ownerRuntimeFor(this.db);
    await mutateOwnerState(owner, { kind: 'host.engines.set', payload: { id, engines }, prepare: ctx => {
      const current = ctx.draft.table('hosts').get(id);
      if (!current) throw new NotFoundError('Host not found', 'host_not_found');
      previous = serializeEngines(parseEnginesInput(current.engines, [ENGINE_CODEX]));
      assertEnginesAddable(engines, parseEnginesInput(current.engines, [ENGINE_CODEX]), this.ownedFleet(ctx));
      if (disabled.length) suspendOwnedMessaging(ctx, id, 'engine_disabled', disabled);
      if (previous !== next) {
        for (const row of ctx.draft.table('installTokens').by('hostId', id)) ctx.draft.removeRow('installTokens', row);
        const patch = { engines: next, updatedAt: nowIso() };
        ctx.draft.upsert('hosts', { ...current, ...patch });
        ctx.write(async tx => tx.delete(installTokens).where(eq(installTokens.hostId, id)));
        ctx.write(async tx => tx.update(hosts).set(patch).where(eq(hosts.id, id)));
        ctx.write(async tx => persistAuditLog(tx, { hostId: id, action: 'admin.host.engines', details: JSON.stringify({ fqdn: current.fqdn, previous, engines: next }), createdAt: nowIso() }));
      }
      adminAudit(ctx, 'host.updated', { host_id: id, fqdn: current.fqdn, previous_engines: previous, engines: next }, nowIso(), id);
      return null;
    } });
    wsPublisher.publish('host.updated', { id, fqdn: host.fqdn });
    return this.requireById(id);
  }

  async setReverseDnsMode(id: number, mode: ReverseDnsModeInput): Promise<ManagedHost> {
    const host = await this.requireById(id);
    const value = modeStringToTinyint(mode);
    return this.patchOwned(id, { reverseDnsMode: value, updatedAt: nowIso() }, 'admin.host.reverse_dns', {
      fqdn: host.fqdn,
      reverse_dns_mode: mode,
    }, host);
  }

  // ────────── Overrides (model / codex / claude / agents) ──────────

  async setModelOverrides(
    id: number,
    payload: {
      model_override?: string | null | undefined;
      reasoning_effort_override?: string | null | undefined;
      claude_model_override?: string | null | undefined;
      grok_model_override?: string | null | undefined;
      kimi_model_override?: string | null | undefined;
      grok_reasoning_effort_override?: string | null | undefined;
      kimi_reasoning_effort_override?: string | null | undefined;
      includeClaudeOverride?: boolean;
      /** Removes a stored Claude effort pin; nothing sets one any more. */
      clear_claude_reasoning_effort_override?: boolean;
    },
  ): Promise<ManagedHost> {
    const host = await this.requireById(id);
    const patch: Partial<Host> = { updatedAt: nowIso() };
    const rawModelOverride =
      payload.model_override === undefined ? undefined : payload.model_override?.trim() ?? '';
    const modelWasLegacy = isLegacyModelUpgrade(rawModelOverride);
    if (payload.model_override !== undefined) {
      if (rawModelOverride === '') {
        patch.modelOverride = null;
      } else {
        const normalizedModel = normalizeSupportedModel(rawModelOverride);
        if (normalizedModel === null) {
          throw new ValidationError(
            `model_override must be one of: ${SUPPORTED_MODELS.join(', ')}`,
            { param: 'model_override' },
          );
        }
        const policy = await readModelPolicy(this.db, ENGINE_CODEX);
        const effectiveModel = policy.latest_only ? policy.replacements[normalizedModel] ?? normalizedModel : normalizedModel;
        assertCodexModelVersion(effectiveModel, host.clientVersion, 'model_override');
        patch.modelOverride = normalizedModel;
      }
    }
    if (payload.reasoning_effort_override !== undefined) {
      const rawEffort = payload.reasoning_effort_override?.trim() ?? '';
      if (rawEffort === '') {
        patch.reasoningEffortOverride = null;
      } else {
        const effectiveModel = patch.modelOverride ?? host.modelOverride ?? null;
        const normalizedEffort = normalizeReasoningEffortForModel(rawEffort, effectiveModel);
        if (normalizedEffort === null) {
          throw new ValidationError(`reasoning_effort_override must be one of: ${REASONING_EFFORTS.join(', ')}`, {
            param: 'reasoning_effort_override',
          });
        }
        patch.reasoningEffortOverride = normalizedEffort;
      }
    } else if (modelWasLegacy && patch.modelOverride !== null) {
      patch.reasoningEffortOverride = normalizeStoredCodexEffort(host.reasoningEffortOverride, rawModelOverride)
        ?? defaultCodexReasoningEffortForModel(patch.modelOverride ?? null);
    }
    if (payload.includeClaudeOverride) {
      // Known retired IDs store as their official successor; custom IDs stay verbatim.
      patch.claudeModelOverride = payload.claude_model_override
        ? normalizeClaudeModelReference(payload.claude_model_override) || null
        : null;
      if (patch.claudeModelOverride) {
        const policy = await readModelPolicy(this.db, ENGINE_CLAUDE);
        // A gated model (Mythos) is accepted only while its gate is open; an earlier stored one keeps rendering as its fallback.
        const needed = modelEntitlement(ENGINE_CLAUDE, patch.claudeModelOverride);
        if (needed && !policy.entitlements.includes(needed))
          throw new ValidationError(gateClosedMessage(needed), { param: 'claude_model_override' });
        assertClaudeModelVersion(patch.claudeModelOverride, host.claudeClientVersion, 'claude_model_override', policy);
      }
    }
    if (payload.clear_claude_reasoning_effort_override) patch.claudeReasoningEffortOverride = null;
    if (payload.grok_model_override !== undefined) {
      const value = payload.grok_model_override?.trim() ?? '';
      const model = value ? normalizeGrokModel(value) : null;
      if (value && !model) throw new ValidationError('Unsupported Grok model override', { param: 'grok_model_override' });
      patch.grokModelOverride = model;
    }
if (payload.kimi_model_override !== undefined) {
      const value = payload.kimi_model_override?.trim() ?? '';
      const model = value ? normalizeKimiModel(value) : null;
      if (value && !model) throw new ValidationError('Unsupported Kimi model override', { param: 'kimi_model_override' });
      patch.kimiModelOverride = model;
    }
    if (payload.grok_reasoning_effort_override !== undefined) {
      const value = payload.grok_reasoning_effort_override?.trim() ?? '';
      const effort = value ? normalizeGrokEffort(value, patch.grokModelOverride ?? host.grokModelOverride) : null;
      if (value && !effort) throw new ValidationError('Unsupported Grok reasoning effort override', { param: 'grok_reasoning_effort_override' });
      patch.grokReasoningEffortOverride = effort;
    }
if (payload.kimi_reasoning_effort_override !== undefined) {
      const value = payload.kimi_reasoning_effort_override?.trim() ?? '';
      const effort = value ? normalizeKimiEffort(value, patch.kimiModelOverride ?? host.kimiModelOverride) : null;
      if (value && !effort) throw new ValidationError('Unsupported Kimi reasoning effort override', { param: 'kimi_reasoning_effort_override' });
      patch.kimiReasoningEffortOverride = effort;
    }
    return this.patchOwned(id, patch, 'admin.host.model_overrides', {
      fqdn: host.fqdn,
      model_override: patch.modelOverride ?? host.modelOverride ?? null,
      reasoning_effort_override: patch.reasoningEffortOverride ?? host.reasoningEffortOverride ?? null,
      ...(payload.includeClaudeOverride ? { claude_model_override: patch.claudeModelOverride ?? null } : {}),
      ...(payload.clear_claude_reasoning_effort_override ? { claude_reasoning_effort_override: null } : {}),
      ...(payload.grok_model_override !== undefined ? { grok_model_override: patch.grokModelOverride } : {}),
      ...(payload.kimi_model_override !== undefined ? { kimi_model_override: patch.kimiModelOverride } : {}),
      ...(payload.grok_reasoning_effort_override !== undefined ? { grok_reasoning_effort_override: patch.grokReasoningEffortOverride } : {}),
      ...(payload.kimi_reasoning_effort_override !== undefined ? { kimi_reasoning_effort_override: patch.kimiReasoningEffortOverride } : {}),
    }, host);
  }

  /**
   * Pins one engine's client version on a host, or clears the pin (`null`). A
   * pin below the engine's floor is coerced upward (Codex) or refused (Grok,
   * Kimi), because a host pinned there would get a config its CLI refuses.
   */
  async setVersionOverride(id: number, engine: Engine, selection: string | null): Promise<ManagedHost> {
    const host = await this.requireById(id);
    const policy = VERSION_OVERRIDES[engine];
    let stored: string | null = null;
    if (selection !== null) {
      const normalized = normalizeSemver(selection);
      if (!isSemanticVersion(normalized)) {
        throw new ValidationError(policy.notSemver, { param: 'selection' });
      }
      if (policy.unsupported && !policy.unsupported.accepts(normalized)) {
        throw new ValidationError(policy.unsupported.message, { param: 'selection' });
      }
      stored = policy.pin ? policy.pin(normalized) : normalized;
    }
    const column = ENGINE_HOST_FIELDS[engine].clientVersionOverride;
    const key = engine === ENGINE_CODEX ? 'client_version_override' : `${engine}_client_version_override`;
    return this.patchOwned(id, { [column]: stored, updatedAt: nowIso() } as Partial<Host>, `admin.host.${key}`, {
      fqdn: host.fqdn,
      [key]: stored,
    }, host);
  }

  async setAgentsDocumentOverride(id: number, selection: string | number | null): Promise<ManagedHost> {
    const host = await this.requireById(id);
    let stored: number | null = null;
    if (selection !== null && selection !== '' && selection !== 'global') {
      const num = typeof selection === 'number' ? selection : Number.parseInt(String(selection), 10);
      if (!Number.isFinite(num) || num <= 0) {
        throw new ValidationError('selection must be a valid agents document id', {
          param: 'selection',
        });
      }
      stored = num;
    }
    return this.patchOwned(id, { agentsDocumentIdOverride: stored, updatedAt: nowIso() }, 'admin.host.agents_version_override', {
      fqdn: host.fqdn,
      agents_document_id_override: stored,
    }, host);
  }

  /**
   * Set or clear the host's extra AGENTS instructions. The audit trail records
   * size and digest only: the text itself is policy prose, and the log is not
   * where its history lives.
   */
  async setAgentsExtra(id: number, raw: unknown): Promise<ManagedHost> {
    const host = await this.requireById(id);
    const stored = normalizeHostAgentsExtra(raw);
    const summary = summarizeHostAgentsExtra(stored);
    const details = stored === null
      ? { fqdn: host.fqdn, cleared: true }
      : { fqdn: host.fqdn, agents_extra_bytes: summary.size_bytes, agents_extra_sha256: summary.sha256 };
    return this.patchOwned(id, { agentsExtra: stored, updatedAt: nowIso() }, 'admin.host.agents_extra', details, host);
  }

  /**
   * Set or clear the host's secret scope (`secret-scope.ts`). `null` lifts the
   * restriction; an array (possibly empty) limits the host's MCP secret tools
   * to those slugs. Takes effect on the host's next secret call.
   */
  async setSecretScope(id: number, raw: unknown): Promise<ManagedHost> {
    const host = await this.requireById(id);
    const scope = normalizeSecretScope(raw, 'scope');
    const stored = scope === null ? null : [...scope];
    const details = { fqdn: host.fqdn, secret_scope: stored };
    return this.patchOwned(id, { secretScope: stored, updatedAt: nowIso() }, 'admin.host.secret_scope', details, host);
  }

}
