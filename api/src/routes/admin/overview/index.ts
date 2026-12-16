import { canonicalConnectorOrigin } from '../../../util/connector-origin.js';
import {currentCanonicalMetadata} from '../../../control-plane/state/canonical-metadata.js';
import {persistAuditLog} from '../../../services/audit-log.js';
import { ownerRuntimeFor, mutateOwnerState } from '../../../control-plane/state/runtime.js';
import { stageUpdate } from '../../../control-plane/state/rows.js';
import { supersedeAgentGrants } from '../../../services/insecure-agent-grants.js';
import { adminAudit } from '../../../control-plane/state/admin.js';
import { hostPresenceViews } from '../../../services/host-presence.js';
import { pruneHosts } from '../../../services/host-lifecycle.js';
import { HOST_CHECKPOINTS_SINCE, HOST_REMOVAL_REASON, hostPruneGrace, hostRemovalForecast, pruneWindowDays } from '../../../services/host-pruning.js';
import { hostActivity } from '../../../control-plane/state/host-activity.js';
import { hostUsageSilence } from '../../../services/claude-usage-silence.js';
import { ProviderAccountsService } from '../../../services/provider-accounts.js';
import { createPooledAuthStoreService as createCanonicalAuthStoreService } from '../../../services/pooled-auth-store.js';
/**
 * /admin/overview, /admin/hosts (JSON listing), /admin/logs,
 * /admin/runner/*, /admin/auth/{seed-command,upload},
 * /admin/ws/info, /admin/toasts.
 *
 * All endpoints require an admin session (app.requireAdmin). The kill-switch
 * GET /admin/api/state is intentionally NOT gated by the kill-switch in
 * settings — that route lives in ./settings/index.ts.
 */

import type { FastifyInstance } from 'fastify';
import type { RouteContext } from '../../index.js';
import { ok } from '../../../http/reply.js';
import { ValidationError, NotFoundError } from '../../../http/errors.js';
import { hosts } from '../../../db/schema.js';
import { LAUNCH_PICKER_ENABLED_KEY, SettingsService } from '../../../services/settings.js';
import { makeAdminEventsWriter } from '../../../services/admin-events-writer.js';
import { InsecureWindowAdminService } from '../../../services/insecure-window-admin.js';
import { createVersionSnapshotService } from '../../../services/version-snapshot.js';
import { hostEngineReadiness } from '../../../services/host-engine-readiness.js';
import { hostCxxUpdateView } from '../../../services/cxx-update.js';
import { ClientVersionsService, isClientVersionStale } from '../../../services/client-versions.js';
import { ChatGptUsageService, chatGptWindowSummary, normalizeChatGptUsageSnapshot } from '../../../services/chatgpt-usage.js';
import { DashboardStatsService } from '../../../services/dashboard-stats.js';
import {
  RunnerProxyService,
  assertNoRunRequestFields,
  createAccountLabelReader,
  createRunnerTelemetryReader,
  createSeedTokenStore,
  type RunnerRunRequest,
} from '../../../services/runner-proxy.js';
import { createRunnerClient } from '../../../services/runner-client.js';
import { createRunnerValidationService, enabledProviderAccountIds } from '../../../services/runner-validation.js';
import { createAdminEventsService } from '../../../services/admin-events.js';
import { ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI, ENGINE_HOST_FIELDS, isEngine, parseEngine, type Engine } from '../../../util/engine.js';
import { nowIso, parseIso } from '../../../util/timestamp.js';
import { wsPublisher } from '../../../ws/publisher.js';
import { adminSpaHtmlPreHandler } from '../pages/static.js';
import { engineMessage } from '../parse.js';
import { CLAUDE_DEFAULT_MODEL } from '../../../services/claude-models.js';
import { assertFleetEngineEnabledForAdmin, disabledEngines, readFleetEngineState } from '../../../services/engine-switch.js';
import type { HostDetailOverview, HostDetailRow, HostListRow } from '../../../contracts/hosts.js';

function intQuery(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

/**
 * The manual runner trigger takes no parameters. A body that still carries the
 * retired `prompt`/`model`/`reasoning_effort`/`preview`/`timeout_seconds` fields
 * is rejected rather than accepted and dropped.
 */
function runRequest(body: unknown): RunnerRunRequest {
  assertNoRunRequestFields(body);
  return {};
}

interface WsInfoEnv {
  ADMIN_WS_ENABLED: boolean;
  ADMIN_WS_PUBLIC_URL?: string;
  CONNECTOR_PUBLIC_BASE_URL?: string;
  ADMIN_WS_HEARTBEAT_SECONDS?: number;
  ADMIN_WS_BACKLOG_LIMIT?: number;
  PUBLIC_BASE_URL?: string;
}

interface InstallerTokenRow {
  id: number;
  hostId: number;
  usedAt: string | null;
  expiresAt: string;
}

/** The host's latest installer token: when it ran, and when it lapses. */
function installerState(token: InstallerTokenRow | undefined): {
  installer_used_at: string | null;
  installer_expires_at: string | null;
} {
  return {
    installer_used_at: token?.usedAt ?? null,
    installer_expires_at: token?.expiresAt ?? null,
  };
}

function hostEngines(raw: string | null | undefined): Engine[] {
  const engines = String(raw ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(isEngine);
  return engines.length ? engines : [ENGINE_CODEX];
}

function hostDigestForEngine(h: Omit<typeof hosts.$inferSelect,'apiKey'|'apiKeyEnc'>, engine: Engine): string | null {
  return h[ENGINE_HOST_FIELDS[engine].authDigest] ?? null;
}

// Resolves the "latest"/"auto" policy alias to the concrete cached upstream
// version so callers never compare a literal alias string against a host's
// real semver (which would always mismatch and read as false version drift).
export function resolveAliasedVersion(raw: string | null, available: { version: string } | null): string | null {
  const alias = raw?.trim().toLowerCase();
  if (alias === 'latest' || alias === 'auto') return available?.version ?? raw;
  return raw;
}

function hostAuthSummary(
  h: Omit<typeof hosts.$inferSelect,'apiKey'|'apiKeyEnc'>,
  canonicalDigests: Record<Engine, string | null>,
): { authed: boolean; auth_outdated: boolean } {
  const engines = hostEngines(h.engines);
  let authed = true;
  let outdated = false;
  for (const engine of engines) {
    const digest = hostDigestForEngine(h, engine);
    if (!digest) {
      authed = false;
      continue;
    }
    const canonical = canonicalDigests[engine];
    if (canonical && digest !== canonical) {
      outdated = true;
    }
  }
  return { authed, auth_outdated: authed && outdated };
}

export function buildWsInfo(env: WsInfoEnv, requestHostname?: string): {
  enabled: boolean;
  url: string | null;
  heartbeat_seconds: number;
  backlog_limit: number;
} {
  const enabled = Boolean(env.ADMIN_WS_ENABLED);
  let url: string | null = null;
  if (enabled) {
    const publicUrl = (env.ADMIN_WS_PUBLIC_URL ?? '').trim();
    if (publicUrl && /^wss?:\/\//.test(publicUrl)) {
      url = publicUrl;
    } else if (env.PUBLIC_BASE_URL) {
      const connector = canonicalConnectorOrigin(env.CONNECTOR_PUBLIC_BASE_URL);
      const base = connector && requestHostname === new URL(connector).hostname
        ? connector : env.PUBLIC_BASE_URL.replace(/\/$/, '');
      let wsUrl = `${base}/admin/ws`;
      if (wsUrl.startsWith('https://')) wsUrl = 'wss://' + wsUrl.slice('https://'.length);
      else if (wsUrl.startsWith('http://')) wsUrl = 'ws://' + wsUrl.slice('http://'.length);
      url = wsUrl;
    } else {
      url = '/admin/ws';
    }
  }
  const heartbeatRaw = env.ADMIN_WS_HEARTBEAT_SECONDS ?? 25;
  const heartbeat = Math.max(5, Math.trunc(heartbeatRaw));
  const backlogRaw = env.ADMIN_WS_BACKLOG_LIMIT ?? 200;
  const backlog = Math.max(1, Math.min(500, Math.trunc(backlogRaw)));
  return { enabled, url, heartbeat_seconds: heartbeat, backlog_limit: backlog };
}

export async function registerAdminOverviewRoutes(
  app: FastifyInstance,
  ctx: RouteContext,
): Promise<void> {
  const ownedSnapshot = () => { const owner=ownerRuntimeFor(ctx.db); owner.assertOwner(); return owner.state.snapshot(); };
  const visibleHosts = async () => { const snapshot=ownedSnapshot(); return snapshot.hosts.all().filter(row=>row.internalRole===null); };
  const adminSpa = adminSpaHtmlPreHandler(ctx);
  const settings = new SettingsService(ctx.db);
  const insecureAdmin = new InsecureWindowAdminService({
    db: ctx.db,
    env: ctx.env,
    events: makeAdminEventsWriter(ctx.db),
  });
  const clientVersions = new ClientVersionsService(settings, app.log);
  const runnerValidation = createRunnerValidationService({ db: ctx.db, keyring: ctx.keyring });
  const canonicalMetadata = async (engine:Engine) => {
    const snapshot=ownedSnapshot();
    return currentCanonicalMetadata(snapshot,engine);
  };
  const runnerClient = createRunnerClient({ env: ctx.env });
  const chatgpt = new ChatGptUsageService(ctx.db, app.log, {
    env: ctx.env,
    keyring: ctx.keyring,
    runnerValidation,
  });
  const dashboard = new DashboardStatsService(ctx.db);
  const authStore = createCanonicalAuthStoreService({
    db: ctx.db,
    keyring: ctx.keyring,
    runnerValidation,
    runner: runnerClient,
  });
  // The manual trigger verifies through the same canonical store the worker and
  // the `/auth` store path use, so a refresh performed on an operator's click is
  // promoted (or quarantined) exactly like any other.
  const runnerProxy = new RunnerProxyService(ctx.env, app.log, {
    runnerValidation,
    authStore,
    seedTokens: createSeedTokenStore(ctx.db),
    readTelemetry: createRunnerTelemetryReader(ctx.db),
    poolAccountIds: (engine) => enabledProviderAccountIds(ctx.db, engine),
    accountLabel: createAccountLabelReader(ctx.db),
  });
  const adminEventsService = createAdminEventsService(ctx.db);

  // ── /admin/overview ───────────────────────────────────────────────────────
  app.get('/admin/overview', { preHandler: app.requireAdmin }, async () => {
    const hostRows = await visibleHosts();
    const latestLogAt = await dashboard.latestLogAt();

    const [versionSummary, claudeVersionSummary, codexAvailable, claudeAvailable, grokVersionSummary, grokAvailable, kimiVersionSummary, kimiAvailable] = await Promise.all([
      clientVersions.versionSummary('codex'),
      clientVersions.versionSummary('claude'),
      // Live upstream latest (GitHub for Codex, npm for Claude); cached 1h so
      // the dashboard poll only hits upstream once the cache goes stale.
      clientVersions.availableClientVersion(false, 'codex'),
      clientVersions.availableClientVersion(false, 'claude'),
      clientVersions.versionSummary('grok'),
      clientVersions.availableClientVersion(false, 'grok'),
      clientVersions.versionSummary('kimi'),
      clientVersions.availableClientVersion(false, 'kimi'),
    ]);

    let lastRefresh: string | null = null;
    let totalSeconds = 0;
    let countSeconds = 0;
    const now = Date.now();
    for (const h of hostRows) {
      const lr = h.lastRefresh;
      if (lr) {
        if (!lastRefresh || lr > lastRefresh) lastRefresh = lr;
        const t = parseIso(lr)?.getTime();
        if (t) {
          totalSeconds += (now - t) / 1000;
          countSeconds += 1;
        }
      }
    }
    const avgRefreshAgeDays = countSeconds > 0 ? totalSeconds / countSeconds / 86400 : null;

    // The worker records the canonical account's quota. Legacy installations use unscoped readings.
    const codexCanonical = await canonicalMetadata(ENGINE_CODEX);
    const chatgptObservation = await chatgpt.latest(codexCanonical?.accountId ?? undefined);

    const [
      quotaHardFail,
      quotaLimitPercent,
      quotaWeekPartition,
      cdxSilent,
      adminTheme,
      reverseDnsEnabled,
      insecureApprovalEnabled,
      autoUpdateEnabled,
      inactivityWindowDays,
      clientVersionLock,
      claudeApiDisabled,
      claudeDefaultModel,
    ] = await Promise.all([
      settings.getFlag('quota_hard_fail', true),
      settings.getInt('quota_limit_percent', 95),
      settings.getString('quota_week_partition', 'off'),
      settings.getFlag('cdx_silent', false),
      settings.getString('admin_theme', 'auto'),
      settings.getFlag('reverse_dns_enabled', false),
      settings.getFlag('insecure_approval_enabled', false),
      settings.getFleetAutoUpdate(),
      settings.getInt('inactivity_window_days', 30),
      settings.getWithMeta('client_version_lock'),
      settings.getFlag('claude_api_disabled', false),
      settings.getString('claude_default_model', CLAUDE_DEFAULT_MODEL),
    ]);

    // Version distribution — derived from hostRows already in scope, no extra queries.
    const codexVersionCounts = new Map<string, number>();
    const claudeVersionCounts = new Map<string, number>();
    const grokVersionCounts = new Map<string, number>();
    const kimiVersionCounts = new Map<string, number>();
    const engineCounts = { codex: 0, claude: 0, grok: 0, kimi: 0 };
    const combinations = new Map<string, number>();
    let installBoth = 0, installCodexOnly = 0, installClaudeOnly = 0, installNeither = 0;
    for (const h of hostRows) {
      const cv = h.clientVersion ?? 'unknown';
      const clv = h.claudeClientVersion ?? null;
      codexVersionCounts.set(cv, (codexVersionCounts.get(cv) ?? 0) + 1);
      if (clv) claudeVersionCounts.set(clv, (claudeVersionCounts.get(clv) ?? 0) + 1);
      if (h.grokClientVersion) grokVersionCounts.set(h.grokClientVersion, (grokVersionCounts.get(h.grokClientVersion) ?? 0) + 1);
      if (h.kimiClientVersion) kimiVersionCounts.set(h.kimiClientVersion, (kimiVersionCounts.get(h.kimiClientVersion) ?? 0) + 1);
      const installed = (['codex', 'claude', 'grok', 'kimi'] as const).filter(engine => h[ENGINE_HOST_FIELDS[engine].clientVersion] != null);
      for (const engine of installed) engineCounts[engine]++;
      const combination = installed.join(',');
      combinations.set(combination, (combinations.get(combination) ?? 0) + 1);
      const hasCodex = h.clientVersion != null;
      const hasClaude = h.claudeClientVersion != null;
      if (hasCodex && hasClaude) installBoth++;
      else if (hasCodex) installCodexOnly++;
      else if (hasClaude) installClaudeOnly++;
      else installNeither++;
    }
    const toSortedArr = (m: Map<string, number>) =>
      [...m.entries()].map(([version, count]) => ({ version, count })).sort((a, b) => b.count - a.count);

    return ok({
      totals: { hosts: hostRows.length },
      latest_log_at: latestLogAt,
      last_refresh: lastRefresh,
      avg_refresh_age_days: avgRefreshAgeDays,
      version_distribution: {
        codex: toSortedArr(codexVersionCounts),
        claude: toSortedArr(claudeVersionCounts),
        grok: toSortedArr(grokVersionCounts),
        kimi: toSortedArr(kimiVersionCounts),
        engine_counts: engineCounts,
        install_combinations: [...combinations].sort(([a], [b]) => a.localeCompare(b)).map(([engines, count]) => ({ engines: engines ? engines.split(',') : [], count })),
        install: {
          both: installBoth,
          codex_only: installCodexOnly,
          claude_only: installClaudeOnly,
          neither: installNeither,
        },
      },
      versions: {
        ...versionSummary,
        claude_version: claudeVersionSummary.client_version,
        grok_version: grokVersionSummary.client_version,
kimi_version: kimiVersionSummary.client_version,
        grok_wrapper_version: grokVersionSummary.wrapper_version,
        kimi_wrapper_version: kimiVersionSummary.wrapper_version,
        grok_version_available: grokAvailable?.version ?? null,
kimi_version_available: kimiAvailable?.version ?? null,
        grok_version_checked_at: grokAvailable?.fetched_at ?? null,
kimi_version_checked_at: kimiAvailable?.fetched_at ?? null,
        grok_version_stale: isClientVersionStale(grokAvailable?.fetched_at),
kimi_version_stale: isClientVersionStale(kimiAvailable?.fetched_at),
        claude_wrapper_version: claudeVersionSummary.wrapper_version,
        cdx_version_available: codexAvailable?.version ?? null,
        cdx_version_checked_at: codexAvailable?.fetched_at ?? null,
        claude_version_available: claudeAvailable?.version ?? null,
        claude_version_checked_at: claudeAvailable?.fetched_at ?? null,
        // A failed upstream fetch keeps serving the expired cache rather than
        // breaking updates, so the only outward sign is `fetched_at` ageing
        // past the refresh window. Surface it — otherwise the whole fleet sits
        // on a stale target behind nothing louder than a log line.
        cdx_version_stale: isClientVersionStale(codexAvailable?.fetched_at ?? null),
        claude_version_stale: isClientVersionStale(claudeAvailable?.fetched_at ?? null),
      },
      chatgpt_usage: chatgptObservation ? normalizeChatGptUsageSnapshot(chatgptObservation) : null,
      chatgpt_usage_summary: chatGptWindowSummary(chatgptObservation),
      chatgpt_cached: chatgptObservation !== null,
      chatgpt_next_eligible_at: chatgptObservation?.nextEligibleAt ?? null,
      quota_hard_fail: quotaHardFail,
      quota_limit_percent: quotaLimitPercent,
      quota_week_partition: quotaWeekPartition,
      cdx_silent: cdxSilent,
      admin_theme: adminTheme,
      reverse_dns_enabled: reverseDnsEnabled,
      insecure_approval_enabled: insecureApprovalEnabled,
      auto_update_enabled: autoUpdateEnabled,
      inactivity_window_days: inactivityWindowDays,
      client_version_lock: clientVersionLock.value,
      client_version_lock_updated_at: clientVersionLock.updatedAt,
      claude_api_disabled: claudeApiDisabled,
      claude_default_model: claudeDefaultModel,
      fleet_disabled_engines: disabledEngines(await readFleetEngineState(ctx.db)),
    });
  });

  // ── /admin/ws/info ────────────────────────────────────────────────────────
  app.get('/admin/ws/info', { preHandler: app.requireAdmin }, async (req) => {
    const info = buildWsInfo({
      ADMIN_WS_ENABLED: ctx.env.ADMIN_WS_ENABLED,
      ADMIN_WS_PUBLIC_URL: ctx.env.ADMIN_WS_PUBLIC_URL,
      CONNECTOR_PUBLIC_BASE_URL: ctx.env.CONNECTOR_PUBLIC_BASE_URL,
      ADMIN_WS_HEARTBEAT_SECONDS: ctx.env.ADMIN_WS_HEARTBEAT_SECONDS,
      ADMIN_WS_BACKLOG_LIMIT: ctx.env.ADMIN_WS_BACKLOG_LIMIT,
      PUBLIC_BASE_URL: ctx.env.PUBLIC_BASE_URL,
    }, req.hostname);
    let lastEventId: number | null = null;
    try {
      lastEventId = await adminEventsService.latestEventId();
    } catch {
      /* best-effort */
    }
    return ok({ ...info, last_event_id: lastEventId ?? 0 });
  });

  // Cached targets only: host readiness must never probe providers or refresh releases.
  async function cachedReadinessTargets() {
    const snapshots = createVersionSnapshotService({ db: ctx.db, installationId: null });
    const [codex, claude, grok, kimi] = await Promise.all([
      snapshots.summary(ENGINE_CODEX), snapshots.summary(ENGINE_CLAUDE), snapshots.summary(ENGINE_GROK), snapshots.summary(ENGINE_KIMI),
    ]);
    return { codex, claude, grok, kimi };
  }

  // ── /admin/hosts (JSON listing) ───────────────────────────────────────────
  app.get('/admin/hosts', { preHandler: [adminSpa, app.requireAdmin] }, async () => {
    await pruneHosts(ctx.db);
    const targets = await cachedReadinessTargets();
    const [rows, codexCanonical, claudeCanonical, tokenRows, grokCanonical, kimiCanonical] = await Promise.all([
      visibleHosts().then(rows=>[...rows].sort((a,b)=>a.fqdn.localeCompare(b.fqdn))),
      canonicalMetadata(ENGINE_CODEX),
      canonicalMetadata(ENGINE_CLAUDE),
      // One read for every host, not one per row. Minting deletes a host's
      // older tokens, so this table stays about one row per host.
      ownedSnapshot().table('installTokens').all(),
      canonicalMetadata(ENGINE_GROK),
      canonicalMetadata(ENGINE_KIMI),
    ]);
    const presence = await hostPresenceViews(ctx.db, rows);
    const latestInstaller = new Map<number, InstallerTokenRow>();
    for (const token of tokenRows) {
      const current = latestInstaller.get(Number(token.hostId));
      if (!current || Number(token.id) > Number(current.id)) latestInstaller.set(Number(token.hostId), token);
    }
    const canonicalDigests = {
      [ENGINE_CODEX]: codexCanonical?.sha256 ?? null,
      [ENGINE_CLAUDE]: claudeCanonical?.sha256 ?? null,
      [ENGINE_GROK]: grokCanonical?.sha256 ?? null,
      [ENGINE_KIMI]: kimiCanonical?.sha256 ?? null,
    };
    return ok({
      hosts: rows.map((h): HostListRow<Date> => {
        const auth = hostAuthSummary(h, canonicalDigests);
        return {
          engine_readiness: hostEngineReadiness(h, targets),
          cxx_update: hostCxxUpdateView((name) => ownedSnapshot().setting(name), h),
          id: Number(h.id),
          fqdn: h.fqdn,
          status: h.status,
          last_refresh: h.lastRefresh,
          claude_last_refresh: h.claudeLastRefresh,
          updated_at: h.updatedAt,
          ...presence.get(h.id),
          created_at: h.createdAt,
          client_version: h.clientVersion,
          claude_client_version: h.claudeClientVersion,
          client_version_override: h.clientVersionOverride,
          claude_client_version_override: h.claudeClientVersionOverride,
          wrapper_version: h.wrapperVersion,
          claude_wrapper_version: h.claudeWrapperVersion,
          api_calls: Number(h.apiCalls ?? 0),
          ip4: h.ip4,
          ip6: h.ip6,
          secure: h.secure === 1,
          vip: h.vip === 1,
          allow_roaming_ips: h.allowRoamingIps === 1,
          curl_insecure: h.curlInsecure === 1,
          browseros_mcp_enabled: h.browserosMcpEnabled === 1,
          wrapper_canary: h.wrapperCanary === 1,
          insecure_enabled_until: h.insecureEnabledUntil,
          insecure_grace_until: h.insecureGraceUntil,
          insecure_window_minutes: h.insecureWindowMinutes,
          last_cron_check: h.lastCronCheck,
          reverse_dns_mode: h.reverseDnsMode,
          lane_preference: h.lanePreference,
          model_override: h.modelOverride,
          reasoning_effort_override: h.reasoningEffortOverride,
          claude_model_override: h.claudeModelOverride,
          claude_reasoning_effort_override: h.claudeReasoningEffortOverride,
          grok_client_version: h.grokClientVersion,
          kimi_client_version: h.kimiClientVersion,
          grok_client_version_override: h.grokClientVersionOverride,
          kimi_client_version_override: h.kimiClientVersionOverride,
          grok_wrapper_version: h.grokWrapperVersion,
          kimi_wrapper_version: h.kimiWrapperVersion,
          grok_canonical_digest: h.grokAuthDigest,
kimi_canonical_digest: h.kimiAuthDigest,
          grok_model_override: h.grokModelOverride,
          kimi_model_override: h.kimiModelOverride,
          grok_reasoning_effort_override: h.grokReasoningEffortOverride,
          kimi_reasoning_effort_override: h.kimiReasoningEffortOverride,
          grok_last_refresh: h.grokLastRefresh,
          kimi_last_refresh: h.kimiLastRefresh,
          engines: h.engines,
          engines_list: hostEngines(h.engines),
          auto_update_override: h.autoUpdateOverride === null ? null : h.autoUpdateOverride === 1,
          launch_picker_override: h.launchPickerOverride === null ? null : h.launchPickerOverride === 1,
          canonical_digest: h.authDigest,
          claude_canonical_digest: h.claudeAuthDigest,
          recent_digests: [],
          claude_recent_digests: [],
          grok_recent_digests: [],
kimi_recent_digests: [],
          authed: auth.authed,
          auth_outdated: auth.auth_outdated,
          config_version: Number(h.configVersion ?? 0),
          ...installerState(latestInstaller.get(Number(h.id))),
        };
      }),
    });
  });

  // ── /admin/hosts/:id/detail ───────────────────────────────────────────────
  app.get('/admin/hosts/:id/detail', { preHandler: app.requireAdmin }, async (req) => {
    const params = req.params as { id: string };
    const id = Number(params.id);
    if (!Number.isFinite(id) || id <= 0) {
      throw new ValidationError('id must be a positive integer', { param: 'id' });
    }
    const rows = (await visibleHosts()).filter(row=>row.id===id);
    const h = rows[0];
    if (!h) throw new NotFoundError('Host not found', 'host_not_found');
    const presence = await hostPresenceViews(ctx.db, [h]);
    const [
      codexVersions,
      claudeVersions,
      codexAvailable,
      claudeAvailable,
      autoUpdateEnabled,
      launchPickerEnabled,
      reverseDnsEnabled,
      inactivityWindowDays,
      codexCanonical,
      claudeCanonical,
      installerRows,
    ] =
      await Promise.all([
        clientVersions.versionSummary('codex'),
        clientVersions.versionSummary('claude'),
        clientVersions.availableClientVersion(false, 'codex'),
        clientVersions.availableClientVersion(false, 'claude'),
        settings.getFleetAutoUpdate(),
        settings.getFlag(LAUNCH_PICKER_ENABLED_KEY, false),
        settings.getFlag('reverse_dns_enabled', false),
        settings.getInt('inactivity_window_days', 30),
        canonicalMetadata(ENGINE_CODEX),
        canonicalMetadata(ENGINE_CLAUDE),
        ownedSnapshot().table('installTokens').by('hostId',id).toSorted((a,b)=>b.id-a.id).slice(0,1),
      ]);
    const [grokCanonical, kimiCanonical, grokVersions, grokAvailable, kimiVersions, kimiAvailable, readinessTargets] = await Promise.all([
      canonicalMetadata(ENGINE_GROK),
      canonicalMetadata(ENGINE_KIMI),
      clientVersions.versionSummary(ENGINE_GROK),
      clientVersions.availableClientVersion(false, ENGINE_GROK),
      clientVersions.versionSummary(ENGINE_KIMI),
      clientVersions.availableClientVersion(false, ENGINE_KIMI),
      cachedReadinessTargets(),
    ]);
    const auth = hostAuthSummary(h, {
      [ENGINE_CODEX]: codexCanonical?.sha256 ?? null,
      [ENGINE_CLAUDE]: claudeCanonical?.sha256 ?? null,
      [ENGINE_GROK]: grokCanonical?.sha256 ?? null,
      [ENGINE_KIMI]: kimiCanonical?.sha256 ?? null,
    });
    // The pruner's own rules and inputs: the page says when the host goes, never a second rule.
    const owner = ownerRuntimeFor(ctx.db);
    const removal = hostRemovalForecast(h, pruneWindowDays(inactivityWindowDays), hostActivity(owner, h.id),
      hostPruneGrace(owner), ownedSnapshot().setting(HOST_CHECKPOINTS_SINCE));
    return ok({
      host: {
        id: Number(h.id),
        fqdn: h.fqdn,
        status: h.status,
        engines_list: hostEngines(h.engines),
        last_refresh: h.lastRefresh,
        claude_last_refresh: h.claudeLastRefresh,
        updated_at: h.updatedAt,
        ...presence.get(h.id),
        created_at: h.createdAt,
        client_version: h.clientVersion,
        claude_client_version: h.claudeClientVersion,
        wrapper_version: h.wrapperVersion,
        claude_wrapper_version: h.claudeWrapperVersion,
        api_calls: Number(h.apiCalls ?? 0),
        ip4: h.ip4,
        ip6: h.ip6,
        secure: h.secure === 1,
        vip: h.vip === 1,
        allow_roaming_ips: h.allowRoamingIps === 1,
        curl_insecure: h.curlInsecure === 1,
        insecure_enabled_until: h.insecureEnabledUntil,
        last_cron_check: h.lastCronCheck,
        reverse_dns_mode: h.reverseDnsMode,
        grok_client_version: h.grokClientVersion,
        kimi_client_version: h.kimiClientVersion,
        grok_client_version_override: h.grokClientVersionOverride,
        kimi_client_version_override: h.kimiClientVersionOverride,
        grok_wrapper_version: h.grokWrapperVersion,
        kimi_wrapper_version: h.kimiWrapperVersion,
        grok_canonical_digest: h.grokAuthDigest,
kimi_canonical_digest: h.kimiAuthDigest,
        grok_model_override: h.grokModelOverride,
        kimi_model_override: h.kimiModelOverride,
        grok_reasoning_effort_override: h.grokReasoningEffortOverride,
        kimi_reasoning_effort_override: h.kimiReasoningEffortOverride,
        grok_last_refresh: h.grokLastRefresh,
        kimi_last_refresh: h.kimiLastRefresh,
        engines: h.engines,
        canonical_digest: h.authDigest,
        claude_canonical_digest: h.claudeAuthDigest,
        recent_digests: [],
        claude_recent_digests: [],
        grok_recent_digests: [],
kimi_recent_digests: [],
        authed: auth.authed,
        auth_outdated: auth.auth_outdated,
        lane_preference: h.lanePreference,
        browseros_mcp_enabled: h.browserosMcpEnabled === 1,
        wrapper_canary: h.wrapperCanary === 1,
        model_override: h.modelOverride,
        reasoning_effort_override: h.reasoningEffortOverride,
        claude_model_override: h.claudeModelOverride,
        claude_reasoning_effort_override: h.claudeReasoningEffortOverride,
        client_version_override: h.clientVersionOverride,
        claude_client_version_override: h.claudeClientVersionOverride,
        agents_document_id_override: h.agentsDocumentIdOverride,
        engine_readiness: hostEngineReadiness(h, readinessTargets),
        cxx_update: hostCxxUpdateView((name) => ownedSnapshot().setting(name), h),
        auto_update_override: h.autoUpdateOverride === null ? null : h.autoUpdateOverride === 1,
        insecure_window_minutes: h.insecureWindowMinutes,
        effective_auto_update_enabled:
          h.autoUpdateOverride === null ? autoUpdateEnabled : h.autoUpdateOverride === 1,
        auto_update_label: null,
        launch_picker_override: h.launchPickerOverride === null ? null : h.launchPickerOverride === 1,
        effective_launch_picker_enabled:
          h.launchPickerOverride === null ? launchPickerEnabled : h.launchPickerOverride === 1,
        config_version: Number(h.configVersion ?? 0),
        ...installerState(installerRows[0]),
        temporary: Boolean(h.expiresAt),
        removal_at: removal ? new Date(removal.at).toISOString() : null,
        removal_reason: removal ? HOST_REMOVAL_REASON[removal.rule] : null,
        // Claude accounts its sessions use without usage reports for 2 hours (the accounts row's rule, 2026-12-15).
        claude_usage_silence: await hostUsageSilence(ctx.db, h.id),
      } satisfies HostDetailRow<Date>,
      overview: {
        versions: {
          client_version: resolveAliasedVersion(codexVersions.client_version, codexAvailable),
          wrapper_version: codexVersions.wrapper_version,
          client_version_checked_at: codexVersions.client_version_checked_at,
          claude_version: resolveAliasedVersion(claudeVersions.client_version, claudeAvailable),
          grok_version: resolveAliasedVersion(grokVersions.client_version, grokAvailable),
kimi_version: resolveAliasedVersion(kimiVersions.client_version, kimiAvailable),
          grok_version_available: grokAvailable?.version ?? null,
kimi_version_available: kimiAvailable?.version ?? null,
          grok_version_checked_at: grokAvailable?.fetched_at ?? null,
kimi_version_checked_at: kimiAvailable?.fetched_at ?? null,
          grok_version_stale: isClientVersionStale(grokAvailable?.fetched_at),
kimi_version_stale: isClientVersionStale(kimiAvailable?.fetched_at),
        },
        reverse_dns_enabled: reverseDnsEnabled,
        auto_update_enabled: autoUpdateEnabled,
        launch_picker_enabled: launchPickerEnabled,
        inactivity_window_days: inactivityWindowDays,
      } satisfies HostDetailOverview,
    });
  });

  // ── /admin/hosts/insecure ─────────────────────────────────────────────────
  app.get('/admin/hosts/insecure', { preHandler: app.requireAdmin }, async () => {
    // Close a lapsed fleet window here as well as in the worker, so the answer
    // this endpoint gives is true even if the worker is wedged.
    await insecureAdmin.sweepIfLapsed();
    const fleetWindow = await insecureAdmin.fleetWindowState();
    const allHosts = await visibleHosts();
    const nowMs = Date.now();
    const items: Array<{
      id: number;
      fqdn: string;
      active: boolean;
      insecure_enabled_until: string | null;
      secure: boolean;
    }> = [];
    let active = 0;
    for (const h of allHosts) {
      const isSecure = h.secure === 1;
      if (isSecure) continue;
      const enabledUntil = h.insecureEnabledUntil ? new Date(h.insecureEnabledUntil).toISOString() : null;
      const graceUntil = h.insecureGraceUntil ? new Date(h.insecureGraceUntil).toISOString() : null;
      const ts = enabledUntil ? parseIso(enabledUntil)?.getTime() : null;
      const graceTs = graceUntil ? parseIso(graceUntil)?.getTime() : null;
      const isActive = (ts !== null && ts !== undefined && ts > nowMs) ||
        (graceTs !== null && graceTs !== undefined && graceTs > nowMs);
      if (!isActive) continue;
      active += 1;
      items.push({
        id: Number(h.id),
        fqdn: h.fqdn,
        active: true,
        insecure_enabled_until: enabledUntil,
        secure: false,
      });
    }
    items.sort((a, b) => a.fqdn.localeCompare(b.fqdn));

    const domainRows = ownedSnapshot().table('insecureDomainAllows').all();
    const domains: Array<{
      id: number;
      domain: string;
      active: boolean;
      enabled_until: string | null;
      window_minutes: number | null;
    }> = [];
    let domainsActive = 0;
    for (const row of domainRows) {
      if (row.revokedAt) continue;
      const enabledUntil = row.enabledUntil ?? null;
      const ts = enabledUntil ? parseIso(enabledUntil)?.getTime() : null;
      const isActive = ts !== null && ts !== undefined && ts > nowMs;
      if (!isActive) continue;
      domainsActive += 1;
      domains.push({
        id: Number(row.id),
        domain: row.domain,
        active: true,
        enabled_until: enabledUntil,
        window_minutes: row.windowMinutes ?? null,
      });
    }
    domains.sort((a, b) => a.domain.localeCompare(b.domain));

    return ok({
      count: items.length,
      active,
      hosts: items,
      domains,
      domains_active: domainsActive,
      fleet_window: {
        open: fleetWindow.open,
        until: fleetWindow.until ? fleetWindow.until.toISOString() : null,
        opened_at: fleetWindow.openedAt,
      },
    });
  });

  app.post('/admin/hosts/insecure/extend', { preHandler: app.requireAdmin }, async () => {
    const owner=ownerRuntimeFor(ctx.db);
    const result=await mutateOwnerState(owner,{kind:'hosts.insecure.extend',payload:{},prepare(command){
      const nowMs=Date.now(),at=new Date(nowMs).toISOString();
      const floor=Date.parse(command.snapshot.setting('insecure_fleet_window_until')??'');
      let extended=0;
      for(const host of command.draft.table('hosts').all()){
        if(host.internalRole||host.secure===1)continue;
        const prior=host.insecureEnabledUntil?new Date(host.insecureEnabledUntil).getTime():0;
        if(prior<=nowMs)continue;
        const minutes=Math.max(5,Math.min(1440,host.insecureWindowMinutes??60));
        // Extend never shortens an existing authorization deadline.
        const until=new Date(Math.max(prior,nowMs+minutes*60000,Number.isFinite(floor)?floor:0));
        if(until.getTime()===prior)continue;
        stageUpdate(command,'hosts',host.id,{insecureEnabledUntil:until,updatedAt:at});supersedeAgentGrants(command,host.id,at);
        const details={fqdn:host.fqdn,enabled_until:until.toISOString(),window_minutes:minutes};
        command.write(tx=>persistAuditLog(tx, {hostId:host.id,action:'admin.host.insecure_extend',details:JSON.stringify(details),createdAt:at}));
        adminAudit(command,'host.updated',details,at,host.id);extended++;
      }
      return {extended};
    }});
    wsPublisher.publish('host.updated',{});return ok(result);
  });

  // The panic button. It goes through the fleet-window close because clearing
  // the host columns while the fleet window is still stored would be a no-op
  // with a delay: `enforce()` re-stamps every host on its next request.
  app.post('/admin/hosts/insecure/disable-all', { preHandler: app.requireAdmin }, async () => {
    const result = await insecureAdmin.closeFleetWindow('manual');
    return ok({ disabled: result.hosts, domains_expired: result.domains });
  });

  // ── /admin/logs ───────────────────────────────────────────────────────────
  app.get('/admin/logs', { preHandler: [adminSpa, app.requireAdmin] }, async (req) => {
    const q = req.query as Record<string, unknown>;
    const limit = Math.max(1, Math.min(500, intQuery(q.limit, 50)));
    const str = (value: unknown): string => (typeof value === 'string' ? value : '');
    // Filters run in SQL, so a window or a search covers the whole log rather
    // than the newest rows only; `total` and `action_groups` describe that match.
    const found = await dashboard.searchLogs({
      q: str(q.q),
      host: str(q.host),
      window: str(q.window),
      prefix: str(q.prefix),
      limit,
      offset: Math.max(0, intQuery(q.offset, 0)),
    });
    // Drizzle hands back camelCase column keys; `AdminAuditLogRow` and the
    // events view read snake_case, so shape the rows here rather than in the
    // service (whose other caller reads the row keys directly).
    return ok({
      logs: found.rows.map((row) => ({
        id: row.id,
        host_id: row.hostId,
        action: row.action,
        details: row.details,
        created_at: row.createdAt,
        engine: row.engine,
      })),
      total: found.total,
      action_groups: found.actionGroups,
      oldest_at: found.oldestAt,
    });
  });

  // ── /admin/toasts ─────────────────────────────────────────────────────────
  app.post('/admin/toasts', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as {
      message?: unknown;
      title?: unknown;
      level?: unknown;
      timeout_ms?: unknown;
    };
    let message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) throw new ValidationError('message is required', { param: 'message' });
    if (message.length > 500) message = message.slice(0, 500);

    let title: string | null = null;
    if (typeof body.title === 'string' && body.title.trim() !== '') {
      title = body.title.trim().slice(0, 120);
    }

    const levelRaw = typeof body.level === 'string' ? body.level.trim().toLowerCase() : 'info';
    const level =
      levelRaw === 'ok' || levelRaw === 'success'
        ? 'success'
        : levelRaw === 'warning' || levelRaw === 'warn'
          ? 'warn'
          : levelRaw === 'error' || levelRaw === 'fail' || levelRaw === 'danger'
            ? 'error'
            : 'info';

    let timeoutMs: number | null = null;
    if (body.timeout_ms !== undefined && body.timeout_ms !== null) {
      const n = Number(body.timeout_ms);
      if (Number.isFinite(n)) {
        timeoutMs = Math.max(1000, Math.min(20_000, Math.trunc(n)));
      }
    }

    const payload = { message, title, level, timeout_ms: timeoutMs };
    const now = nowIso();
    let eventId: number | null = null;
    try {
      // Through the shared writer, so on the owner path the derived latest-event
      // head advances with the row (a bare insert left it behind until reboot).
      const record = await makeAdminEventsWriter(ctx.db).append('toast', payload as unknown as Record<string, unknown>);
      if (record.id > 0) eventId = record.id;
    } catch (err) {
      app.log.warn({ err }, 'failed to record admin toast event');
    }

    wsPublisher.publish('toast', payload);

    return ok({ event: { id: eventId, type: 'toast', payload, created_at: now } });
  });

  // ── /admin/runner/* ───────────────────────────────────────────────────────
  app.get('/admin/runner', { preHandler: app.requireAdmin }, async () => {
    return ok({ runner: await runnerProxy.status() });
  });
  app.post('/admin/runner/run', { preHandler: app.requireAdmin }, async (req) => {
    await assertFleetEngineEnabledForAdmin(ctx.db, 'codex');
    return ok(await runnerProxy.run(runRequest(req.body), 'codex'));
  });
  app.post('/admin/runner/run-claude', { preHandler: app.requireAdmin }, async (req) => {
    await assertFleetEngineEnabledForAdmin(ctx.db, 'claude');
    return ok(await runnerProxy.run(runRequest(req.body), 'claude'));
  });

  app.post('/admin/runner/run-grok', { preHandler: app.requireAdmin }, async (req) => {
    await assertFleetEngineEnabledForAdmin(ctx.db, 'grok');
    return ok(await runnerProxy.run(runRequest(req.body), 'grok'));
  });
app.post('/admin/runner/run-kimi', { preHandler: app.requireAdmin }, async (req) => {
    await assertFleetEngineEnabledForAdmin(ctx.db, 'kimi');
    return ok(await runnerProxy.run(runRequest(req.body), 'kimi'));
  });

  // ── /admin/auth/seed-command ──────────────────────────────────────────────
  app.post('/admin/auth/seed-command', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    await assertFleetEngineEnabledForAdmin(ctx.db, parseEngine(body.engine));
    if (body.account_id !== undefined) {
      if (
        typeof body.account_id !== 'number' ||
        !Number.isSafeInteger(body.account_id) ||
        body.account_id < 1
      )
        throw new ValidationError('Invalid account ID');
      const account = await new ProviderAccountsService(ctx.db, ctx.keyring).get(
        body.account_id,
        isEngine(body.engine) ? body.engine : ENGINE_CODEX,
      );
      if (account.state === 'removed' || account.state === 'removing')
        throw new ValidationError('Account is retired');
    }
    const result = await runnerProxy.seedCommand(body);
    return ok(result);
  });

  // ── /admin/auth/upload ────────────────────────────────────────────────────
  app.post('/admin/auth/upload', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { engine?: unknown; payload?: unknown; account_id?: number };
    const engineRaw = typeof body.engine === 'string' ? body.engine.trim().toLowerCase() : '';
    if (!isEngine(engineRaw)) {
      throw new ValidationError(engineMessage(), { param: 'engine' });
    }
    const engine: Engine = engineRaw;
    if (typeof body.payload !== 'string' || body.payload.trim() === '') {
      throw new ValidationError('payload is required', { param: 'payload' });
    }
    const payloadText = body.payload.trim();
    if (payloadText.length > 256 * 1024) {
      throw new ValidationError('payload exceeds 256KB', { param: 'payload' });
    }

    let parsed: unknown = null;
    try {
      parsed = JSON.parse(payloadText);
    } catch {
      parsed = null;
    }

    let incoming: Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const parsedObj = parsed as Record<string, unknown>;
      incoming =
        parsedObj.auth && typeof parsedObj.auth === 'object' && !Array.isArray(parsedObj.auth)
          ? (parsedObj.auth as Record<string, unknown>)
          : parsedObj;
    } else if (engine === ENGINE_CLAUDE) {
      incoming = {
        auths: { 'api.anthropic.com': { token: payloadText, token_type: 'bearer' } },
      };
    } else {
      throw new ValidationError('payload must be valid JSON for codex or grok auth', { param: 'payload' });
    }

    const stored = await authStore.storeCandidate({
      auth: incoming,
      accountId: body.account_id,
      engine,
      sourceHostId: null,
      requireLastRefresh: false,
      logAction: 'admin.auth.upload',
      logDetails: { size: payloadText.length },
      sourceKind: 'admin',
    });

    return ok({
      ...stored,
      received: true,
      size: payloadText.length,
    });
  });
}
