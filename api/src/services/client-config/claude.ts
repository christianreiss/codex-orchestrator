import { ValidationError } from '../../http/errors.js';
import { ENGINE_CLAUDE } from '../../util/engine.js';
import { AGENT_MESSAGING_TOOLS, CLAUDE_AGENT_MESSAGING_SERVER } from '../agent-messaging-tool-names.js';
import { RESPONSE_VERBOSITY_OUTPUT_STYLE_NAMES } from '../agent-response-style.js';
import { assertClaudeSettingsModelSupport } from '../claude-model-support.js';
import { claudeSettingsFastModeDeprecated } from '../claude-fast-mode.js';
import { claudeSupportsLegacyUserEffort } from '../claude-effort.js';
import { claudeCanonicalModelId } from '../claude-models.js';
import { claudeNativeOwnedPaths, normalizeClaudeNativeSettings } from '../claude-native-settings.js';
import {
  DEFAULT_CLAUDE_PERMISSION_MODE,
  claudeAdvisorProblem,
  claudeAdvisorRankProblem,
  normalizeSettings,
  validateClaudeAdvisorAuthoring,
  validateClaudeFastModeAuthoring,
  type NormalizedSettings,
} from '../config-normalizer.js';
import { assertNativeConfigSupport } from '../native-config-support.js';
import { sha256Hex } from '../../security/hash.js';
import { versionCompare } from '../wrapper-bin-registry.js';
import { applyHostModelOverrides } from './host-overrides.js';
import { injectManagedMcp } from './managed-mcp.js';
import { applyPostureToSettings, clampClaudePermissionModeForUser, type ClaudePermissionClamp } from './posture.js';
import { asRecord, normalizeName } from './records.js';
import { isPresentRecord } from './toml.js';
import type { HostRenderOptions } from './types.js';
import type { EngineRenderer } from './renderer.js';

// Claude Code (settings.json): the legacy full render, the deep-merge partial
// with its leaf-granular owned paths, and the curation / ringer defaults.

function buildClaudeMcpServers(settings: NormalizedSettings): Record<string, unknown> {
  const servers: Record<string, unknown> = {};
  for (const entry of settings.mcp_servers) {
    const name = normalizeName(entry['name']);
    if (!name || entry['enabled'] === false) continue;
    const url = normalizeName(entry['url']);
    if (url) {
      const server: Record<string, unknown> = { type: 'http', url };
      const headers = asRecord(entry['http_headers']);
      if (Object.keys(headers).length > 0) server['headers'] = headers;
      servers[name] = server;
      continue;
    }
    const command = normalizeName(entry['command']);
    if (!command) continue;
    const server: Record<string, unknown> = { command };
    if (Array.isArray(entry['args'])) server['args'] = entry['args'];
    if (isPresentRecord(asRecord(entry['env']))) server['env'] = entry['env'];
    servers[name] = server;
  }
  return servers;
}

/** Project the fleet's abstract effort onto Claude's canonical per-model key.
 * A `[1m]` selection keys modelSettings by its catalog id; `model` keeps the suffix.
 * Top-level user effortLevel is ignored by Opus 5.5 and newer releases.
 * Copy both object levels so rendering never mutates the persisted native sidecar.
 */
function withClaudeModelEffort(settings: NormalizedSettings): Record<string, unknown> {
  const result: Record<string, unknown> = { ...settings.native_settings };
  // Explicit false is owned even when the template omits fastMode: omitting it
  // would allow a foreign local true to reactivate the deprecated combination.
  if (claudeSettingsFastModeDeprecated(settings)) result['fastMode'] = false;
  if (settings.model && settings.effortLevel) {
    const canonical = claudeCanonicalModelId(settings.model);
    const models = { ...asRecord(result['modelSettings']) };
    models[canonical] = { ...asRecord(models[canonical]), effortLevel: settings.effortLevel };
    result['modelSettings'] = models;
    if (claudeSupportsLegacyUserEffort(canonical)) result['effortLevel'] = settings.effortLevel;
  }
  return result;
}

// Legacy full-file render (wholesale overwrite path for old clx wrappers).
export function renderClaudeSettings(settings: NormalizedSettings): string {
  const result = withClaudeModelEffort(settings);
  if (settings.model) result['model'] = settings.model;
  const servers = buildClaudeMcpServers(settings);
  if (Object.keys(servers).length > 0) result['mcpServers'] = servers;
  if (settings.env) result['env'] = { ...asRecord(result['env']), ...settings.env };
  if (settings.statusLine)
    result['statusLine'] = { ...asRecord(result['statusLine']), ...settings.statusLine };
  if (settings.hooks) result['hooks'] = { ...asRecord(result['hooks']), ...settings.hooks };
  const perms: Record<string, unknown> = { ...asRecord(result['permissions']) };
  if (settings.permissions) {
    for (const bucket of ['allow', 'ask', 'deny'] as const) {
      const arr = settings.permissions[bucket];
      if (arr && arr.length > 0) perms[bucket] = arr;
    }
  }
  // Claude Code reads the default permission mode from `permissions.defaultMode`
  // (a top-level `permissionMode` key is ignored). Always emit it so the fleet
  // default (`auto`) lands even when no rules are configured.
  perms['defaultMode'] = settings.permissionMode ?? perms['defaultMode'] ?? DEFAULT_CLAUDE_PERMISSION_MODE;
  result['permissions'] = perms;
  return JSON.stringify(result, null, 2) + '\n';
}

/**
 * The memory tools an agent needs to CURATE rather than merely read. Listing,
 * searching, and reading are deliberately absent: they were already allowed, and
 * that asymmetry is the problem being fixed, not a pattern to extend.
 *
 * Every name must be a tool `mcp-tools.ts` registers; the rename guard is
 * `test/unit/services/mcp-tool-name-liveness.test.ts`.
 */
export const CURATION_TOOLS = [
  'feedback_submit',
  'feedback_claim',
  'feedback_update',
  'shared_memory_write',
  'shared_memory_append',
  'shared_memory_replace',
  'shared_memory_delete',
  'project_memory_upsert',
  'project_memory_replace',
  'project_memory_delete',
  // Same asymmetry again, on the project lifecycle. Reading a project was
  // already allowed; the calls that let an agent finish one were not. A prompt
  // on `project_archive` lands on an agent that has just done the work and is
  // trying to close the book, and a prompt on `project_feedback_update` is what
  // turns a review inbox into a list nobody triages. `project_update` is how a
  // project's `about` block stops saying something that stopped being true.
  'project_update',
  'project_archive',
  'project_unarchive',
  'project_feedback_update',
  // Same asymmetry, one surface over: `transfer_list`, `transfer_get` and
  // `transfer_info` read and were already allowed, while putting a file into
  // the pool and taking it back out again are the two calls a handoff actually
  // needs. A prompt on `transfer_put` lands on an agent mid-task with a file it
  // cannot hand over; a prompt on `transfer_delete` is what turns "clean up
  // after yourself" into "leave it to expire". The module is off by default and
  // an operator switch still gates the whole surface, so this widens nothing on
  // a fleet that has not asked for it.
  'transfer_put',
  'transfer_delete',
  // Slop jobs: a review loop is create, put, run, re-put, re-run, close. A
  // prompt on each step turns a self-check into an interrogation; the job is
  // confined to its project and expires after 24 h on its own.
  'slop_job_create',
  'slop_job_put',
  'slop_job_import',
  'slop_job_describe',
  'slop_job_run',
  'slop_job_close',
  // Plans (card #2): a long task writes its plan at every step (claim,
  // check, journal, ledger, review), often from a subagent with nobody at the
  // terminal. A prompt on each write is what turns the plan back into the
  // unrecorded state it exists to replace. Each write is fenced server-side by
  // the agent's identity and a coordinator, hand-off or claim token, and the
  // module switch still gates the whole surface.
  'plan_create',
  'plan_update',
  'plan_coordinate',
  'plan_step',
  'plan_check',
  'plan_review',
  'plan_complaint',
  'plan_decision',
  'plan_ledger',
  'plan_journal',
  'plan_complete',
] as const;

/**
 * The ringer: the two hooks that let an attached session find out it is being
 * called.
 *
 * An interactive agent has no interrupt -- it exists only during a turn -- so a
 * message addressed to an attached session sits queued until it expires and
 * neither side ever learns a call was placed. The relay cannot cover this gap
 * either: it deliberately skips any address whose wrapper is attached. The two
 * turn boundaries these hooks sit on are therefore the only moments at which a
 * notification can land at all.
 *
 * `cxx` resolves on PATH exactly as the managed `cxx-agent` MCP entry already
 * assumes. Two details are load-bearing:
 *
 * - `|| true` is not decoration. A `Stop` hook that exits non-zero *blocks the
 *   turn* with its stderr as feedback, so a wrapper too old to know `agent poll`
 *   would wedge every turn on an unknown-command error. Forcing exit 0 makes the
 *   hook a no-op on any wrapper that cannot serve it, which is what lets this
 *   ship without version-gating.
 * - `cxx agent poll` prints nothing when it has nothing to report or cannot
 *   reach the orchestrator, and empty stdout with exit 0 means "no decision".
 *   An unreachable server therefore costs one process spawn per turn boundary
 *   and changes nothing else.
 *
 * Codex gets no equivalent because it has no hook surface; a Codex peer is
 * reachable only while it is actively listening.
 */
function managedRingerHooks(): Record<string, unknown[]> {
  const ring = (event: string) => [
    {
      hooks: [
        { type: 'command', command: `cxx agent poll --hook ${event} 2>/dev/null || true`, timeout: 10 },
      ],
    },
  ];
  return { Stop: ring('Stop'), UserPromptSubmit: ring('UserPromptSubmit') };
}

/**
 * The wrapper's own CLI, pre-approved.
 *
 * `clx` and `cxx` are the same managed binary this session is already running
 * inside, and its subcommands are how an agent inspects the fleet it belongs to
 * — `cxx agent doctor`, `clx auth status`, `cxx portal notify`. Prompting for
 * them asks the operator to approve the tool that launched the session, every
 * time, and the fleet documentation tells agents to run them. Unconditional
 * because a Claude host without the wrapper cannot receive these settings at
 * all.
 *
 * Scoped to those two names: this approves the wrapper, not a shell.
 */
const WRAPPER_COMMAND_ALLOW = ['Bash(clx:*)', 'Bash(cxx:*)'];

/** A configured setting the renderer withheld because it would be inert for this render. */
export interface ClaudeSettingOmission {
  path: string;
  value: string;
  reason: string;
}

/**
 * The structured advisor wins over the native one; either is withheld (not
 * rewritten) when the effective session model would make Claude Code skip it.
 * Host renders apply host model overrides before this, so the check is per host.
 */
function claudeAdvisorOmissions(settings: NormalizedSettings, partial: Record<string, unknown>): ClaudeSettingOmission[] {
  if (settings.advisorModel) {
    const reason = claudeAdvisorProblem(settings.model, settings.advisorModel);
    return reason ? [{ path: 'advisorModel', value: settings.advisorModel, reason }] : [];
  }
  const native = partial['advisorModel'];
  const reason = typeof native === 'string' ? claudeAdvisorRankProblem(settings.model, native) : null;
  return reason ? [{ path: 'native_settings.advisorModel', value: native as string, reason }] : [];
}

/**
 * Partial Claude settings.json for the deep-merge wrapper path: emits ONLY the
 * fleet-managed keys plus the leaf-granular `owned_paths` list the wrapper uses
 * to add/update/remove exactly those keys without clobbering user-owned keys.
 * `owned_paths` deliberately includes the legacy `model` + each managed
 * `mcpServers.<name>` so the first merge reconciles (not duplicates) them.
 */
export function renderClaudeSettingsPartial(
  settings: NormalizedSettings,
  opts: { agentMessagingEnabled?: boolean } = {},
): { partial: Record<string, unknown>; owned_paths: string[]; omitted?: ClaudeSettingOmission[] } {
  const partial = withClaudeModelEffort(settings);
  const owned = claudeNativeOwnedPaths(partial);
  if (settings.model) {
    partial['model'] = settings.model;
    owned.push('model');
  }
  // NOTE: Claude Code does NOT read mcpServers from settings.json — the wrapper
  // (clx >= 0.6.21) splits the mcpServers.* owned paths out of this partial and
  // merges them into the top level of ~/.claude.json, where user-scope MCP
  // servers actually live. They stay in the partial so the transport contract
  // is unchanged for older wrappers.
  const servers = buildClaudeMcpServers(settings);
  if (Object.keys(servers).length > 0) {
    partial['mcpServers'] = servers;
    for (const name of Object.keys(servers)) owned.push(`mcpServers.${name}`);
  }
  if (settings.env) {
    partial['env'] = { ...asRecord(partial['env']), ...settings.env };
    for (const k of Object.keys(settings.env)) owned.push(`env.${k}`);
  }
  if (settings.statusLine) {
    partial['statusLine'] = { ...asRecord(partial['statusLine']), ...settings.statusLine };
    owned.push('statusLine');
  }
  if (settings.hooks) {
    partial['hooks'] = { ...asRecord(partial['hooks']), ...settings.hooks };
    for (const event of Object.keys(settings.hooks)) owned.push(`hooks.${event}`);
  }
  const perms: Record<string, unknown> = { ...asRecord(partial['permissions']) };
  if (settings.permissions) {
    for (const bucket of ['allow', 'ask', 'deny'] as const) {
      const arr = settings.permissions[bucket];
      if (arr && arr.length > 0) {
        perms[bucket] = arr;
        owned.push(`permissions.${bucket}`);
      }
    }
  }
  // Curating memory must not be the option that interrupts the user.
  //
  // Reads were already frictionless while every write, append, and delete raised
  // a prompt, so the permission config pushed agents toward exactly the
  // read-only behaviour the corpus shows: 113 reads to 3 writes, and zero
  // deletes in 9354 sessions. Now that the managed AGENTS.md block tells agents
  // to correct stale records as part of the task they are already doing, leaving
  // that asymmetry in place would make the instruction and the incentive point
  // in opposite directions.
  //
  // Derived from the configured server names rather than hardcoded, because the
  // tool identifier Claude Code matches on is `mcp__<server>__<tool>` and the
  // server name comes from client config. The wrapper unions these with the
  // user's own rules and removes them again if this ownership ever drops, so
  // this stays reversible.
  const curationAllow = Object.keys(servers).flatMap((server) =>
    CURATION_TOOLS.map((tool) => `mcp__${server}__${tool}`),
  );
  // Not derived from `servers` like the curation rules above: on Claude the
  // messaging server is provided by clx's per-launch `cxx-receiver` plugin and
  // therefore never appears in the rendered `mcpServers`. The fleet switch is
  // the signal, and the identifier is the plugin-scoped one Claude Code builds
  // (every supported clx, 0.8.11 and newer, ships the plugin).
  const agentMessaging = opts.agentMessagingEnabled === true;
  const agentMessagingAllow = agentMessaging
    ? AGENT_MESSAGING_TOOLS.map((tool) => `mcp__${CLAUDE_AGENT_MESSAGING_SERVER}__${tool}`)
    : [];
  // Same signal as the permission allowlist above: if the bus is provisioned,
  // this session is addressable, and an addressable session needs a ringer.
  // Operator-configured hooks for the same events are preserved and the ring is
  // appended, mirroring how `permissions.allow` unions rather than replaces.
  if (agentMessaging) {
    const configured = asRecord(partial['hooks']);
    const merged: Record<string, unknown> = { ...configured };
    for (const [event, groups] of Object.entries(managedRingerHooks())) {
      const prior = Array.isArray(configured[event]) ? (configured[event] as unknown[]) : [];
      merged[event] = [...prior, ...groups];
      if (!owned.includes(`hooks.${event}`)) owned.push(`hooks.${event}`);
    }
    partial['hooks'] = merged;
  }
  if (curationAllow.length > 0 || agentMessagingAllow.length > 0 || WRAPPER_COMMAND_ALLOW.length > 0) {
    const existing = Array.isArray(perms['allow']) ? (perms['allow'] as string[]) : [];
    perms['allow'] = [
      ...new Set([...existing, ...curationAllow, ...agentMessagingAllow, ...WRAPPER_COMMAND_ALLOW]),
    ];
    if (!owned.includes('permissions.allow')) owned.push('permissions.allow');
  }
  // `permissions.defaultMode` is a plain leaf path: it rides the generic dotted
  // merge in the wrapper (NOT the allow/ask/deny union special-case), so it is
  // written verbatim and removed via the stale-path pass when ownership drops.
  // Claude Code ignores a top-level `permissionMode`; this is the honored form.
  perms['defaultMode'] = settings.permissionMode ?? perms['defaultMode'] ?? DEFAULT_CLAUDE_PERMISSION_MODE;
  owned.push('permissions.defaultMode');
  partial['permissions'] = perms;
  const omitted = claudeAdvisorOmissions(settings, partial);
  if (omitted.length > 0) {
    // Not owned either, so the wrapper removes a value it wrote earlier.
    delete partial['advisorModel'];
  } else if (settings.advisorModel) {
    partial['advisorModel'] = settings.advisorModel;
    owned.push('advisorModel');
  }
  return {
    partial,
    owned_paths: [...new Set(owned)].filter(
      (path) =>
        !owned.some((parent) => path.startsWith(`${parent}.`)) &&
        (path !== 'advisorModel' || 'advisorModel' in partial),
    ),
    ...(omitted.length > 0 && { omitted }),
  };
}

/** Host-aware partial render (applies per-host claude model + managed clx MCP). */
export function renderClaudeSettingsPartialForHost(opts: HostRenderOptions): {
  partial: Record<string, unknown>;
  owned_paths: string[];
  sha256: string;
  clamped: ClaudePermissionClamp | null;
  omitted?: ClaudeSettingOmission[];
} {
  assertNativeConfigSupport(opts.settings, opts.host, ENGINE_CLAUDE);
  const withHostModel = applyHostModelOverrides(asRecord(opts.settings), opts.host, ENGINE_CLAUDE);
  assertClaudeSettingsModelSupport(withHostModel, opts.host, opts.modelPolicy);
  const posture = applyPostureToSettings(
    withHostModel,
    opts.securityLevels,
    ENGINE_CLAUDE,
  );
  // Last, so it clamps whatever actually won -- posture, host override or template.
  const { settings: settingsWithOverrides, clamped } = clampClaudePermissionModeForUser(
    posture,
    opts.username,
  );
  const normalized = normalizeSettings(settingsWithOverrides, {
    applyCodexDefaults: false,
    engine: ENGINE_CLAUDE,
  });
  const withManaged = injectManagedMcp(normalized, {
    host: opts.host,
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    engine: ENGINE_CLAUDE,
    managedMcpToken: opts.managedMcpToken,
    agentMessagingEnabled: opts.agentMessagingEnabled,
  });
  const { partial, owned_paths, omitted } = renderClaudeSettingsPartial(withManaged, {
    agentMessagingEnabled: opts.agentMessagingEnabled,
  });
  // Older wrappers interpret dots as hierarchy, so a literal map key must not
  // be served as an encoded path until the host can apply it correctly.
  if (
    opts.host &&
    owned_paths.some((path) => path.startsWith('json:')) &&
    versionCompare(opts.host.claudeWrapperVersion ?? '0', '0.9.66') < 0
  ) {
    throw new ValidationError(
      'Claude native settings with literal dots in map keys require cxx 0.9.66 or newer; update this host first',
      {
        param: 'native_settings',
      },
    );
  }
  // Component B of the response-verbosity dial: reinforce the CLAUDE.md policy
  // text with Claude Code's own output-style mechanism. Level 0 (or unset)
  // omits the key entirely so a host/user's manually chosen style is left
  // alone, same as every other allowlisted key when its source input is empty.
  const outputStyleName = opts.responseVerbosityLevel
    ? RESPONSE_VERBOSITY_OUTPUT_STYLE_NAMES[opts.responseVerbosityLevel]
    : undefined;
  if (outputStyleName) {
    partial['outputStyle'] = outputStyleName;
    owned_paths.push('outputStyle');
  }
  // Fleet default: Claude Code hands its own computed rate-limit reading
  // (Pro/Max 5-hour + 7-day quota) to whatever statusLine command is
  // configured, on every render. Capturing and reporting that is how this
  // fleet surfaces live Claude usage on the dashboard quota bar (push-first:
  // the server reads an account itself only after a window reset, with the
  // canonical access token and never a refresh -- claude-usage-read.ts).
  // An admin-configured statusLine (rendered above) always wins over this default.
  //
  // Host renders only: every supported cxx (0.7.24 and newer) ships
  // `cxx claude-quota-statusline`.
  if (!partial['statusLine'] && opts.host) {
    partial['statusLine'] = { type: 'command', command: 'cxx claude-quota-statusline' };
    owned_paths.push('statusLine');
  }
  const json = JSON.stringify(partial, null, 2) + '\n';
  return {
    partial,
    owned_paths,
    sha256: sha256Hex(json),
    clamped,
    ...(omitted && { omitted }),
  };
}

export const claudeRenderer: EngineRenderer = {
  validateAuthoring(raw) {
    normalizeClaudeNativeSettings(asRecord(raw).native_settings);
    validateClaudeAdvisorAuthoring(raw);
    validateClaudeFastModeAuthoring(raw);
  },
  normalize: (raw) => normalizeSettings(raw, { applyCodexDefaults: false, engine: ENGINE_CLAUDE }),
  render: (settings) => renderClaudeSettings(settings),
};
