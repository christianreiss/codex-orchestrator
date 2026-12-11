import { speechInputPolicy } from './speech-input.js';
import { rtkPolicy, RTK_VERSION } from './rtk.js';
import { rtkArtifacts } from './rtk-artifacts.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { AgentPolicyProfilesService } from './agent-policy-profiles.js';
import { housekeepingPolicy, type HousekeepingPolicy } from './session-housekeeping.js';
import { createHash } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import {
  hosts as hostsTable,
  agentsDocuments,
  agentsDocumentState,
  clientConfigDocuments,
  skills as skillsTable,
  versions,
  type Host,
} from '../db/schema.js';
import type { Database } from '../db/client.js';
import { ENGINE_CODEX, ENGINE_HOST_FIELDS, ENGINES, type Engine } from '../util/engine.js';
import { isoOffsetSeconds } from '../util/timestamp.js';
import { decryptOrNull } from '../security/secret-box.js';
import type { Keyring } from '../security/keyring.js';
import { wrapperBinaryUrl, type WrapperBinRegistry } from './wrapper-bin-registry.js';
import {
  compareWrapperVersions,
  hostRunningWrapperVersion,
  resolveHostWrapperTarget,
  type WrapperRolloutState,
} from './wrapper-rollout.js';
import type { WrapperSigningKeyService } from './wrapper-signing-key.js';
import { destroyDirectivesForHost } from './engine-destroy.js';
import { activeHostEngines, disabledEngines, hostEnginesList } from './host-engine-policy.js';
import { readFleetEngineState } from './engine-switch.js';
import { effectiveSkillDigest } from './skill-provenance.js';
import { readModelPolicy, type ModelPolicy } from './model-policy.js';
import { modelLaunchCatalog } from './model-defaults.js';
import { MODEL_TIER_OVERRIDES_KEY, tierResolver, type TierResolver } from './model-tiers.js';
import { normalizeClaudeModelReference } from './claude-models.js';
import { CLAUDE_AUTO_COMPACT_DEFAULT, claudeAutoCompactFragment, loadClaudeAutoCompact, type ClaudeAutoCompact } from './claude-auto-compact.js';
import { loadClaudeSkipAccountDialog } from './claude-account-dialog.js';
import { upgradeKimiModelId } from './kimi-models.js';
import { isTruthyFlagValue, SettingsService } from './settings.js';
import { withSpan, type TraceSpan } from '../observability/tracing.js';

/**
 * Per-host wrapper config bakery.
 *
 * Combines: hosts row + active agents document (per engine) + active
 * client_config_document (per engine) + the engine's published skills, plus
 * wrapper binary info from the registry. The result is sha-256'd, signed with
 * the active wrapper key (Ed25519), and persisted into `hosts.config_version`
 * only when the bake mutates state.
 *
 * The returned `payload` is the canonical JSON object (object form — the
 * route serializes it once with `canonicalStringify`). The returned
 * `signature.value` is base64 of the raw 64-byte Ed25519 signature over the
 * same canonical bytes.
 *
 * When more than one signing key is active the same canonical bytes are signed
 * by each of them and the extra signatures ride in `signatures`. They are
 * deliberately NOT part of `WrapperConfigPayload`: the signature is a sibling
 * of the signed payload, so adding signers changes no signed byte and no
 * already-deployed binary. `signature` stays the primary (oldest) key's.
 */

export const WRAPPER_CONFIG_SCHEMA_VERSION = 1;

/**
 * How long a baked config stays usable on a host, in seconds (30 days).
 *
 * The wrapper enforces this only when loading a config from disk — never on
 * bytes it has just fetched — so a host whose clock is ahead cannot lock itself
 * out. An expired config is recoverable without an operator: the wrapper
 * refetches using the expired config's own (still signature-verified)
 * credentials. See docs/wrapper-v2-architecture.md.
 */
export const WRAPPER_CONFIG_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface ConfigSignature {
  algo: 'ed25519';
  value: string;
  kid: string;
}

/**
 * A signature plus the fingerprint of the key that produced it. Kept separate
 * from `ConfigSignature` because that type is serialized onto the wire as-is:
 * the served `{payload, signature}` body must keep exactly the three keys
 * deployed wrappers already parse.
 */
export interface ConfigSignerSignature extends ConfigSignature {
  /** sha256 of the raw 32-byte Ed25519 public key, lowercase hex. */
  fingerprint: string;
}

export interface WrapperConfigPayload {
  schema_version: number;
  engine: Engine;
  issued_at: string;
  expires_at: string | null;
  speech_input?: Awaited<ReturnType<typeof speechInputPolicy>>;
  orchestrator: {
    base_url: string;
    api_key: string;
    ca_bundle_path: string | null;
    allow_insecure: boolean;
    installation_id: string;
    communicator_protocol?: number;
    communicator_sync_protocol?: number;
    communicator_state_protocol?: number;
    communicator_runtime_protocol?: number;
    communicator_cache_protocol?: number;
    communicator_update_protocol?: number;
  };
  host: {
    id: number;
    fqdn: string;
    secure: boolean;
    browseros_mcp_enabled?: boolean;
    engines: string;
    engines_list: Engine[];
    /** Engines switched off fleet-wide; omitted when none are. */
    fleet_disabled_engines?: Engine[];
    /** Open "destroy engine" requests this host must carry out; omitted when none. */
    destroy_engines?: Array<{ engine: Engine; request_id: string }>;
  };
  engine_options: Record<string, unknown>;
  session_housekeeping?: HousekeepingPolicy;
  rtk?: { enabled: boolean; protocol: 1; version: string; adapter_mode: 'instructions'; policy_revision: string; artifacts: Record<string, { url: string; sha256: string }> };
  agent_messaging: {
    enabled: boolean;
    relay_poll_seconds: number;
    queued_ttl_seconds: number;
    channel_preview_enabled: boolean;
    receiver_enabled: boolean;
    /** Codex only: the receiver re-queues "continue" after a transient model-capacity failure. */
    capacity_continue_enabled: boolean;
    listen_enabled: boolean;
  };
  wrapper: {
    version: string;
    track: string;
    auto_update: boolean;
    binary_url: string;
    binary_sha256: string;
  };
  documents: {
    agents: { id: number; sha256: string } | null;
    client_config: { id: number; sha256: string } | null;
  };
  skills: Array<{ slug: string; sha256: string }>;
  config_version: number;
  etag: string;
}

export interface BakeResult {
  payload: WrapperConfigPayload;
  signature: ConfigSignature;
  /**
   * One signature per active key over the same canonical bytes, oldest key
   * first. `signatures[0]` is `signature` with the signer's fingerprint added.
   */
  signatures: ConfigSignerSignature[];
  /** Whether `hosts.config_version` was bumped by this call (vs. served fresh). */
  bumped: boolean;
  /** The (possibly newly-bumped) config_version. */
  configVersion: number;
  /** Canonical JSON the signature is computed against. */
  canonicalJson: string;
}

export interface BakePlatform {
  os: string;
  arch: string;
}

export interface WrapperConfigService {
  /** Bake config for a host. Bumps `config_version`. */
  bakeForHost(
    host: Host,
    engine: Engine,
    publicBaseUrl: string,
    platform?: BakePlatform,
  ): Promise<BakeResult>;
}

export interface WrapperConfigDeps {
  communicatorEnabled?: boolean;
  communicatorSyncEnabled?: boolean;
  communicatorRuntimeEnabled?: boolean;
  communicatorUpdateEnabled?: boolean;
  /**
   * Staged cxx rollout state (services/wrapper-rollout.ts). Absent means no
   * gate: every host is offered the manifest's current build.
   */
  wrapperRollout?: () => Promise<WrapperRolloutState | null>;
  db: Database;
  keyring: Keyring;
  binaries: WrapperBinRegistry;
  signing: WrapperSigningKeyService;
  installationId: string;
  /** Optional overrides for engine-options sourced from version/settings rows. */
  settings?: WrapperConfigSettingsLoader;
}

export interface WrapperConfigSettingsLoader {
  silentFlag(engine: Engine): Promise<boolean>;
  adminThemeHint(): Promise<string | null>;
  autoUpdateDefault(): Promise<boolean>;
  wrapperTrack(): Promise<string>;
  /** Raw `model_tier_overrides`: the launch picker sorts by the operator's placements. */
  modelTierOverrides?(): Promise<string | null>;
  /** The fleet's Claude auto-compact choice (`claude-auto-compact.ts`); absent: the default (auto). */
  claudeAutoCompact?(): Promise<ClaudeAutoCompact>;
  /** Whether clx turns Claude Code's account-move dialog off (`claude-account-dialog.ts`); absent: on. */
  claudeSkipAccountDialog?(): Promise<boolean>;
}

/** No-op settings loader used when callers don't pass one. */
function defaultSettings(): WrapperConfigSettingsLoader {
  return {
    silentFlag: async () => false,
    adminThemeHint: async () => null,
    autoUpdateDefault: async () => true,
    wrapperTrack: async () => 'stable',
  };
}

/** The fleet `<persona>_silent` flag behind `engine_options.silent`. */
const SILENT_FLAG_KEYS: Record<Engine, string> = {
  codex: 'cdx_silent',
  claude: 'clx_silent',
  grok: 'cgx_silent',
  kimi: 'ckx_silent',
};

/**
 * The production loader: the admin settings rows the bake reads. Until
 * 2026-11-20 the route passed none, so `POST /admin/cdx-silent`,
 * `POST /admin/theme` and the fleet auto-update toggle never reached a signed
 * config (API-HOST-01). There is no stored wrapper track.
 */
export function createWrapperConfigSettingsLoader(db: Database): WrapperConfigSettingsLoader {
  const settings = new SettingsService(db);
  return {
    silentFlag: (engine) => settings.getFlag(SILENT_FLAG_KEYS[engine], false),
    adminThemeHint: async () => (await settings.getString('admin_theme'))?.trim().toLowerCase() || null,
    autoUpdateDefault: () => settings.getFleetAutoUpdate(),
    wrapperTrack: async () => 'stable',
    modelTierOverrides: () => settings.getRaw(MODEL_TIER_OVERRIDES_KEY),
    claudeAutoCompact: () => loadClaudeAutoCompact(settings),
    claudeSkipAccountDialog: () => loadClaudeSkipAccountDialog(settings),
  };
}

/**
 * The wrapper version this host last reported for one engine. Wrapper v2 is a
 * single `cxx` binary serving both engines, so a version reported under the
 * peer engine describes the same executable and is a valid fallback when this
 * engine has not checked in yet.
 */
function reportedWrapperVersion(host: Host, engine: Engine): string | null {
  const own = host[ENGINE_HOST_FIELDS[engine].wrapperVersion];
  return (own ?? '').trim() === ''
    ? (ENGINES.map((peer) => host[ENGINE_HOST_FIELDS[peer].wrapperVersion]).find(
        (version) => (version ?? '').trim() !== '',
      ) ?? null)
    : own;
}

export function createWrapperConfigService(deps: WrapperConfigDeps): WrapperConfigService {
  const settings = deps.settings ?? defaultSettings();

  async function activeAgentsDocId(engine: Engine): Promise<number | null> {
    const runtime = ownerRuntimeFor(deps.db);
    if (runtime) {
      runtime.assertOwner();
      const snapshot = runtime.state.snapshot(),
        state = snapshot
          .table('agentsDocumentState')
          .all()
          .find((row) => row.engine === engine);
      return (
        state?.activeDocumentId ??
        snapshot
          .table('agentsDocuments')
          .all()
          .filter((row) => row.engine === engine)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]?.id ??
        null
      );
    }
    // agents_document_state is a singleton table (id=1) with the active doc id.
    const rows = await deps.db
      .select()
      .from(agentsDocumentState)
      .where(eq(agentsDocumentState.engine, engine))
      .limit(1);
    const state = rows[0];
    if (state && state.activeDocumentId) return state.activeDocumentId;

    // Fallback: latest agents document for this engine
    const latest = await deps.db
      .select()
      .from(agentsDocuments)
      .where(eq(agentsDocuments.engine, engine))
      .orderBy(desc(agentsDocuments.updatedAt))
      .limit(1);
    return latest[0]?.id ?? null;
  }

  async function activeAgentsDocSha(
    engine: Engine,
    hostOverride: number | null,
  ): Promise<{
    id: number;
    sha256: string;
  } | null> {
    const id = hostOverride ?? (await activeAgentsDocId(engine));
    if (!id) return null;
    const runtime = ownerRuntimeFor(deps.db);
    if (runtime) {
      runtime.assertOwner();
      const row = runtime.state.snapshot().table('agentsDocuments').get(id);
      return row ? { id: row.id, sha256: row.sha256 } : null;
    }
    const rows = await deps.db.select().from(agentsDocuments).where(eq(agentsDocuments.id, id)).limit(1);
    const r = rows[0];
    return r ? { id: r.id, sha256: r.sha256 } : null;
  }

  async function activeClientConfig(engine: Engine): Promise<{ id: number; sha256: string } | null> {
    const runtime = ownerRuntimeFor(deps.db);
    if (runtime) {
      runtime.assertOwner();
      const row = runtime.state
        .snapshot()
        .table('clientConfigDocuments')
        .all()
        .filter((row) => row.engine === engine)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      return row ? { id: row.id, sha256: row.sha256 } : null;
    }
    const rows = await deps.db
      .select()
      .from(clientConfigDocuments)
      .where(eq(clientConfigDocuments.engine, engine))
      .orderBy(desc(clientConfigDocuments.updatedAt))
      .limit(1);
    const r = rows[0];
    return r ? { id: r.id, sha256: r.sha256 } : null;
  }

  async function activeSkills(engine: Engine): Promise<Array<{ slug: string; sha256: string }>> {
    const runtime = ownerRuntimeFor(deps.db);
    runtime?.assertOwner();
    const rows = runtime
      ? runtime.state.snapshot().table('skills').all().slice(0, 2000)
      : await deps.db.select().from(skillsTable).limit(2000);
    return rows
      .filter((s) => {
        if (s.deletedAt) return false;
        const e = s.engine;
        return e === null || e === undefined || e === '' || e === engine;
      })
      .map((s) => ({ slug: s.slug, sha256: effectiveSkillDigest(s, s.sha256) }));
  }

  async function agentMessagingGloballyEnabled(): Promise<boolean> {
    const runtime = ownerRuntimeFor(deps.db);
    if (runtime) {
      runtime.assertOwner();
      return isTruthyFlagValue(runtime.state.snapshot().setting('agent_messaging_enabled'), false);
    }
    const rows = await deps.db
      .select({ version: versions.version })
      .from(versions)
      .where(eq(versions.name, 'agent_messaging_enabled'))
      .limit(1);
    return isTruthyFlagValue(rows[0]?.version, false);
  }

  async function portalGloballyEnabled(): Promise<boolean> {
    const runtime = ownerRuntimeFor(deps.db);
    if (runtime) {
      runtime.assertOwner();
      return isTruthyFlagValue(runtime.state.snapshot().setting('agent_portal_enabled'), false);
    }
    const rows = await deps.db
      .select({ version: versions.version })
      .from(versions)
      .where(eq(versions.name, 'agent_portal_enabled'))
      .limit(1);
    return isTruthyFlagValue(rows[0]?.version, false);
  }

  function resolveApiKey(host: Host): string {
    const dec = decryptOrNull(host.apiKeyEnc, deps.keyring);
    if (dec) return dec;

    // Modern host rows keep only the SHA-256 digest in api_key. Never bake that
    // digest as though it were an API key: wrappers would receive a signed but
    // unusable configuration. Only legacy plaintext rows may fall back here.
    const legacy = host.apiKey ?? '';
    if (legacy.length === 64 && legacy === host.apiKeyHash) {
      throw new Error('host API key unavailable');
    }
    return legacy;
  }

  function engineOptions(
    host: Host,
    engine: Engine,
    opts: { silent: boolean; adminTheme: string | null },
    policy: ModelPolicy,
    tiers: TierResolver,
    autoCompact: ClaudeAutoCompact = CLAUDE_AUTO_COMPACT_DEFAULT,
    skipAccountDialog = true,
  ): Record<string, unknown> {
    if (engine === 'grok')
      return {
        silent: opts.silent,
        model_override: host.grokModelOverride ?? null,
        reasoning_effort_override: host.grokReasoningEffortOverride ?? null,
        grok_model_override: host.grokModelOverride ?? null,
        grok_reasoning_effort_override: host.grokReasoningEffortOverride ?? null,
        admin_theme_hint: opts.adminTheme,
        model_catalog: modelLaunchCatalog(engine, policy, undefined, tiers),
        ...(policy.latest_only ? { model_policy: policy } : {}),
      };
if (engine === 'kimi') {
      // Older rows may hold a retired ID (K3, K3 256K) the rendered config no longer defines.
      const kimiModel = host.kimiModelOverride ? upgradeKimiModelId(host.kimiModelOverride) : null;
      return {
        silent: opts.silent,
        model_override: kimiModel,
        reasoning_effort_override: host.kimiReasoningEffortOverride ?? null,
        kimi_model_override: kimiModel,
        kimi_reasoning_effort_override: host.kimiReasoningEffortOverride ?? null,
        admin_theme_hint: opts.adminTheme,
        model_catalog: modelLaunchCatalog(engine, policy, undefined, tiers),
        ...(policy.latest_only ? { model_policy: policy } : {}),
      };
    }
    if (engine === 'claude') {
      return {
        silent: opts.silent,
        // Older rows may hold a raw retired ID; the wrapper exports it as ANTHROPIC_MODEL.
        claude_model_override: host.claudeModelOverride ? normalizeClaudeModelReference(host.claudeModelOverride) : null,
        // Absent (unmanaged): auto-compact stays the user's; older wrappers ignore the key.
        ...(() => {
          const fragment = claudeAutoCompactFragment(autoCompact);
          return fragment ? { claude_auto_compact: fragment } : {};
        })(),
        // Pool account moves would otherwise stop at Claude Code's account dialog; absent when off.
        ...(skipAccountDialog ? { claude_skip_account_dialog: true } : {}),
        admin_theme_hint: opts.adminTheme,
        model_catalog: modelLaunchCatalog(engine, policy, host.claudeClientVersion, tiers),
        ...(policy.latest_only ? { model_policy: policy } : {}),
      };
    }
    return {
      silent: opts.silent,
      model_override: host.modelOverride ?? null,
      reasoning_effort_override: host.reasoningEffortOverride ?? null,
      admin_theme_hint: opts.adminTheme,
      model_catalog: modelLaunchCatalog(engine, policy, host.clientVersion, tiers),
      ...(policy.latest_only ? { model_policy: policy } : {}),
    };
  }

  async function wrapperBlock(host: Host, engine: Engine, publicBaseUrl: string, requested?: BakePlatform) {
    // The effective setting: the host's override, else the fleet default. The wrapper schedules its only
    // maintenance cron (nightly) from this, so it must be per host (docs/host-runtime-policy.md).
    const autoUpdate =
      host.autoUpdateOverride === null || host.autoUpdateOverride === undefined
        ? await settings.autoUpdateDefault()
        : host.autoUpdateOverride === 1;
    const track = await settings.wrapperTrack();
    const rollout = deps.wrapperRollout ? await deps.wrapperRollout() : null;
    const platformsToTry: Array<[string, string]> =
      requested?.os && requested?.arch
        ? [[requested.os, requested.arch]]
        : [
            ['linux', 'amd64'],
            ['linux', 'arm64'],
            ['darwin', 'arm64'],
            ['darwin', 'amd64'],
          ];
    for (const [os, arch] of platformsToTry) {
      const current = await deps.binaries.resolveCurrentBuild(engine, os, arch);
      if (!current) continue;
      // Same gate as /cron/check: a host the rollout has not admitted yet keeps
      // its current target. The updater applies only when both agree.
      const gated = resolveHostWrapperTarget(
        rollout,
        host.id,
        current.version,
        hostRunningWrapperVersion(host),
      );
      // A held host whose old build is gone falls back to current here; /cron/check
      // then offers no target at all, so the two disagree and nothing updates.
      const build =
        gated === current.version
          ? current
          : ((await deps.binaries.resolveVersion(engine, os, arch, gated)) ?? current);
      return {
        version: build.version,
        track,
        auto_update: autoUpdate,
        binary_url: wrapperBinaryUrl(publicBaseUrl, build.artifact, os, arch, build.version),
        binary_sha256: build.sha256,
      };
    }
    throw new WrapperBinaryUnavailableError(
      requested
        ? `no validated wrapper binary for ${engine}/${requested.os}-${requested.arch}`
        : `no validated wrapper binary for ${engine}`,
    );
  }

  /**
   * The bake itself. Split out only so `bakeForHost` can wrap it in a span
   * without pushing a hundred lines into a callback; the observability seam is
   * the wrapper, not this function.
   */
  async function bake(
    host: Host,
    engine: Engine,
    publicBaseUrl: string,
    platform: BakePlatform | undefined,
    span: TraceSpan,
  ): Promise<BakeResult> {
    const signers = await deps.signing.allActive();
    if (signers.length === 0) {
      throw new WrapperSigningUnavailableError();
    }

    const apiKey = resolveApiKey(host);
    // One clock read for both stamps: reading the clock twice could put
    // issued_at and expires_at on opposite sides of a second boundary, so the
    // signed lifetime would not be exactly the advertised TTL.
    const issuedAtDate = new Date();
    const issuedAt = isoOffsetSeconds(0, issuedAtDate);
    const expiresAt = isoOffsetSeconds(WRAPPER_CONFIG_TTL_SECONDS, issuedAtDate);

    // One span around the whole fan-out rather than one per member: awaiting
    // inside the array would serialize seven independent lookups. This is also
    // where `wrapperBlock` raises WrapperBinaryUnavailableError, so that exit
    // marks this span ERROR as well as the root.
    const [
      agents,
      clientCfg,
      skills,
      silent,
      adminTheme,
      wrapper,
      messagingEnabled,
      portalEnabled,
      fleet,
      policy,
      tierOverrides,
      autoCompact,
      skipAccountDialog,
    ] = await withSpan('wrapper.config.collect', { 'wrapper.engine': engine }, () =>
      Promise.all([
        activeAgentsDocSha(engine, host.agentsDocumentIdOverride ?? null),
        activeClientConfig(engine),
        activeSkills(engine),
        settings.silentFlag(engine),
        settings.adminThemeHint(),
        wrapperBlock(host, engine, publicBaseUrl, platform),
        agentMessagingGloballyEnabled(),
        portalGloballyEnabled(),
        readFleetEngineState(deps.db),
        readModelPolicy(deps.db, engine),
        // Unreadable placements sort by the registry tiers.
        (settings.modelTierOverrides?.() ?? Promise.resolve(null)).catch(() => null),
        // Only Claude reads it; an unreadable row bakes the default.
        engine === 'claude'
          ? (settings.claudeAutoCompact?.() ?? Promise.resolve(CLAUDE_AUTO_COMPACT_DEFAULT)).catch(() => CLAUDE_AUTO_COMPACT_DEFAULT)
          : Promise.resolve(CLAUDE_AUTO_COMPACT_DEFAULT),
        // Only Claude reads it; an unreadable row bakes the default (on).
        engine === 'claude'
          ? (settings.claudeSkipAccountDialog?.() ?? Promise.resolve(true)).catch(() => true)
          : Promise.resolve(true),
      ]),
    );
    // Assigned *and* not switched off fleet-wide. A suspended engine still
    // gets a config (see routes/wrapper-v2), but nothing that would let it run:
    // no bus, no receiver.
    const engineActive = host.status === 'active' && activeHostEngines(host.engines, fleet).includes(engine);
    const fleetDisabled = disabledEngines(fleet);
    const destroyEngines = await destroyDirectivesForHost(deps.db, host.id);

    // Provisioning gate only. The fleet switch is the only switch, so the bus
    // is baked in for every active host running this engine — including
    // insecure ones, whose calls the server authorizes per operation against
    // their allowed window. Gating the bake on the window instead would make
    // the agent_* tools appear and disappear every few minutes.
    const messagingBaked = messagingEnabled && engineActive;

    // Bump config_version atomically; the new value becomes part of the
    // payload so the etag/signature change visibly when state changes.
    const owner = ownerRuntimeFor(deps.db);
    owner?.assertOwner();
    let newVersion = owner
      ? 0
      : await withSpan('wrapper.config.bump_version', {}, () => bumpConfigVersion(deps.db, host.id));
    span.setAttribute('wrapper.config_version', newVersion);

    const freebsd = platform?.os === 'freebsd';
    const draft: Omit<WrapperConfigPayload, 'etag'> = {
      schema_version: WRAPPER_CONFIG_SCHEMA_VERSION,
      engine,
      issued_at: issuedAt,
      expires_at: expiresAt,
      orchestrator: {
        base_url: publicBaseUrl.replace(/\/+$/, ''),
        api_key: apiKey,
        ca_bundle_path: null,
        allow_insecure: Boolean(host.curlInsecure),
        installation_id: deps.installationId,
        ...(deps.communicatorEnabled ? { communicator_protocol: 1 } : {}),
        ...(deps.communicatorEnabled && deps.communicatorSyncEnabled
          ? { communicator_sync_protocol: 1 }
          : {}),
        ...(deps.communicatorEnabled && owner
          ? { communicator_state_protocol: 1 }
          : {}),
        ...(deps.communicatorRuntimeEnabled && !freebsd ? { communicator_runtime_protocol: 1 } : {}),
        // Old callers keep their warm-launch protocol; capable callers require
        // protocol 3 keeps content locally; admissions still require the server.
        ...(deps.communicatorEnabled && deps.communicatorSyncEnabled
          ? {
              communicator_cache_protocol:
                /^v?\d{1,2}\.\d+\.\d+(?:[-+].*)?$/.test(reportedWrapperVersion(host, engine) ?? '') &&
                compareWrapperVersions(reportedWrapperVersion(host, engine)!, '0.9.122') >= 0
                  ? compareWrapperVersions(reportedWrapperVersion(host, engine)!, '0.9.128') >= 0
                    ? 3
                    : 2
                  : 1,
            }
          : {}),
        ...(deps.communicatorEnabled && deps.communicatorUpdateEnabled
          ? { communicator_update_protocol: 1 }
          : {}),
      },
      host: {
        id: host.id,
        fqdn: host.fqdn,
        secure: Boolean(host.secure),
        browseros_mcp_enabled: Boolean(host.browserosMcpEnabled),
        engines: host.engines,
        engines_list: hostEnginesList(host.engines),
        ...(fleetDisabled.length > 0 ? { fleet_disabled_engines: fleetDisabled } : {}),
        ...(destroyEngines.length > 0 ? { destroy_engines: destroyEngines } : {}),
      },
      speech_input: await speechInputPolicy(deps.db, engine),
      engine_options: {
        ...engineOptions(host, engine, { silent, adminTheme }, policy, tierResolver(tierOverrides), autoCompact, skipAccountDialog),
        ...(engine === ENGINE_CODEX && freebsd ? {
          native_full_access: (await new AgentPolicyProfilesService(deps.db).enforcementForHost(host.id)).codex.sandbox_mode.value === 'danger-full-access',
        } : {}),
      },
      session_housekeeping: (({ enabled, retention_days, max_bytes, min_age_days }) => ({
        enabled,
        retention_days,
        max_bytes,
        min_age_days,
      }))(await housekeepingPolicy(deps.db, engine, host.id)),
      rtk: await (async () => {
        const rtk = await rtkPolicy(deps.db, engine, host.id);
        return { enabled: engineActive && rtk.enabled && !freebsd, protocol: 1 as const, version: RTK_VERSION, adapter_mode: rtk.adapter_mode, policy_revision: rtk.policy_revision, artifacts: rtkArtifacts(publicBaseUrl, engine) };
      })(),
      agent_messaging: {
        enabled: messagingBaked,
        relay_poll_seconds: 25,
        queued_ttl_seconds: 86_400,
        channel_preview_enabled: engine === 'claude' && fleet[engine] && (messagingBaked || portalEnabled),
        receiver_enabled: engineActive && (messagingBaked || portalEnabled),
        // Follows the receiver grant: the continue is injected through the same
        // app-server queue, so revoking the receiver revokes it too.
        capacity_continue_enabled: engine === 'codex' && engineActive && (messagingBaked || portalEnabled),
        // The model-initiated receive plane (`agent_listen`), which direct messaging
        // needs to keep an agent on the line. It mirrors the fleet switch
        // because that switch is deliberately the only Agent Messaging switch;
        // this stays a separate signed field so listen can be revoked without
        // taking the whole bus down, and so the broker has something to enforce.
        listen_enabled: messagingBaked,
      },
      wrapper,
      documents: {
        agents,
        client_config: clientCfg,
      },
      skills,
      config_version: newVersion,
    };

    if (owner) {
      // Opaque semantic fingerprint, never an ordering or antirollback counter.
      // Clock-only refreshes do not publish host changes or cause fetch loops.
      newVersion = semanticConfigVersion(draft);
      draft.config_version = newVersion;
      span.setAttribute('wrapper.config_version', newVersion);
    }

    // Hashing + signing, one span. `wrapper.signer_count` is the only thing
    // about the keys that reaches a span: no kid, no fingerprint, no signature
    // value and none of the canonical bytes, which carry the host's api_key.
    const signed = await withSpan(
      'wrapper.config.sign',
      { 'wrapper.signer_count': signers.length },
      async () => {
        const canonicalForHashing = canonicalStringify(draft);
        const etag = createHash('sha256').update(canonicalForHashing).digest('hex');
        const payload: WrapperConfigPayload = { ...draft, etag } as WrapperConfigPayload;
        const canonicalForSigning = canonicalStringify(payload);
        const signatures: ConfigSignerSignature[] = signers.map((signer) => ({
          algo: 'ed25519',
          value: signer.sign(canonicalForSigning).toString('base64'),
          kid: signer.kid,
          fingerprint: signer.fingerprint,
        }));
        return { payload, signatures, canonicalForSigning };
      },
    );

    const primary = signed.signatures[0]!;
    // Rebuilt key-by-key rather than spread: `signature` is serialized onto
    // the wire and must keep exactly the keys deployed wrappers parse.
    const signature: ConfigSignature = {
      algo: primary.algo,
      value: primary.value,
      kid: primary.kid,
    };

    return {
      payload: signed.payload,
      signature,
      signatures: signed.signatures,
      bumped: !owner,
      configVersion: newVersion,
      canonicalJson: signed.canonicalForSigning,
    };
  }

  return {
    async bakeForHost(host, engine, publicBaseUrl, platform) {
      // Root of the bake subtree. Under an HTTP handler that already opened a
      // span this nests inside it; a standalone caller gets a trace of its own.
      return withSpan(
        'wrapper.config.bake',
        {
          'wrapper.host_id': host.id,
          'wrapper.engine': engine,
          'wrapper.schema_version': WRAPPER_CONFIG_SCHEMA_VERSION,
        },
        (span) => bake(host, engine, publicBaseUrl, platform, span),
      );
    },
  };
}

export class WrapperSigningUnavailableError extends Error {
  constructor() {
    super('wrapper v2 signing key not configured');
    this.name = 'WrapperSigningUnavailableError';
  }
}

export class WrapperBinaryUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WrapperBinaryUnavailableError';
  }
}

async function bumpConfigVersion(db: Database, hostId: number): Promise<number> {
  return db.transaction(async (tx) => {
    // SELECT ... FOR UPDATE locks the row so concurrent bakes for the same
    // host serialize instead of both reading the same `cur` and computing
    // the same `next` (which would stamp two different payloads with an
    // identical config_version).
    const rows = await tx
      .select({ configVersion: hostsTable.configVersion })
      .from(hostsTable)
      .where(eq(hostsTable.id, hostId))
      .for('update')
      .limit(1);
    const cur = rows[0]?.configVersion ?? 0;
    const next = cur + 1;
    await tx.update(hostsTable).set({ configVersion: next }).where(eq(hostsTable.id, hostId));
    return next;
  });
}

/**
 * Tiny canonical-JSON stringifier: sorts object keys recursively, leaves array
 * order intact, uses standard `JSON.stringify` for scalar encoding so the
 * signature input is identical regardless of the order keys happened to land
 * in. NOT a full JCS implementation — sufficient for our flat-ish payload.
 */
export function canonicalStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      out[key] = sortKeys(obj[key]);
    }
    return out;
  }
  return value;
}

/** Stable across owner epochs and credential-envelope renewal. Fits Go int64 and JS exact integers. */
export function semanticConfigVersion(payload: Record<string, unknown>): number {
  const {
    issued_at: _issued,
    expires_at: _expires,
    config_version: _version,
    etag: _etag,
    ...content
  } = payload;
  return Math.max(
    1,
    Number.parseInt(createHash('sha256').update(canonicalStringify(content)).digest('hex').slice(0, 13), 16),
  );
}
