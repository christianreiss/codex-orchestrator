import { mutateOwnerState, ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { persistAuditLog } from './audit-log.js';
import type { logs } from '../db/schema.js';
import type { Json } from '../control-plane/commands.js';
import type { Database } from '../db/client.js';
import { clientConfigDocuments } from '../db/schema.js';
import { ConflictError, ValidationError } from '../http/errors.js';
import { nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import { assertCodexSettingsModelSupport, codexModelUpgradesForHost } from './codex-model-support.js';
import { assertClaudeSettingsModelSupport } from './claude-model-support.js';
import { settingsHash, type NormalizedSettings } from './config-normalizer.js';
import { assertNativeConfigSupport } from './native-config-support.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_COMMANDS, type Engine } from '../util/engine.js';
import { sha256Hex } from '../security/hash.js';
import { applyGatedModelFallback, applyHostModelOverrides } from './client-config/host-overrides.js';
import { injectManagedMcp } from './client-config/managed-mcp.js';
import { applyPostureToSettings } from './client-config/posture.js';
import { asRecord, normalizeName, sortEntriesByName } from './client-config/records.js';
import { rendererFor } from './client-config/renderers.js';
import {
  PROFILE_FILE_NAME,
  codexUsesProfileFiles,
  finishCodexHostContent,
  injectManagedCodexNativeSkillPolicy,
  omitCodexRemovedPaths,
  renderCodexProfileFiles,
  renderProfileToml,
} from './client-config/codex.js';
import type {
  AdminFetchResult,
  HostRenderOptions,
  RenderResult,
  RenderedProfile,
  StoreResult,
} from './client-config/types.js';

// Facade: every export other modules use stays here. Per-engine rendering sits
// in ./client-config/{codex,claude,grok,kimi}.ts behind `EngineRenderer`.
export {
  CODEX_PROFILE_FILES_MIN_VERSION,
  CODEX_REMOVED_PATH_VERSIONS,
  codexUsesProfileFiles,
  injectManagedCodexSkillPolicyToml,
  injectTrustedProjectToml,
  normalizeHomePath,
  omitCodexRemovedPaths,
  renderProfileToml,
  renderToml,
} from './client-config/codex.js';
export {
  CURATION_TOOLS,
  renderClaudeSettingsPartial,
  renderClaudeSettingsPartialForHost,
} from './client-config/claude.js';
export { GROK_PERMISSION_MODES, normalizeGrokSettings, renderGrokSettings } from './client-config/grok.js';
export { kimiSettingsDocument, normalizeKimiSettings, renderKimiSettings } from './client-config/kimi.js';
export { managedMcpAvailability, type ManagedMcpAvailability } from './client-config/managed-mcp.js';
export {
  ROOT_CLAMPED_CLAUDE_PERMISSION_MODE,
  applyPostureToSettings,
  clampClaudePermissionModeForUser,
  type ClaudePermissionClamp,
} from './client-config/posture.js';
export type {
  AdminFetchResult,
  HostRenderOptions,
  RenderResult,
  RenderedProfile,
  StoreResult,
} from './client-config/types.js';

export function renderTomlForHost(opts: HostRenderOptions): RenderResult {
  const engine = opts.engine ?? ENGINE_CODEX;
  // Host-blind saves heal every retired id; a host whose Codex is below the
  // successor's floor keeps the stored id (codexModelUpgradesForHost).
  const codexUpgrades = engine === ENGINE_CODEX ? codexModelUpgradesForHost(opts.host) : undefined;
  // Root, native and profile layers at once, so sidecars inherit the omission.
  const settings = engine === ENGINE_CODEX ? omitCodexRemovedPaths(opts.settings, opts.host?.clientVersion) : opts.settings;
  assertNativeConfigSupport(settings, opts.host, engine);
  const settingsWithOverrides = applyPostureToSettings(
    applyGatedModelFallback(applyHostModelOverrides(asRecord(settings), opts.host, engine), engine, opts.modelPolicy),
    opts.securityLevels,
    engine,
  );
  if (engine === ENGINE_CODEX) assertCodexSettingsModelSupport(settingsWithOverrides, opts.host, opts.modelPolicy);
  if (engine === ENGINE_CLAUDE) assertClaudeSettingsModelSupport(settingsWithOverrides, opts.host, opts.modelPolicy);
  const renderer = rendererFor(engine);
  const normalized = renderer.normalize(settingsWithOverrides, { stored: true, codexUpgrades });
  let withManaged = injectManagedMcp(renderer.prepareManaged ? renderer.prepareManaged(normalized) : normalized, {
    host: opts.host,
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    engine,
    managedMcpToken: opts.managedMcpToken,
    agentMessagingEnabled: opts.agentMessagingEnabled,
  });
  const managedServerName = ENGINE_COMMANDS[engine];
  const managedMcpInjected = withManaged.mcp_servers.some(
    (server) => normalizeName(server['name'])?.toLowerCase() === managedServerName,
  );
  if (engine === ENGINE_CODEX && managedMcpInjected)
    withManaged = injectManagedCodexNativeSkillPolicy(withManaged);
  const profileFiles = engine === ENGINE_CODEX && codexUsesProfileFiles(opts.host?.clientVersion);
  const ctx = { forHost: true, host: opts.host, profileTables: !profileFiles };
  let content = renderer.render(withManaged, ctx);
  const profiles: RenderedProfile[] | undefined = profileFiles
    ? renderCodexProfileFiles(withManaged, normalized, opts, { codexUpgrades, managedMcpInjected })
    : undefined;
  if (engine === ENGINE_CODEX) content = finishCodexHostContent(content, withManaged, opts, managedMcpInjected);
  const ownedPaths = renderer.ownedPaths?.(withManaged, ctx);
  return {
    content,
    sha256: sha256Hex(content),
    size_bytes: Buffer.byteLength(content, 'utf8'),
    settings: renderer.echoesManagedSettings ? withManaged : normalized,
    ...(profiles !== undefined && { profiles }),
    ...(ownedPaths !== undefined && { owned_paths: ownedPaths }),
  };
}

export class ClientConfigService {
  constructor(private readonly db: Database) {}

  async adminFetch(engine: Engine = ENGINE_CODEX): Promise<AdminFetchResult> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const row = [...owner.state.snapshot().table('clientConfigDocuments').by('engine', engine)].sort(
      (a, b) => b.id - a.id,
    )[0];
    if (!row) return { status: 'missing', revision: null };
    const inspected = this.inspectAdminSettings(row.settings, engine);
    const rendered = inspected.rendered;
    // Legacy authored bodies may differ from today's renderer; load only the
    // exact immutable revision requested, never discover its head through SQL.
    let body = rendered?.content ?? '';
    if (!rendered || rendered.sha256 !== row.sha256) {
      const content = owner.state.snapshot().content('clientConfigDocuments', row.id, 'body');
      if (typeof content !== 'string') throw new Error('Owned configuration revision is missing content');
      body = content;
    }
    return {
      status: 'ok',
      revision: String(row.id),
      sha256: row.sha256,
      updated_at: row.updatedAt,
      size_bytes: Buffer.byteLength(body, 'utf8'),
      content: body,
      settings: inspected.settings,
      ...(inspected.validation_error && { validation_error: inspected.validation_error }),
    };
  }

  private inspectAdminSettings(settings: unknown, engine: Engine): {
    settings: NormalizedSettings | null;
    rendered?: RenderResult;
    validation_error?: AdminFetchResult['validation_error'];
  } {
    try {
      // Preserve supported historical read migrations before applying current
      // rendering checks; authoring-only coercion rules still govern new writes.
      const normalized = rendererFor(engine).normalize(settings, { stored: true });
      const rendered = this.render(normalized, engine);
      return { settings: rendered.settings, rendered };
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      // A successful read is not proof the saved values remain valid. Keep the
      // authored JSON available for correction without normalizing away evidence.
      return {
        settings: settings && typeof settings === 'object' && !Array.isArray(settings)
          ? structuredClone(settings) as NormalizedSettings : null,
        validation_error: { code: 'validation_failed', message: error.message, ...(error.param && { param: error.param }) },
      };
    }
  }

  render(settingsInput: unknown, engine: Engine = ENGINE_CODEX): RenderResult {
    const renderer = rendererFor(engine);
    renderer.validateAuthoring?.(settingsInput);
    const normalized = renderer.normalize(settingsInput);
    const ctx = { forHost: false, host: null };
    const content = renderer.render(normalized, ctx);
    const ownedPaths = renderer.ownedPaths?.(normalized, ctx);
    return {
      content,
      sha256: sha256Hex(content),
      size_bytes: Buffer.byteLength(content, 'utf8'),
      settings: normalized,
      ...(ownedPaths !== undefined && { owned_paths: ownedPaths }),
      ...(engine === ENGINE_CODEX && {
        profiles: sortEntriesByName(normalized.profiles).flatMap((profile) => {
          const name = normalizeName(profile.name);
          if (!name || !PROFILE_FILE_NAME.test(name)) return [];
          const body = renderProfileToml(profile);
          return [{ name, content: body, sha256: sha256Hex(body) }];
        }),
      }),
    };
  }

  async store(
    payload: { settings?: unknown; sha256?: unknown; expected_revision?: unknown },
    sourceHostId: number | null = null,
    engine: Engine = ENGINE_CODEX,
    audit?: typeof logs.$inferInsert,
  ): Promise<StoreResult> {
    const owner = ownerRuntimeFor(this.db);
    const rendered = this.render(payload.settings, engine);
    if (!rendered.content) throw new ValidationError('config cannot be empty', { param: 'settings' });
    let result!: StoreResult;
    await mutateOwnerState(owner, {
      kind: 'config.store',
      payload: {
        engine,
        sourceHostId,
        audit: (audit as unknown as Json) ?? null,
        settings: rendered.settings as unknown as Json,
        expectedRevision: (payload.expected_revision as Json) ?? null,
        sha256: typeof payload.sha256 === 'string' ? payload.sha256 : null,
      },
      prepare(ctx) {
        const existing = [...ctx.draft.table('clientConfigDocuments').by('engine', engine)].sort(
          (a, b) => b.id - a.id,
        )[0];
        if (payload.expected_revision !== undefined) {
          const expected = payload.expected_revision;
          if (expected !== null && (typeof expected !== 'string' || !/^[1-9]\d*$/.test(expected)))
            throw new ValidationError(
              'expected_revision must be a saved revision string or null for a missing config',
              { param: 'expected_revision' },
            );
          const current = existing ? String(existing.id) : null;
          if (expected !== current)
            throw new ConflictError(
              'Configuration changed since it was loaded; reload and review your changes before saving',
              'config_revision_conflict',
              { expected_revision: expected, current_revision: current },
            );
        }
        if (payload.sha256 !== undefined && payload.sha256 !== null && payload.sha256 !== '') {
          if (
            typeof payload.sha256 !== 'string' ||
            !/^[a-f0-9]{64}$/.test(payload.sha256.trim().toLowerCase())
          )
            throw new ValidationError('sha256 must be 64 hex characters when provided', {
              param: 'sha256',
            });
          if (existing && existing.sha256.toLowerCase() !== payload.sha256.trim().toLowerCase())
            throw new ValidationError(
              'sha256 does not match current saved config.toml (reload before saving)',
              { param: 'sha256' },
            );
        }
        const unchanged =
          existing &&
          existing.sha256 === rendered.sha256 &&
          settingsHash(existing.settings ?? {}) === settingsHash(rendered.settings);
        const change = unchanged ? 'unchanged' : existing ? 'updated' : 'created';
        const at = unchanged ? existing.updatedAt : nowIso();
        result = {
          status: 'ok',
          revision: unchanged ? String(existing.id) : '',
          sha256: rendered.sha256,
          updated_at: at,
          size_bytes: rendered.size_bytes,
          content: rendered.content,
          settings: rendered.settings,
          change,
        };
        if (!unchanged) {
          const values = {
            sha256: rendered.sha256,
            body: rendered.content,
            settings: rendered.settings as unknown as Record<string, unknown>,
            sourceHostId,
            engine,
            createdAt: at,
            updatedAt: at,
          };
          ctx.write(async (tx) => {
            const [inserted] = await tx.insert(clientConfigDocuments).values(values);
            const id = Number(inserted.insertId);
            for (const prior of ctx.draft.table('clientConfigDocuments').by('engine', engine))
              ctx.draft.removeRow('clientConfigDocuments', prior);
            ctx.draft.upsert('clientConfigDocuments', { ...values, id });
            result.revision = String(id);
          });
        }
        if (audit) ctx.write(tx => persistAuditLog(tx, audit).then(() => undefined));
        return () => result as unknown as Json;
      },
    });
    if (result.change !== 'unchanged')
      wsPublisher.publish('settings.changed', { kind: 'client_config', change: result.change, engine });
    return result;
  }
}
