import { hostHoldsPlanRole, plansEnabled } from './plans/module.js';
import { versionCompare } from './wrapper-bin-registry.js';
import { speechInputPolicy } from './speech-input.js';
import { loadClaudeSessionSwitches } from './claude-session-switches.js';
import { mutateOwnerState, ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { servedAgentDocument } from '../control-plane/state/agent-documents.js';
import { appendHostAgentsExtra } from './host-agents-extra.js';
import { renderChildGuidance } from './guidance/child.js';
/**
 * Host-facing agents + client config retrieval.
 */
import { advisorConfigured, advisorCxxSupport, reportedDaemonVersion } from './advisor.js';
import type { Database } from '../db/client.js';
import { agentsDocuments } from '../db/schema.js';
import type { Host } from '../db/schema.js';
import { buildManagedMemoryRouting } from './managed-memory-routing.js';
import { persistAuditLog } from './audit-log.js';
import { nowIso } from '../util/timestamp.js';
import { ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI, ENGINES, type Engine } from '../util/engine.js';
import { decryptOrNull } from '../security/secret-box.js';
import type { Keyring } from '../security/keyring.js';
import { McpSessionService } from './mcp-session.js';
import { insecureWindowActive } from './insecure-window.js';
import {
  managedMcpAvailability,
  renderTomlForHost,
  renderClaudeSettingsPartialForHost,
} from './client-config.js';
import { normalizeSettings } from './config-normalizer.js';
import { HostSkillsService } from './host-skills.js';
import { ProjectsService } from './projects.js';
import { SecretsService } from './secrets.js';
import { SettingsService } from './settings.js';
import { GitDirectorService, GIT_DIRECTOR_ENABLED_FLAG } from './git-director.js';
import { DEFAULT_GIT_COMMIT_SETTINGS, readGitCommitSettings } from './git-commit-settings.js';
import { AgentTransfersService, TRANSFERS_ENABLED_FLAG } from './agent-transfers.js';
import { FEEDBACK_ENABLED_KEY } from './feedback-contract.js';
import { FEEDBACK_MODE_KEY } from './feedback/contract.js';
import { WORKFLOWS_MIN_CXX_VERSION } from './managed-workflows-skill.js';
import { AGENT_MESSAGING_ENABLED_KEY } from './agent-messaging.js';
import { API_KEYS_IN_CHAT_ALLOWED_KEY } from './api-keys-in-chat.js';
import { buildModelTierTable, MODEL_TIER_CHECK_ENABLED_KEY, MODEL_TIER_OVERRIDES_KEY, SUBAGENT_MODEL_SELECTION_ENABLED_KEY, tierResolver, type ConfiguredModel } from './model-tiers.js';
import { buildModelPolicy, readModelPolicy } from './model-policy.js';
import { gatedModelFallback, type ModelEntitlement } from './model-entitlements.js';
import { readFleetEngineState } from './engine-switch.js';
import { activeHostEngines } from './host-engine-policy.js';
import { daemonExecutionEnabled } from './host-daemon/policy.js';
import { compareWrapperVersions, highestVersion, hostRunningWrapperVersion } from './wrapper-rollout.js';
import { DEFAULT_CODEX_MODEL } from './codex-model-upgrades.js';
import { GROK_DEFAULT_MODEL } from './grok-models.js';
import { KIMI_DEFAULT_MODEL, upgradeKimiModelId } from './kimi-models.js';
import { normalizeClaudeModel, normalizeStoredModel } from './config-normalizer.js';
import { codexModelUpgradesForHost } from './codex-model-support.js';
import {
  AGENTS_GENERATION_MODE_KEY,
  baseBodyForMode,
  normalizeAgentsGenerationMode,
  type AgentsGenerationMode,
} from './agents-generation-mode.js';
import {
  GUIDANCE_CLAIMS_INLINE_KEY,
  GUIDANCE_MESSAGING_INLINE_KEY,
  renderManagedAgentFeatures,
  type ManagedAgentFeatureContext,
  type ManagedFeatureState,
} from './managed-agents-features.js';
import { type SecurityLevels } from './agent-security-levels.js';
import { type AgentPolicyProvenanceEntry } from './agent-policy-composer.js';
import { AgentPolicyProfilesService } from './agent-policy-profiles.js';
import {
  normalizeResponseVerbosityLevel,
  RESPONSE_VERBOSITY_SETTINGS_KEY,
  type ResponseVerbosityLevel,
} from './agent-response-style.js';
import { ADDRESS_FORM_SETTINGS_KEY, DEFAULT_ADDRESS_FORM, normalizeAddressForm, type AddressForm } from './agent-address-form.js';
import { SLOP_JOBS_ENABLED_FLAG } from './slop-jobs-tool-names.js';
import { BROWSER_ENABLED_FLAG } from './browser/config.js';
import { callsAvailable } from './calls/ring.js';
import { PROJECT_CHANGELOG_ENABLED_FLAG } from './project-changelog-flags.js';
import { PROJECT_BOARD_ENABLED_FLAG } from './board/module.js';
import { sha256Hex } from '../security/hash.js';


export class HostAgentsService {
  private readonly publicBaseUrl: string | null;
  private readonly keyring: Keyring | null;
  private readonly mcpSessions: McpSessionService;
  private readonly skills: HostSkillsService;
  private readonly projects: ProjectsService;
  private readonly secrets: SecretsService;
  private readonly settings: SettingsService;
  private readonly gitDirector: GitDirectorService;
  private readonly transfers: AgentTransfersService;
  private readonly profiles: AgentPolicyProfilesService;

  constructor(
    private readonly db: Database,
    deps: { publicBaseUrl?: string | null; keyring?: Keyring | null } = {},
  ) {
    this.publicBaseUrl = deps.publicBaseUrl?.replace(/\/+$/, '') ?? null;
    this.keyring = deps.keyring ?? null;
    this.mcpSessions = new McpSessionService(db);
    this.skills = new HostSkillsService(db);
    this.projects = new ProjectsService(db);
    this.settings = new SettingsService(db);
    // No keyring: this instance only ever answers "is the module on, and how
    // many live secrets exist?". Rendering guidance must not be able
    // to touch ciphertext, and omitting the keyring makes that structural.
    this.secrets = new SecretsService({ db });
    // No judge, for the same reason the SecretsService above gets no keyring:
    // this instance only ever answers "is the module on, and how many clones can
    // this host see?". Rendering a guidance block must not be able to reach a
    // model, and omitting the judge makes that structural rather than a promise.
    this.gitDirector = new GitDirectorService({ db, settings: this.settings });
    // Same reasoning again: this instance only ever answers "is the pool on,
    // and how many files does it hold?". `dataRoot` is deliberately a path this
    // renderer never touches -- counting live rows reads no bytes -- so a
    // guidance render cannot reach the transfer store's disk.
    this.transfers = new AgentTransfersService({ db, settings: this.settings, dataRoot: '' });
    this.profiles = new AgentPolicyProfilesService(db);
  }

  /**
   * The posture this host is served at.
   *
   * Assigned profile, else the fleet default, else the built-in Standard
   * vector. The lookup degrades rather than throws: this runs on the launch
   * path, so a missing row must fall back to today's posture, never to no
   * document at all.
   */
  private async resolvePosture(host: Host): Promise<SecurityLevels> {
    return await this.profiles.resolveForHost(Number(host.id));
  }

  /**
   * The fleet's response verbosity dial. Global, not per-host (see
   * `agent-response-style.ts`) — a settings read failure degrades to level 0,
   * the no-op default, same discipline as `generationMode()` below.
   */
  private async resolveResponseVerbosity(): Promise<ResponseVerbosityLevel> {
    const raw = await this.settings.getInt(RESPONSE_VERBOSITY_SETTINGS_KEY, 0).catch(() => 0);
    return normalizeResponseVerbosityLevel(raw);
  }

  /** The fleet's formal/informal address form; a read failure degrades to the default. */
  private async resolveAddressForm(): Promise<AddressForm> {
    const raw = await this.settings.getString(ADDRESS_FORM_SETTINGS_KEY, DEFAULT_ADDRESS_FORM).catch(() => DEFAULT_ADDRESS_FORM);
    return normalizeAddressForm(raw);
  }

  /**
   * The fleet's AGENTS.md generation mode.
   *
   * Public because the admin render route composes the operator's draft itself
   * and has to apply the same mode this serve path will, or the live preview
   * would show a document no host receives. The `.catch(() => null)` is the same
   * degrade-don't-500 discipline as the feature gates below, and the normalizer
   * turns every failure into `managed`: a settings read that fails must serve
   * today's document, never a stripped one.
   */
  async generationMode(): Promise<AgentsGenerationMode> {
    const raw = await this.settings.getString(AGENTS_GENERATION_MODE_KEY).catch(() => null);
    return normalizeAgentsGenerationMode(raw);
  }

  /**
   * Render the exact current document a host would receive, without recording
   * a host sync. Admin preview uses this instead of calling `retrieve`, so an
   * operator opening the preview cannot manufacture telemetry.
   */
  async renderCurrent(host: Host, engine: Engine = ENGINE_CODEX): Promise<Record<string, unknown>> {
    return await this.renderForHost(host, engine, false);
  }

  /**
   * Render an unsaved canonical base with the selected host's live feature
   * gates. `levels` carries the operator's *draft* posture: without it the
   * preview would render at the saved posture while sliders are being dragged,
   * which is the worst possible failure for a preview.
   */
  async renderDraft(
    host: Host,
    baseBody: string,
    engine: Engine = ENGINE_CODEX,
    levels?: SecurityLevels,
    baseProvenance?: readonly AgentPolicyProvenanceEntry[],
    responseVerbosityLevel?: ResponseVerbosityLevel,
    addressForm?: AddressForm,
  ): Promise<Record<string, unknown>> {
    const featureContext = await this.resolveManagedFeatureContext(host, engine);
    const verbosity = responseVerbosityLevel ?? (await this.resolveResponseVerbosity());
    const rendered = renderManagedAgentFeatures(baseBody, featureContext, levels, baseProvenance, verbosity, addressForm ?? (await this.resolveAddressForm()));
    // The preview shows what this host would receive, host instructions included.
    const hostExtra = appendHostAgentsExtra(rendered.body, host);
    const servedSha = sha256Hex(hostExtra.body);
    return {
      status: 'ok',
      version_id: null,
      sha256: servedSha,
      base_sha256: sha256Hex(baseBody),
      managed_sha256: rendered.managed_sha256,
      policy_sha256: rendered.policy_sha256,
      features_sha256: rendered.features_sha256,
      sections: rendered.sections,
      // Preview-only. The serve path (`renderForHost`) deliberately omits these:
      // they are console affordances, and every extra key there is a byte a host
      // would have to ignore.
      provenance: rendered.provenance,
      axis_sections: rendered.axis_sections,
      ...(hostExtra.sha256 ? { host_instructions_sha256: hostExtra.sha256 } : {}),
      updated_at: null,
      size_bytes: Buffer.byteLength(hostExtra.body, 'utf8'),
      content: hostExtra.body,
    };
  }

  async retrieve(
    providedSha: string | null,
    host: Host,
    engine: Engine = ENGINE_CODEX,
  ): Promise<Record<string, unknown>> {
    const rendered = await this.renderForHost(host, engine, true);
    if (rendered['status'] === 'missing') {
      return rendered;
    }

    const { content, ...metadata } = rendered;
    const served = String(content ?? '');
    const servedSha = String(metadata['sha256'] ?? '');
    // Compare against the SERVED hash: comparing the canonical one would report
    // `unchanged` to a host whose on-disk copy predates the managed block.
    const status = providedSha && servedSha === providedSha ? 'unchanged' : 'updated';
    const out: Record<string, unknown> = { ...metadata, status };
    if (status !== 'unchanged') out['content'] = served;
    return out;
  }

  /**
   * The native-child document (card #8): the short policy a native subagent needs, plus this
   * host's own instructions, which no lane lowers. Same digest protocol as `retrieve`.
   * `missing` where the host is served no main document, and `not_applicable` where the main
   * document renders no work lanes; the wrapper then leaves children on the main file.
   */
  async retrieveChild(providedSha: string | null, host: Host, engine: Engine = ENGINE_CODEX): Promise<Record<string, unknown>> {
    const row = await this.resolveServedDocument(host, engine, false);
    if (!row) return { status: 'missing' };
    const featureContext = await this.resolveManagedFeatureContext(host, engine);
    const fleet = renderChildGuidance(featureContext, await this.resolvePosture(host));
    if (fleet === null) return { status: 'not_applicable' };
    const served = appendHostAgentsExtra(fleet, host).body;
    const sha256 = sha256Hex(served);
    const status = providedSha && providedSha === sha256 ? 'unchanged' : 'updated';
    return {
      status,
      sha256,
      size_bytes: Buffer.byteLength(served, 'utf8'),
      ...(status === 'unchanged' ? {} : { content: served }),
    };
  }

  private async renderForHost(
    host: Host,
    engine: Engine,
    recordMissingOverride: boolean,
  ): Promise<Record<string, unknown>> {
    const featureContext = await this.resolveManagedFeatureContext(host, engine);
    const memoryRouting = buildManagedMemoryRouting(featureContext.memory.enabled);
    const row = await this.resolveServedDocument(host, engine, recordMissingOverride);
    if (!row) {
      return { status: 'missing', memory_routing: memoryRouting };
    }

    // The generation mode decides what the stored row contributes; the policy
    // block and the feature block below are host guarantees and are appended
    // either way. `base_sha256` therefore has to describe the base that was
    // actually rendered — reusing `row.sha256` would report the stored canonical
    // hash for bytes that were never served, and disagree with `renderDraft`,
    // which hashes the base it used.
    const body = baseBodyForMode(await this.generationMode(), row);
    const baseSha = sha256Hex(body);
    const rendered = renderManagedAgentFeatures(
      body,
      featureContext,
      await this.resolvePosture(host),
      undefined,
      await this.resolveResponseVerbosity(),
      await this.resolveAddressForm(),
    );
    // Per-host instructions go last, after the managed blocks. The served hash
    // covers them, so changing only this host's text still makes its wrapper
    // rewrite the file on the next sync.
    const hostExtra = appendHostAgentsExtra(rendered.body, host);
    const served = hostExtra.body;
    const servedSha = sha256Hex(served);
    return {
      status: 'ok',
      version_id: Number(row.id),
      sha256: servedSha,
      base_sha256: baseSha,
      managed_sha256: rendered.managed_sha256,
      policy_sha256: rendered.policy_sha256,
      features_sha256: rendered.features_sha256,
      sections: rendered.sections,
      memory_routing: memoryRouting,
      // Present only when the host has instructions, so a host without them
      // gets exactly the response it got before the feature existed.
      ...(hostExtra.sha256 ? { host_instructions_sha256: hostExtra.sha256 } : {}),
      updated_at: row.updatedAt,
      size_bytes: Buffer.byteLength(served, 'utf8'),
      content: served,
    };
  }

  async retrieveConfig(
    providedSha: string | null,
    host: Host,
    engine: Engine = ENGINE_CODEX,
    opts: { home?: string | null; username?: string | null } = {},
  ): Promise<Record<string, unknown>> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const metadata = owner.state.snapshot().table('clientConfigDocuments').by('engine', engine)[0];
    const bodyFromState = metadata
      ? owner.state.snapshot().content('clientConfigDocuments', metadata.id, 'body')
      : undefined;
    if (metadata && typeof bodyFromState !== 'string')
      throw new Error('Current configuration missing from owner state');
    const rows = metadata
        ? [{ ...metadata, body: bodyFromState as string }]
        : [];
    // Native engine settings are not interchangeable: borrowing Codex's base
    // would send a GPT model and Codex-only options to Claude.
    const row = rows.find((candidate) => candidate.engine === engine);
    if (!row) {
      return { status: 'missing' };
    }
    const body = row.body ?? '';
    const baseSha = row.sha256 || sha256Hex(body);
    let rendered: {
      content: string;
      sha256: string;
      size_bytes: number;
      profiles?: Array<{ name: string; sha256: string; content: string }>;
      owned_paths?: string[];
    } = {
      content: body,
      sha256: baseSha,
      size_bytes: Buffer.byteLength(body, 'utf8'),
    };
    const settings = row.settings && typeof row.settings === 'object' ? structuredClone(row.settings) : null;
    if (settings && engine === 'grok' && host.grokClientVersion && versionCompare(host.grokClientVersion, '1.0.75') >= 0) {
      const speech = await speechInputPolicy(this.db, engine);
      const value = settings as Record<string, unknown>;
      const native = value.native_settings && typeof value.native_settings === 'object' ? value.native_settings as Record<string, unknown> : {};
      const ui = native.ui && typeof native.ui === 'object' ? native.ui : {};
      value.native_settings = { ...native, ui: { ...ui, voice_keybind_enabled: speech.enabled } };
    }
    const apiKey = this.resolveApiKey(host);
    const managedMcpToken =
      settings && this.publicBaseUrl && apiKey ? await this.insecureMcpToken(host) : null;
    // Provisioning only: the fleet switch decides whether the bus is wired
    // into the rendered config. Insecure hosts are authorized per operation
    // against their allowed window, not by withholding the MCP server.
    const agentMessagingEnabled =
      host.status === 'active' && (await this.settings.getFlag(AGENT_MESSAGING_ENABLED_KEY, false));
    if (settings && this.publicBaseUrl && apiKey) {
      rendered = renderTomlForHost({
        settings,
        modelPolicy: engine === ENGINE_CODEX || engine === ENGINE_CLAUDE ? await readModelPolicy(this.db, engine) : undefined,
        host,
        baseUrl: this.publicBaseUrl,
        apiKey,
        engine,
        managedMcpToken,
        home: opts.home ?? null,
        username: opts.username ?? null,
        agentMessagingEnabled,
        securityLevels: await this.resolvePosture(host),
      });
    }
    const status = providedSha && rendered.sha256 === providedSha ? 'unchanged' : 'updated';
    const out: Record<string, unknown> = {
      status,
      version_id: Number(row.id),
      sha256: rendered.sha256,
      base_sha256: baseSha,
      updated_at: row.updatedAt,
      size_bytes: rendered.size_bytes,
    };
    if (status !== 'unchanged') out['content'] = rendered.content;
    // Profile sidecars ride every response, `unchanged` included: they have their
    // own digests and the wrapper prunes what is missing from a present list. The
    // key is absent for a Codex that still reads `[profiles.*]` from config.toml,
    // and for engines without profiles, so an older reply can never prune.
    if (rendered.profiles !== undefined) out['profiles'] = rendered.profiles;
    if (rendered.owned_paths !== undefined) out['owned_paths'] = rendered.owned_paths;
    return out;
  }

  /**
   * The short-lived MCP credential of an insecure host. Only while its access
   * window is open: the nightly content sync passes without one, and a token
   * from it would open /mcp for hours. The config then has no fleet MCP entry;
   * a launch opens the window first and gets a complete one.
   */
  private async insecureMcpToken(host: Host): Promise<string | null> {
    return host.secure || !insecureWindowActive(host) ? null : (await this.mcpSessions.issue(host.id)).token;
  }

  /**
   * Claude settings as a deep-merge PARTIAL: only fleet-managed keys plus the
   * `owned_paths` list the wrapper uses to add/update/remove them without
   * clobbering user-owned keys. The partial is always included (it is small);
   * the wrapper dedups by comparing its merged result to the on-disk file.
   */
  async retrieveClaudeSettings(
    host: Host,
    opts: { home?: string | null; username?: string | null } = {},
  ): Promise<Record<string, unknown>> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const rows = owner.state.snapshot().table('clientConfigDocuments').by('engine', ENGINE_CLAUDE);
    // Claude-only lookup. There is deliberately NO codex fallback here: a codex
    // client_config carries a codex `model` (e.g. gpt-5.6-terra) that would otherwise
    // leak into Claude's settings.json. When no claude config exists we still
    // render from an EMPTY base so the managed clx MCP block is injected, but no
    // model (or any other key) is borrowed from codex. (The db-fake test harness
    // ignores WHERE, so filter the engine in JS too — `rows[0]` could be codex.)
    const row = rows.find((r) => r.engine === ENGINE_CLAUDE);
    const settings = row && row.settings && typeof row.settings === 'object' ? row.settings : {};
    const apiKey = this.resolveApiKey(host);
    if (!this.publicBaseUrl || !apiKey) {
      return { status: 'missing', owned_paths: [], partial: {} };
    }
    const managedMcpToken = await this.insecureMcpToken(host);
    // Provisioning only: the fleet switch decides whether the bus is wired
    // into the rendered config. Insecure hosts are authorized per operation
    // against their allowed window, not by withholding the MCP server.
    const agentMessagingEnabled =
      host.status === 'active' && (await this.settings.getFlag(AGENT_MESSAGING_ENABLED_KEY, false));
    const speech = await speechInputPolicy(this.db, ENGINE_CLAUDE);
    const rendered = renderClaudeSettingsPartialForHost({
      settings,
      modelPolicy: await readModelPolicy(this.db, ENGINE_CLAUDE),
      host,
      baseUrl: this.publicBaseUrl,
      apiKey,
      engine: ENGINE_CLAUDE,
      managedMcpToken,
      home: opts.home ?? null,
      username: opts.username ?? null,
      agentMessagingEnabled,
      securityLevels: await this.resolvePosture(host),
      responseVerbosityLevel: await this.resolveResponseVerbosity(),
      claudeSwitches: await loadClaudeSessionSwitches(this.settings),
    });
    // Project only on versions with the voice object; do not raise the native-settings floor.
    if (host.claudeClientVersion && versionCompare(host.claudeClientVersion, '2.1.92') >= 0) {
      const voice = rendered.partial.voice;
      rendered.partial.voice = { ...(voice && typeof voice === 'object' ? voice : {}), enabled: speech.enabled };
      if (!rendered.owned_paths.includes('voice.enabled')) rendered.owned_paths.push('voice.enabled');
      rendered.sha256 = sha256Hex(JSON.stringify(rendered.partial, null, 2) + '\n');
    }
    return {
      status: 'updated',
      sha256: rendered.sha256,
      partial: rendered.partial,
      owned_paths: rendered.owned_paths,
    };
  }

  private resolveApiKey(host: Host): string | null {
    if (this.keyring) {
      const decrypted = decryptOrNull(host.apiKeyEnc, this.keyring);
      if (decrypted) return decrypted;
    }
    const legacy = host.apiKey ?? '';
    return legacy.length === 64 && legacy === host.apiKeyHash ? null : legacy || null;
  }

  /**
   * Resolve the capabilities that are actually usable by this engine/host.
   * The pure renderer below this seam only knows booleans and reasons; all DB,
   * config, host, and engine policy stays here.
   */
  private async resolveManagedFeatureContext(
    host: Host,
    engine: Engine,
  ): Promise<ManagedAgentFeatureContext> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const [
      configRows,
      skillCount,
      projectsEnabled,
      secretsEnabled,
      secretCount,
      apiKeysInChatEnabled,
      agentMessagingEnabled,
      gitDirectorEnabled,
      gitDirectorCloneCount,
      transfersEnabled,
      transferCount,
      gitCommitSettings,
      feedbackEnabled,
      feedbackMode,
      modelTierCheckEnabled,
      subagentModelSelectionEnabled,
      modelTierOverrides,
      fleetEngines,
      modelPolicies,
      slopJobsEnabled,
      projectChangelogEnabled,
      projectBoardEnabled,
      browserEnabled,
    ] = await Promise.all([
      owner.state.snapshot().table('clientConfigDocuments').by('engine', engine),
      this.skills.availableCount(engine).catch(() => null),
      this.projects.getEnabled().catch(() => null),
      // Both `.catch(() => null)` for the same reason as their neighbours: a
      // box mid-deploy whose `secrets` table does not exist yet would
      // otherwise 500 every host's bootstrap, not just its guidance block.
      this.secrets.getEnabled().catch(() => null),
      this.secrets.availableCount().catch(() => null),
      this.settings.getFlag(API_KEYS_IN_CHAT_ALLOWED_KEY, false).catch(() => null),
      this.settings.getFlag(AGENT_MESSAGING_ENABLED_KEY, false).catch(() => null),
      this.settings.getFlag(GIT_DIRECTOR_ENABLED_FLAG, false).catch(() => null),
      this.gitDirector.availableCount(host).catch(() => null),
      this.settings.getFlag(TRANSFERS_ENABLED_FLAG, false).catch(() => null),
      this.transfers.availableCount().catch(() => null),
      // Keep document sync available during a deployment with missing settings,
      // like the neighbouring policy readers; defaults never add attribution.
      readGitCommitSettings(this.settings).catch(() => ({ ...DEFAULT_GIT_COMMIT_SETTINGS })),
      this.settings.getFlag(FEEDBACK_ENABLED_KEY, false).catch(() => null),
      this.settings.getRaw(FEEDBACK_MODE_KEY).catch(() => null),
      this.settings.getFlag(MODEL_TIER_CHECK_ENABLED_KEY, true).catch(() => null),
      this.settings.getFlag(SUBAGENT_MODEL_SELECTION_ENABLED_KEY, false).catch(() => null),
      // Unreadable placements fall back to the registry tiers rather than hiding the check.
      this.settings.getRaw(MODEL_TIER_OVERRIDES_KEY).catch(() => null),
      readFleetEngineState(this.db),
      // A missing settings table must not hide the check: fall back to the
      // unfiltered catalog, which is what an unconfigured policy serves anyway.
      Promise.all(
        ENGINES.map((candidate) =>
          readModelPolicy(this.db, candidate).catch(() => buildModelPolicy(candidate)),
        ),
      ),
      this.settings.getFlag(SLOP_JOBS_ENABLED_FLAG, true).catch(() => null),
      this.settings.getFlag(PROJECT_CHANGELOG_ENABLED_FLAG, true).catch(() => null),
      this.settings.getFlag(PROJECT_BOARD_ENABLED_FLAG, false).catch(() => null),
      this.settings.getFlag(BROWSER_ENABLED_FLAG, false).catch(() => null),
    ]);
    // db-fake ignores WHERE, so do not borrow another engine's row in tests.
    const configRow = configRows.find((candidate) => candidate.engine === engine) ?? null;
    const rawSettings =
      configRow?.settings && typeof configRow.settings === 'object'
        ? configRow.settings
        : engine === ENGINE_CLAUDE
          ? {}
          : null;

    const mcp =
      rawSettings === null
        ? { enabled: false, reason: 'config_missing' as const }
        : managedMcpAvailability({
            settings: normalizeSettings(rawSettings, { applyCodexDefaults: engine === ENGINE_CODEX, engine }),
            host,
            baseUrl: this.publicBaseUrl,
            apiKey: this.resolveApiKey(host),
          });

    const state = (enabled: boolean, reason: string, count?: number): ManagedFeatureState => ({
      enabled,
      reason,
      ...(count === undefined ? {} : { count }),
    });

    const skills =
      skillCount === null
        ? state(false, 'service_unavailable')
        : skillCount === 0
          ? state(false, 'no_skills', 0)
          : // Claude falls back to native Skills without MCP; Grok stays native.
            engine === ENGINE_CODEX && !mcp.enabled
            ? state(false, mcp.reason, skillCount)
            : state(true, 'ok', skillCount);
    const memory = state(mcp.enabled, mcp.reason);
    const projects =
      projectsEnabled === null
        ? state(false, 'service_unavailable')
        : !mcp.enabled
          ? state(false, mcp.reason)
          : projectsEnabled
            ? state(true, 'ok')
            : state(false, 'projects_disabled');
    const browser =
      browserEnabled !== true
        ? state(false, 'browser_disabled')
        : !mcp.enabled
          ? state(false, mcp.reason)
          : host.browserAccess === 0
            ? state(false, 'host_disabled')
            : state(true, 'ok');

    const calls = !callsAvailable(owner.state.snapshot())
      ? state(false, 'no_phone')
      : mcp.enabled ? state(true, 'ok') : state(false, mcp.reason);

    // An empty enabled store still needs guidance: `secret_store` is how an
    // agent creates its first credential. Count is diagnostic metadata, not an
    // activation gate.
    const secrets =
      secretsEnabled === null || secretCount === null
        ? state(false, 'service_unavailable')
        : !mcp.enabled
          ? state(false, mcp.reason)
          : !secretsEnabled
            ? state(false, 'secrets_disabled')
            : state(true, 'ok', secretCount);

    // This is operator policy, not an MCP capability. It therefore applies to
    // both engines even when no managed MCP configuration exists for the host.
    const apiKeysInChat =
      apiKeysInChatEnabled === null
        ? state(false, 'service_unavailable')
        : apiKeysInChatEnabled
          ? state(true, 'ok')
          : state(false, 'disabled');

    // Mirrors the predicate that decides whether the `cxx-agent` MCP server is
    // injected into this host's config (see retrieveConfig / retrieveClaudeSettings
    // above) — not `messagingHostEligible`, and not the wrapper's `messagingBaked`.
    // The document describes what is *provisioned*, and provisioning is
    // deliberately not authorization: an insecure host outside its allowed window
    // still carries the server and the tools and is refused per operation.
    // Withholding the guidance from it would leave an agent holding ten tools that
    // nothing tells it about.
    //
    // It deliberately does NOT require `mcp.enabled`. That gate is about the
    // orchestrator's own `clx` MCP entry reaching the host's client config;
    // `cxx-agent` is a separate stdio server the wrapper starts itself, so
    // requiring it here would be a new restriction rather than an inherited one.
    //
    // Flag-off outranks host-inactive: the fleet switch is the actionable
    // explanation, and it is how the operator thinks about this feature.
    const agentMessaging =
      agentMessagingEnabled === null
        ? state(false, 'service_unavailable')
        : !agentMessagingEnabled
          ? state(false, 'master_disabled')
          : host.status !== 'active'
            ? state(false, 'host_inactive')
            : state(true, 'ok');

    // Unlike Agent Messaging, this one DOES require `mcp.enabled`: the `git_*`
    // tools are served by the orchestrator's own MCP entry, so a host whose
    // managed MCP configuration never reached it has no Director to call and
    // must not be told otherwise. An empty registry still needs the guidance —
    // being first into a clone is the normal case, and the count is diagnostic
    // metadata rather than an activation gate.
    const gitDirector =
      gitDirectorEnabled === null || gitDirectorCloneCount === null
        ? state(false, 'service_unavailable')
        : !mcp.enabled
          ? state(false, mcp.reason)
          : !gitDirectorEnabled
            ? state(false, 'git_director_disabled')
            : state(true, 'ok', gitDirectorCloneCount);

    // Gated on `mcp.enabled` for the same reason the Director is: the
    // `transfer_*` tools are served by the orchestrator's own MCP entry, so a
    // host whose managed MCP configuration never reached it has no pool to call
    // and must not be told it has one. An empty pool still needs the guidance --
    // being the first to upload is the normal case.
    const fileTransfer =
      transfersEnabled === null || transferCount === null
        ? state(false, 'service_unavailable')
        : !mcp.enabled
          ? state(false, mcp.reason)
          : !transfersEnabled
            ? state(false, 'transfers_disabled')
            : state(true, 'ok', transferCount);

    const tierEngines = activeHostEngines(host.engines, fleetEngines);
    const tiers = tierResolver(modelTierOverrides);
    const tierTable = buildModelTierTable(
      tierEngines,
      Object.fromEntries(
        modelPolicies.map((policy) => [
          policy.engine,
          policy.latest_models.filter((model) => !(policy.disabled_models ?? []).includes(model)),
        ]),
      ),
      tiers,
    );
    const configured = configuredModel(
      host,
      engine,
      rawSettings as Record<string, unknown> | null,
      modelPolicies.find((policy) => policy.engine === ENGINE_CLAUDE)?.entitlements,
    );
    const modelTiers = {
      ...(modelTierCheckEnabled === null
        ? state(false, 'service_unavailable')
        : !modelTierCheckEnabled
          ? state(false, 'disabled')
          : state(
              true,
              'ok',
              tierTable.reduce((total, row) => total + row.models.length, 0),
            )),
      table: tierTable,
      configured: { ...configured, tier: tiers.tier(configured.engine, configured.model) },
    };

    const workflowsEnabled = await this.settings.getFlag('workflows_enabled', false).catch(() => false);
    const workflowsDraining =
      !workflowsEnabled &&
      (owner.state
            .snapshot()
            .table('workflowRuns')
            .all()
            .some((row) => row.status !== 'completed'));
    // Plans (card #2): on, or draining while an agent of this host still holds
    // an open plan role (D13). Served with Agent Messaging and the fleet MCP.
    const plansSnapshot = owner.state.snapshot();
    const plansOn = plansEnabled(plansSnapshot);
    const plansDraining = !plansOn && hostHoldsPlanRole(plansSnapshot, host.id);
    return {
      engine,
      skills,
      skillsTransport:
        engine === ENGINE_CODEX || (engine === ENGINE_CLAUDE && mcp.enabled) ? 'mcp' : 'native',
      memory,
      projects,
      slopJobs: slopJobsEnabled === false ? state(false, 'slop_jobs_disabled') : state(true, 'ok'),
      projectChangelog:
        projectChangelogEnabled === false ? state(false, 'project_changelog_disabled') : state(true, 'ok'),
      projectBoard: projectBoardEnabled === true ? state(true, 'ok') : state(false, 'project_board_disabled'),
      browser,
      calls,
      secrets,
      apiKeysInChat,
      agentMessaging,
      hostSpawn: state(
        mcp.enabled &&
          host.vip === 1 &&
          host.status === 'active' &&
          (await this.settings.getFlag('host_spawn_enabled', false).catch(() => false)),
        'vip_and_fleet_switch',
      ),
      gitDirector,
      fileTransfer,
      // Guidance M3: a family's rare procedures move to its managed Skill while Skills are
      // served, unless the operator put them back inline with the family's fleet setting.
      messagingSkill: !skills.enabled
        ? state(false, skills.reason)
        : (await this.settings.getFlag(GUIDANCE_MESSAGING_INLINE_KEY, false).catch(() => true))
          ? state(false, 'guidance_messaging_inline')
          : state(true, 'ok'),
      claimsSkill: !skills.enabled
        ? state(false, skills.reason)
        : (await this.settings.getFlag(GUIDANCE_CLAIMS_INLINE_KEY, false).catch(() => true))
          ? state(false, 'guidance_claims_inline')
          : state(true, 'ok'),
      advisor: !agentMessaging.enabled
        ? state(false, agentMessaging.reason)
        : await this.advisorState(host).catch(() => state(false, 'service_unavailable')),
      workflows: !agentMessaging.enabled
        ? state(false, agentMessaging.reason)
        : !mcp.enabled
          ? state(false, mcp.reason)
          : !workflowCxxSupported(hostRunningWrapperVersion(host))
            ? state(false, 'workflows_wrapper_outdated')
            : state(
                workflowsEnabled || workflowsDraining,
                workflowsEnabled ? 'ok' : workflowsDraining ? 'workflows_draining' : 'workflows_disabled',
              ),
      plans: !agentMessaging.enabled
        ? state(false, agentMessaging.reason)
        : !mcp.enabled
          ? state(false, mcp.reason)
          : state(plansOn || plansDraining, plansOn ? 'ok' : plansDraining ? 'plans_draining' : 'plans_disabled'),
      feedback:
        feedbackEnabled === null
          ? state(false, 'service_unavailable')
          : !mcp.enabled
            ? state(false, mcp.reason)
            : !feedbackEnabled
              ? state(false, 'feedback_disabled')
              : state(true, 'ok'),
      feedbackMode: feedbackMode === 'user' ? 'user' : 'source_developer',
      gitCommitSettings,
      modelTiers,
      subagentModelSelection: {
        ...(subagentModelSelectionEnabled === null ? state(false, 'service_unavailable')
          : state(subagentModelSelectionEnabled, subagentModelSelectionEnabled ? 'ok' : 'disabled')),
        table: tierTable,
      },
    };
  }

  /**
   * The advisor tools live in `cxx-agent`, so the server-side advisor being ready is not
   * enough: the cxx that starts the session must serve them too. Checked before the
   * fleet-wide readiness so the host-specific reason wins.
   */
  private async advisorState(host: Host): Promise<ManagedFeatureState> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const daemon = owner.state.snapshot().table('hostDaemons').get(host.id);
    const daemonVersion =
      daemon && daemonExecutionEnabled(daemon.settings) ? reportedDaemonVersion(daemon.runtime) : null;
    const support = advisorCxxSupport(hostRunningWrapperVersion(host), daemonVersion);
    return support.enabled ? advisorConfigured(this.db) : support;
  }

  private async resolveServedDocument(
    host: Host,
    engine: Engine,
    recordMissingOverride: boolean,
  ): Promise<typeof agentsDocuments.$inferSelect | null> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const pin = host.agentsDocumentIdOverride;
    if (recordMissingOverride && pin && !owner.state.snapshot().table('agentsDocuments').get(pin))
      await mutateOwnerState(owner, {
        kind: 'agents.audit',
        payload: { hostId: host.id, action: 'agents.host_override_missing' },
        prepare: (ctx) => {
          ctx.write(async (tx) =>
            persistAuditLog(tx, {
              hostId: host.id,
              action: 'agents.host_override_missing',
              details: JSON.stringify({ status: 'fallback_latest', override_id: pin }),
              createdAt: nowIso(),
              engine: null,
            }),
          );
          return null;
        },
      });
    const metadata = servedAgentDocument(owner.state.snapshot(), engine, pin);
    if (!metadata) return null;
    const body = owner.state.snapshot().content('agentsDocuments', metadata.id, 'body');
    if (typeof body !== 'string') throw new Error('Current agent document missing from owner state');
    return { ...metadata, body };
  }
}

/**
 * The model this host launches by default: host override, then the fleet
 * config, then the engine default. Claude has no fleet default — Claude Code
 * picks its own — so an unpinned Claude host reports none rather than a guess.
 */
function configuredModel(
  host: Host,
  engine: Engine,
  settings: Record<string, unknown> | null,
  entitlements: readonly ModelEntitlement[] = [],
): ConfiguredModel {
  const fleet = settings?.['model'];
  if (engine === ENGINE_CLAUDE) {
    const model = normalizeClaudeModel(host.claudeModelOverride ?? null) ?? normalizeClaudeModel(fleet);
    // The launched model: a stored Mythos selection renders as its fallback while the gate is closed.
    return { engine, model: gatedModelFallback(engine, model, entitlements) ?? model };
  }
  if (engine === ENGINE_GROK) {
    const pick = [host.grokModelOverride, fleet].find(
      (value) => typeof value === 'string' && value.trim() !== '',
    );
    return { engine, model: typeof pick === 'string' ? pick.trim() : GROK_DEFAULT_MODEL };
  }
if (engine === ENGINE_KIMI) {
    const pick = [host.kimiModelOverride, fleet].find(
      (value) => typeof value === 'string' && value.trim() !== '',
    );
    // A retired id reports the successor the rendered config launches.
    return { engine, model: typeof pick === 'string' ? upgradeKimiModelId(pick.trim()) : KIMI_DEFAULT_MODEL };
  }
  // Same per-host heal as the rendered config.toml, so the reported model is the launched one.
  const upgrades = codexModelUpgradesForHost(host);
  return {
    engine,
    model:
      normalizeStoredModel(host.modelOverride ?? null, upgrades) ?? normalizeStoredModel(fleet, upgrades) ?? DEFAULT_CODEX_MODEL,
  };
}

function workflowCxxSupported(version: string | null | undefined): boolean {
  const known = highestVersion([version]);
  return known !== null && compareWrapperVersions(known, WORKFLOWS_MIN_CXX_VERSION) >= 0;
}
