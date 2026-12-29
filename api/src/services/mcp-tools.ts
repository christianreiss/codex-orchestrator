import { PROJECT_CHANGELOG_TOOL_PREFIX, type ProjectChangelogService } from './project-changelog.js';
import { normalizeFileEncoding } from './project-file-encoding.js';
import type { SlopJobsService } from './slop-jobs.js';
import type { FastifyBaseLogger } from 'fastify';
import { ValidationError } from '../http/errors.js';
import { toApiError } from '../http/plugins/envelope.js';
import type { HostSpawnService } from './host-spawn.js';
import type { WorkflowsService } from './workflows.js';
import type { FeedbackService } from './feedback.js';
import type { AgentMessagingService } from './agent-messaging.js';
import type { RegistrationInput, ToolHandler } from './mcp-tools/shared.js';
import { checkArguments, withoutAbsentNulls, type SchemaViolation } from './mcp-tools/schema-validation.js';
import { feedbackTools } from './mcp-tools/feedback.js';
import { hostSpawnTools } from './mcp-tools/host-spawn.js';
import { memoryTools } from './mcp-tools/memories.js';
import { sharedMemoryTools } from './mcp-tools/shared-memories.js';
import { secretTools } from './mcp-tools/secrets.js';
import { apiKeyRequestTools } from './mcp-tools/api-key-requests.js';
import type { ApiKeyRequestCalls } from './api-key-requests/agent-calls.js';
import { projectTools } from './mcp-tools/projects.js';
import { projectChangelogTools } from './mcp-tools/project-changelog.js';
import { skillTools } from './mcp-tools/skills.js';
import { workflowTools } from './mcp-tools/workflows.js';
import { resourceTools } from './mcp-tools/resources.js';
import { boardTools, BOARD_TOOL_NAMES } from './mcp-tools/board.js';
import type { LegacyToolUseCounter } from './board/compat/usage.js';
import { gitDirectorTools } from './mcp-tools/git-director.js';
import { slopJobTools } from './mcp-tools/slop-jobs.js';
import { transferTools } from './mcp-tools/transfers.js';
import { fsTools } from './mcp-tools/fs.js';
import { agentMessagingTools } from './mcp-tools/agent-messaging.js';
import { scheduleTools } from './mcp-tools/schedules.js';
import { planTools, PLAN_TOOL_PREFIX } from './mcp-tools/plans.js';
import { BROWSER_TOOL_PREFIX, browserTools } from './mcp-tools/browser.js';
import { callTools } from './mcp-tools/calls.js';
import { CALL_TOOL_PREFIX, type CallService } from './calls/service.js';
import type { BrowserService } from './browser.js';
import { isReadOnlyTool } from './mcp-tools/read-only.js';
import type { PlansService } from './plans.js';
/**
 * MCP tool registry + dispatcher.
 *
 * Tools are tagged with a capability: `host` (default) for normal wrapper
 * clients, `operator` for trusted callers who present the operator bearer
 * token. The registry exposes only the subset matching the caller's
 * capability — operator-only tools are invisible to host callers (not just
 * blocked) so their existence does not leak.
 */
import type { SchedulesService } from './schedules.js';
import type { Host } from '../db/schema.js';
import type { McpMemoriesService } from './mcp-memories.js';
import type { SharedMemoriesService } from './shared-memories.js';
import type { HostProjectsService } from './host-projects.js';
import type { HostSkillsService } from './host-skills.js';
import type { McpFsTools } from './mcp-fs.js';
import type { McpResourcesService } from './mcp-resources.js';
import type { SecretsService } from './secrets.js';
import type { GitDirectorService } from './git-director.js';
import type { AgentTransfersService } from './agent-transfers.js';
import type { BoardService } from './board/index.js';
import type { Engine } from '../util/engine.js';

const TOOL_NAME_RE = /^[a-zA-Z0-9_-]+$/;

export type Capability = 'host' | 'operator';

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Set by the registry from `READ_ONLY_TOOLS`; Claude Code's plan mode depends on it. */
  annotations?: { readOnlyHint: true };
  /** Defaults to 'host' when omitted. */
  capability?: Capability;
}

export interface ToolDeps {
  feedback?: FeedbackService;
  hostSpawn?: HostSpawnService;
  schedules?: SchedulesService;
  taskMessaging?: AgentMessagingService;
  memories: McpMemoriesService;
  /**
   * Fleet-wide shared memory. Optional so callers that build a registry for a
   * narrower surface (tests, operator tooling) can leave it out; when omitted
   * the shared_memory_* tools are neither listed nor callable.
   */
  sharedMemories?: SharedMemoriesService;
  projects: HostProjectsService;
  skills: HostSkillsService;
  resources?: McpResourcesService;
  /**
   * Optional filesystem tools. When omitted, fs_* tools are not registered
   * (neither listed nor callable). Activated by setting MCP_FS_ROOT.
   */
  fs?: McpFsTools;
  /**
   * Fleet credential store. Optional like `sharedMemories`: when omitted the
   * secret_* tools are neither listed nor callable, so a registry built for a
   * narrower surface cannot hand out credentials by accident. Note the runtime
   * switch is separate — `secrets_module_enabled` gates what the service will
   * serve, while this only decides whether the tools exist at all.
   */
  secrets?: SecretsService;
  /** App keys agents ask for. Optional: when omitted the api_key_request* tools are neither listed nor callable. */
  apiKeyRequests?: ApiKeyRequestCalls;
  /**
   * Project board (card #3). Optional like `secrets`: when omitted the board
   * tools and the 1.0 adapters are neither listed nor callable. The `board_*`,
   * `question_*` and `inbox_*` tools are listed while `project_board_enabled`
   * and `projects_module_enabled` are on; the 1.0 adapters are always listed
   * and answer `project_board_disabled` (their list tool `status: "disabled"`).
   * `project_todo_*` works either way.
   */
  board?: BoardService;
  /** Counts calls of the 1.0 board tools and `project_todo_*` (design D7). */
  boardUsage?: LegacyToolUseCounter;
  /**
   * Git Director. Optional like `secrets`: when omitted the git_* tools are
   * neither listed nor callable. The runtime switch `git_director_enabled` is
   * separate and gates what the service will serve.
   */
  gitDirector?: GitDirectorService;
  /**
   * Agent file transfer. Optional like `secrets`: when omitted the transfer_*
   * tools are neither listed nor callable, so a registry built for a narrower
   * surface cannot move bytes around the fleet by accident. The runtime switch
   * is separate -- `transfers_module_enabled` gates what the service will
   * serve, while this only decides whether the tools exist at all.
   */
  transfers?: AgentTransfersService;
  workflows?: WorkflowsService;
  /** Slop jobs. Optional: when omitted the slop_job_* tools are neither listed nor callable. */
  slopJobs?: SlopJobsService;
  /**
   * Project changelog. Optional: when omitted the project_changelog_* tools are
   * neither listed nor callable; when present they are listed only while the
   * `project_changelog_enabled` switch is on, and handlers re-check it.
   */
  changelog?: ProjectChangelogService;
  /**
   * Plans (card #2). Optional: when omitted the plan_* tools are neither listed
   * nor callable. When present they are listed while `plans_enabled` is on, or
   * for a host whose agent address still holds a role in an open plan (drain).
   */
  plans?: PlansService;
  /**
   * The built-in browser. Optional: when omitted the browser_* tools are neither
   * listed nor callable. When present they are listed while `browser_enabled` is
   * on and the calling host may use it; every call checks both again.
   */
  browser?: BrowserService;
  /**
   * Phone calls to the operator. Optional: when omitted the call_* tools are neither
   * listed nor callable. When present they are listed while calls are on and there is
   * a phone to ring; every call checks both again.
   */
  calls?: CallService;
}

export type ToolResult =
  | { content: Array<{ type: 'text'; text: string }>; isError?: boolean }
  | Record<string, unknown>;

interface ToolEntry {
  definition: ToolDefinition;
  handler: ToolHandler;
  capability: Capability;
}

/**
 * How strictly arguments are checked against the advertised schemas. With
 * `enforceSchema` (env `MCP_SCHEMA_ENFORCE`) every keyword refuses; without it
 * only the checks that refused before the full validator existed do, and a
 * stricter violation is logged to `log` at warn level and the call goes ahead.
 */
export interface SchemaCheckOptions {
  enforceSchema?: boolean;
  log?: Pick<FastifyBaseLogger, 'warn'>;
}

/**
 * Violations already logged in this process, keyed by tool, field and keyword,
 * so a caller that repeats the same mistake on every call logs it once.
 */
const observedViolations = new Set<string>();

/** Forget which violations were logged; for tests that count warnings. */
export function forgetObservedSchemaViolations(): void {
  observedViolations.clear();
}

export class McpToolsRegistry {
  private entries: Map<string, ToolEntry>;

  constructor(private readonly deps: ToolDeps, private readonly schemaCheck: SchemaCheckOptions = {}) {
    this.entries = buildEntries(deps);
  }

  /** Re-read the switch on every discovery; a live admin toggle needs no restart. */
  async listAvailable(capability: Capability = 'host', host?: Pick<Host, 'id'>): Promise<ToolDefinition[]> {
    const enabled = await this.deps.feedback?.getEnabled().catch(() => false) ?? false;
    const slop = await this.deps.slopJobs?.getEnabled().catch(() => false) ?? false;
    const changelog = await this.deps.changelog?.getEnabled().catch(() => false) ?? false;
    const plans = host ? await this.deps.plans?.toolsVisible(host).catch(() => false) ?? false : false;
    const browser = host ? await this.deps.browser?.toolsVisible(host).catch(() => false) ?? false : false;
    const board = (await this.deps.board?.toolsVisible().catch(() => false)) ?? false;
    const calls = Boolean(host && this.deps.calls?.available());
    return this.list(capability).filter(
      (entry) =>
        (enabled || !entry.name.startsWith('feedback_')) &&
        (slop || !entry.name.startsWith('slop_job_')) &&
        (changelog || !entry.name.startsWith(PROJECT_CHANGELOG_TOOL_PREFIX)) &&
        (plans || !entry.name.startsWith(PLAN_TOOL_PREFIX)) &&
        (browser || !entry.name.startsWith(BROWSER_TOOL_PREFIX)) &&
        (calls || !entry.name.startsWith(CALL_TOOL_PREFIX)) &&
        (board || !BOARD_TOOL_NAMES.has(entry.name)),
    );
  }



  /**
   * Return tool definitions visible to the given capability. Operator-only
   * tools are filtered out for host callers. Defaults to 'host' so accidental
   * omission stays safe.
   */
  list(capability: Capability = 'host'): ToolDefinition[] {
    const out: ToolDefinition[] = [];
    for (const entry of this.entries.values()) {
      if (!canAccess(capability, entry.capability)) continue;
      out.push(entry.definition);
    }
    return out;
  }

  /**
   * Check whether `name` is callable at `capability`. Operator tools return
   * false for host callers (so the dispatcher can answer method-not-found
   * without leaking existence).
   */
  has(name: string, capability: Capability = 'host'): boolean {
    let normalized: string;
    try {
      normalized = this.normalizeName(name);
    } catch {
      return false;
    }
    const entry = this.entries.get(normalized);
    if (!entry) return false;
    return canAccess(capability, entry.capability);
  }

  async dispatch(name: string, args: unknown, host: Host, capability: Capability = 'host', engine: Engine | null = null, trace?: CallTrace): Promise<ToolResult> {
    const normalized = this.normalizeName(name);
    const entry = this.entries.get(normalized);
    if (!entry || !canAccess(capability, entry.capability)) {
      return wrapContent('Method not found: ' + name, true);
    }
    const schema = entry.definition.inputSchema;
    const argsObj = withoutAbsentNulls(schema, normalizeArgs(normalized, args));
    const check = checkArguments(schema, argsObj, {
      emptyStringField: normalized === 'project_file_upsert' && normalizeFileEncoding(argsObj['encoding']) === 'base64' ? 'content' : undefined,
      enforce: this.schemaCheck.enforceSchema === true,
    });
    if (check.refusal) {
      return wrapContent('Invalid params: ' + check.refusal, true);
    }
    for (const violation of check.observed) this.observe(normalized, violation);
    try {
      const result = await entry.handler(argsObj, host, engine);
      return wrapContent(result);
    } catch (err) {
      const error = callerError(err, { tool: normalized, hostId: host.id }, trace);
      return { ...wrapContent({ error }, true), structuredContent: { error } };
    }
  }

  /** Log a violation the schema check only observed, once per tool, field and keyword. Never the value. */
  private observe(tool: string, violation: SchemaViolation): void {
    const key = [tool, violation.field, violation.keyword].join('\u0000');
    if (observedViolations.has(key)) return;
    observedViolations.add(key);
    this.schemaCheck.log?.warn(
      { tool, field: violation.field, keyword: violation.keyword, valueType: violation.valueType },
      'MCP arguments miss the advertised schema; accepted because MCP_SCHEMA_ENFORCE is off',
    );
  }

  normalizeName(name: string): string {
    const normalized = String(name ?? '').trim();
    if (!normalized) throw new ValidationError('Tool name is required');
    if (!TOOL_NAME_RE.test(normalized)) throw new ValidationError('Tool name must match ' + String(TOOL_NAME_RE));
    return normalized;
  }
}

/** The request an MCP call belongs to: its id, and the log that names it. */
export interface CallTrace {
  requestId: string;
  log: Pick<FastifyBaseLogger, 'error'>;
}

/**
 * What a caller may read about a failed call. An error thrown for the caller
 * keeps its message and code. Any other is logged with the request id, and
 * the caller gets that id instead of the text, which can name tables, paths
 * or addresses.
 */
export function callerError(err: unknown, where: Record<string, unknown>, trace?: CallTrace): Record<string, unknown> {
  const known = toApiError(err);
  if (known === err || known.status < 500) return known.toJSON();
  trace?.log.error({ err, ...where, requestId: trace.requestId }, 'MCP call failed');
  return {
    ...known.toJSON(),
    message: `Internal server error${trace ? ` (request ${trace.requestId})` : ''}. The call may have taken effect; check before repeating it. An operator finds the cause in the API log.`,
    ...(trace ? { request_id: trace.requestId } : {}),
  };
}

function canAccess(caller: Capability, required: Capability): boolean {
  if (required === 'host') return true; // host tools are visible to operators too
  return caller === 'operator';
}


export function wrapContent(data: unknown, isError = false): ToolResult {
  if (
    data !== null &&
    typeof data === 'object' &&
    Array.isArray((data as { content?: unknown }).content)
  ) {
    const obj = data as Record<string, unknown>;
    if (!('isError' in obj)) obj['isError'] = isError;
    else if (isError) obj['isError'] = true;
    return obj as ToolResult;
  }
  const text = typeof data === 'string' ? data : safeStringify(data);
  return { isError, content: [{ type: 'text', text }] };
}

function safeStringify(data: unknown): string {
  try {
    return JSON.stringify(data ?? null);
  } catch {
    return '{}';
  }
}

function normalizeArgs(toolName: string, args: unknown): Record<string, unknown> {
  if (args && typeof args === 'object' && !Array.isArray(args)) return args as Record<string, unknown>;
  if (args === null || args === undefined) return {};
  const scalar = String(args);
  switch (toolName) {
    case 'memory_store':
      return { content: scalar };
    case 'memory_retrieve':
    case 'memory_delete':
      return { id: scalar };
    case 'memory_search':
    case 'shared_memory_search':
    case 'secret_search':
      return { query: scalar };
    case 'shared_memory_read':
    case 'shared_memory_delete':
    case 'secret_get':
    case 'secret_delete':
      return { slug: scalar };
    case 'shared_memory_list':
      // The only useful scalar for a listing is a slug prefix — a bare string
      // is far more likely to be "show me everything under ops." than a tag.
      return { prefix: scalar };
    case 'project_create':
    case 'project_detail':
    case 'project_bootstrap':
    case 'project_changes':
    case 'project_memory_list':
    case 'project_summary':
    case 'project_files':
    case 'project_notes':
    case 'project_feedback_list':
    case 'project_archive':
    case 'project_unarchive':
    case 'project_update':
      return { slug: scalar };
    case 'project_changelog_append':
    case 'project_changelog_list':
      return { slug: scalar };
    case 'project_changelog_search':
      // slug is optional here (omitted searches every project), so a bare
      // string is the query — "what did we decide about X".
      return { query: scalar };
    case 'project_memory_search':
      // Unlike memory_search, the scalar is the slug, not the query: query is
      // optional here, so `project_memory_search("myproject")` usefully lists
      // that project's memories.
      return { slug: scalar };
    case 'project_file_read':
      // Scalar form is ambiguous between slug-only and stored-name; default to slug.
      return { slug: scalar };
    case 'skill_retrieve':
    case 'skill_delete':
      return { slug: scalar };
    case 'git_register':
    case 'git_join':
    case 'git_release':
      return { worktree_path: scalar };
    case 'git_merge_status':
      return { request_id: scalar };
    case 'git_list':
      return { scope: scalar };
    default:
      return { value: scalar };
  }
}

function buildEntries(deps: ToolDeps): Map<string, ToolEntry> {
  // Insertion order is the tools/list order, so the modules run in the order
  // the tools have always been listed in.
  const inputs: RegistrationInput[] = [
    ...feedbackTools(deps),
    ...hostSpawnTools(deps),
    ...memoryTools(deps),
    ...sharedMemoryTools(deps),
    ...secretTools(deps),
    ...apiKeyRequestTools(deps),
    ...projectTools(deps),
    ...projectChangelogTools(deps),
    ...skillTools(deps),
    ...workflowTools(deps),
    ...resourceTools(deps),
    ...boardTools(deps),
    ...gitDirectorTools(deps),
    ...slopJobTools(deps),
    ...transferTools(deps),
    ...fsTools(deps),
    ...agentMessagingTools(deps),
    ...scheduleTools(deps),
    ...planTools(deps),
    ...browserTools(deps),
    ...callTools(deps),
  ];

  const entries = new Map<string, ToolEntry>();
  for (const input of inputs) {
    const capability: Capability = input.definition.capability ?? 'host';
    // Normalize: ensure capability is reflected in the definition we expose
    // so list() consumers don't need to re-derive it.
    const def: ToolDefinition = {
      ...input.definition,
      ...(isReadOnlyTool(input.definition.name) ? { annotations: { readOnlyHint: true as const } } : {}),
      capability,
    };
    entries.set(def.name, {
      definition: def,
      handler: input.handler,
      capability,
    });
  }
  return entries;
}
