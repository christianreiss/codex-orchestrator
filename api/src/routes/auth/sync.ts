/** `POST /sync/status` and `POST /sync/bootstrap`: the periodic check-in and the full first-run sync. */
import { hostWithCallerWrapper } from '../../services/host-wrapper-capabilities.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI } from '../../util/engine.js';
import { createHostSyncService } from '../../services/host-sync.js';
import { HostAgentsService } from '../../services/host-agents.js';
import { HostClaudeArtifactsService, type ArtifactDigestMap } from '../../services/host-claude-artifacts.js';
import { HostSkillsService } from '../../services/host-skills.js';
import { normalizeKind } from '../../services/claude-frontmatter.js';
import { HostSessionsService } from '../../services/host-sessions.js';
import { assertHostEngineEnabled } from '../../services/host-engine-policy.js';
import { readFleetEngineState } from '../../services/engine-switch.js';
import { resolveAuthRequestEngine } from './engine-resolution.js';
import { readPayload, extractHostUserInput, normalizeBoolean, uniqueNonEmpty, assertApiNotDisabled, maybeEnforceInsecure, unattendedRequest, enforceAccountSession } from './shared.js';
import { handleRetrieve } from './retrieve.js';
import { handleBootstrapAuth } from './bootstrap-auth.js';
import { type AuthRoutesCore } from './core.js';

export function registerSyncRoutes(core: AuthRoutesCore): void {
  const { app, ctx, insecure, hostAuth, versions, requestVersions, runnerValidation, authStore, accounts, withPoolExtras } = core;
  const syncService = createHostSyncService({ db: ctx.db, versions });
  const agentsService = new HostAgentsService(ctx.db, {
    publicBaseUrl: ctx.env.PUBLIC_BASE_URL ?? null,
    keyring: ctx.keyring,
  });
  const sessionsService = new HostSessionsService(ctx.db);
  const claudeArtifactsService = new HostClaudeArtifactsService(ctx.db);
  const skillsService = new HostSkillsService(ctx.db);
  // POST /sync/status — periodic check-in.
  app.post('/sync/status', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const payload = readPayload(req.body);
    const engine = resolveAuthRequestEngine(req, payload);
    assertHostEngineEnabled(host, engine, await readFleetEngineState(ctx.db));
    const includeAuth = normalizeBoolean(payload.include_auth) !== false;
    const enforced = await maybeEnforceInsecure(
      insecure,
      host,
      includeAuth ? 'retrieve' : null,
      req.clientIp,
      unattendedRequest(req),
    );
    const projectedVersions = requestVersions(req, enforced);

    const userInput = extractHostUserInput(payload);
    const users = await syncService.recordHostUser(enforced.id, userInput.username, userInput.hostname);
    const out = await syncService.collect({ host: enforced, engine, bootstrap: false, users });
    out.versions = await projectedVersions(engine);

    if (includeAuth) {
      const authResult = await handleRetrieve(
        app,
        ctx,
        enforced,
        payload,
        engine,
        runnerValidation,
        projectedVersions,
        authStore,
      );
      out.auth = authResult;
      const authStatus = ((authResult as { status?: string }).status ?? '').toLowerCase();
      if (authStatus !== 'valid') {
        out.reasons.push(`auth_${authStatus !== '' ? authStatus : 'unknown'}`);
      }
    }
    out.reasons = uniqueNonEmpty(out.reasons);
    out.status = out.reasons.length === 0 ? 'ok' : 'update';
    return out;
  });

  // POST /sync/bootstrap — full first-run sync.
  app.post('/sync/bootstrap', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const payload = readPayload(req.body);
    const engine = resolveAuthRequestEngine(req, payload);
    assertHostEngineEnabled(host, engine, await readFleetEngineState(ctx.db));
    await enforceAccountSession(accounts, host.id, engine, payload);
    const includeAuth = normalizeBoolean(payload.include_auth) !== false;
    // `include_content:false` is the communicator warm-cache launch: the local
    // owner already holds current content (kept fresh by pushed invalidations),
    // so the launch asks only for the auth/host/version blocks it needs before
    // exec. No content renderer runs, so no MCP token is minted and no content
    // log is written; the response omits every content key rather than sending
    // empty ones, which a wrapper could otherwise mistake for a deletion.
    const includeContent = normalizeBoolean(payload.include_content) !== false;
    const enforced = await maybeEnforceInsecure(
      insecure,
      host,
      includeAuth ? 'retrieve' : null,
      req.clientIp,
      unattendedRequest(req),
    );
    // This request's collect/envelope/auth reads share one refresh and artifact
    // projection. Auth mutations below invalidate it before reading again.
    const projectedVersions = requestVersions(req, enforced, true);

    const userInput = extractHostUserInput(payload);
    const users = await syncService.recordHostUser(enforced.id, userInput.username, userInput.hostname);
    const out = await syncService.collect({
      host: enforced,
      engine,
      bootstrap: true,
      users,
      versionSnapshot: await projectedVersions.summary(engine),
    });
    out.versions = await projectedVersions(engine);

    if (includeAuth) {
      const authResult = await handleBootstrapAuth(
        app,
        ctx,
        enforced,
        payload,
        engine,
        runnerValidation,
        authStore,
        projectedVersions,
      );
      // Same pool extras as POST /auth: a launch usually reuses this answer
      // after its account lease, so the card and picker read the pool here.
      out.auth = await withPoolExtras(authResult, enforced.id, engine, payload.session_id);
      const status = ((authResult as { status?: string }).status ?? '').toLowerCase();
      if (status !== 'valid') {
        out.reasons.push(`auth_${status !== '' ? status : 'unknown'}`);
      }
      if (status === 'updated') out.reasons.push('auth_stored');
    }

    if (!includeContent) {
      out.content = 'omitted';
      out.reasons = uniqueNonEmpty(out.reasons);
      out.status = out.reasons.length === 0 ? 'ok' : 'update';
      return out;
    }

    // Inline the agents + client-config bodies so the wrapper's bundle path can
    // refresh them in the same round-trip. The wrapper sends the local file
    // digests as `agents`/`config`; the services return `status: 'unchanged'`
    // when they match (no `content` field), and `status: 'updated'` with the
    // full body otherwise — `resourceContent()` on the wrapper unwraps either.
    const agentsDigest = typeof payload.agents === 'string' ? (payload.agents as string) : null;
    const configDigest = typeof payload.config === 'string' ? (payload.config as string) : null;
    out.agents = await agentsService.retrieve(agentsDigest, enforced, engine);
    out.memory_routing = (out.agents as Record<string, unknown>).memory_routing;
    // The native-child document (card #8) only for a wrapper that asks for it: it sends its
    // local digest, or an empty string, as `agents_child`. Older wrappers never see the field.
    if (typeof payload.agents_child === 'string') {
      out.agents_child = await agentsService.retrieveChild(payload.agents_child || null, enforced, engine);
    }
    const configHost = hostWithCallerWrapper(enforced, engine, req.headers['x-wrapper-version']);
    out.config = await agentsService.retrieveConfig(configDigest, configHost, engine, {
      home: typeof payload.home === 'string' ? payload.home : null,
      username: typeof payload.username === 'string' ? payload.username : null,
    });
    const managedMcpEnabled = (out.memory_routing as { enabled?: boolean } | undefined)?.enabled === true;
    if (engine === ENGINE_CODEX && payload.codex_skill_entries === true) {
      out.codex_skills = managedMcpEnabled
        ? await skillsService.codexEntries(enforced, readSkillDigests(payload))
        : [];
    }

    // Claude-native collections (subagents / commands / output-styles). Only
    // ever bundled for Claude hosts; the wrapper sends per-item digests under
    // `artifacts` so unchanged items come back without content. Returns the
    // COMPLETE live set so the wrapper can reconcile deletions against its
    // on-disk manifest. Older/codex hosts simply never see this block.
    if (engine === ENGINE_CLAUDE) {
      out.claude_artifacts = await claudeArtifactsService.bundle(
        engine,
        readArtifactDigests(payload),
      );
      out.claude_settings = await agentsService.retrieveClaudeSettings(configHost, {
        home: typeof payload.home === 'string' ? payload.home : null,
        username: typeof payload.username === 'string' ? payload.username : null,
      });
      // The memory-routing flag is the resolved managed-MCP availability gate,
      // returned even without an agents document. Reuse it so Skill guidance and
      // delivery cannot disagree. An explicit empty set retires only previously
      // fleet-owned native copies; omitted/disabled MCP keeps the native fallback.
      out.claude_skills = managedMcpEnabled
        ? []
        : await skillsService.bundle(engine, readSkillDigests(payload));
    }
    // Grok Build loads the same SKILL.md layout natively from ~/.grok/skills, so
    // it receives the identical complete live set instead of relying on MCP alone.
    if (engine === ENGINE_GROK) {
      out.grok_skills = await skillsService.bundle(engine, readSkillDigests(payload));
    }
if (engine === ENGINE_KIMI) {
      out.kimi_skills = await skillsService.bundle(engine, readSkillDigests(payload));
    }

    // The `sessions` compatibility counters for the wrappers' boot-screen
    // activity block. They are always zero (see `HostSessionsService.fleetCounts`).
    out.sessions = await sessionsService.fleetCounts();

    out.reasons = uniqueNonEmpty(out.reasons);
    out.status = out.reasons.length === 0 ? 'ok' : 'update';
    return out;
  });
}

/**
 * Reads the wrapper's on-disk artifact digest map from a bootstrap payload.
 * Tolerant of kind-key spelling (`agents`/`subagent`/…) via normalizeKind; any
 * unrecognized key is skipped. Shape: `{ <kind>: { <slug>: <sha256> } }`.
 */
/**
 * Per-slug skill digests the wrapper sends so the server can omit `content` for
 * unchanged skills. Deliberately separate from readArtifactDigests: skills are
 * NOT an artifact kind (normalizeKind('skill') throws), so routing them through
 * that path would silently drop them and break If-None-Match. Accepts either a
 * top-level `skills` map or `artifacts.skill`.
 */
function readSkillDigests(payload: Record<string, unknown>): Record<string, string> {
  const artifacts = payload['artifacts'];
  const fromArtifacts =
    artifacts && typeof artifacts === 'object' && !Array.isArray(artifacts)
      ? (artifacts as Record<string, unknown>)['skill']
      : undefined;
  const raw = payload['skills'] ?? fromArtifacts;
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [slug, sha] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof sha === 'string') out[slug] = sha;
  }
  return out;
}

function readArtifactDigests(payload: Record<string, unknown>): ArtifactDigestMap {
  const raw = payload['artifacts'];
  const out: ArtifactDigestMap = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [rawKind, value] of Object.entries(raw as Record<string, unknown>)) {
    let kind;
    try {
      kind = normalizeKind(rawKind);
    } catch {
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const map: Record<string, string> = {};
    for (const [slug, sha] of Object.entries(value as Record<string, unknown>)) {
      if (typeof sha === 'string') map[slug] = sha;
    }
    out[kind] = map;
  }
  return out;
}
