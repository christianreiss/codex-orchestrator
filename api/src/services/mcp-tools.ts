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
import { feedbackTools } from './mcp-tools/feedback.js';
import { hostSpawnTools } from './mcp-tools/host-spawn.js';
import { memoryTools } from './mcp-tools/memories.js';
import { sharedMemoryTools } from './mcp-tools/shared-memories.js';
import { secretTools } from './mcp-tools/secrets.js';
import { projectTools } from './mcp-tools/projects.js';
import { projectChangelogTools } from './mcp-tools/project-changelog.js';
import { skillTools } from './mcp-tools/skills.js';
import { workflowTools } from './mcp-tools/workflows.js';
import { resourceTools } from './mcp-tools/resources.js';
import { projectBoardTools } from './mcp-tools/project-board.js';
import { gitDirectorTools } from './mcp-tools/git-director.js';
import { slopJobTools } from './mcp-tools/slop-jobs.js';
import { transferTools } from './mcp-tools/transfers.js';
import { fsTools } from './mcp-tools/fs.js';
import { agentMessagingTools } from './mcp-tools/agent-messaging.js';
import { scheduleTools } from './mcp-tools/schedules.js';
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
import type { ProjectBoardService } from './project-board.js';
import type { Engine } from '../util/engine.js';

const TOOL_NAME_RE = /^[a-zA-Z0-9_-]+$/;

export type Capability = 'host' | 'operator';

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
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
  /**
   * Project board. Optional like `secrets`: when omitted the board tools are
   * neither listed nor callable. The runtime switch `project_board_enabled` is
   * separate and gates what the service will serve. Note the `project_todo_*`
   * tools go on working either way — they are a view of the same cards, and
   * they predate the module.
   */
  board?: ProjectBoardService;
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
}

export type ToolResult =
  | { content: Array<{ type: 'text'; text: string }>; isError?: boolean }
  | Record<string, unknown>;

interface ToolEntry {
  definition: ToolDefinition;
  handler: ToolHandler;
  capability: Capability;
}

export class McpToolsRegistry {
  private entries: Map<string, ToolEntry>;

  constructor(private readonly deps: ToolDeps) {
    this.entries = buildEntries(deps);
  }

  /** Re-read the switch on every discovery; a live admin toggle needs no restart. */
  async listAvailable(capability: Capability = 'host'): Promise<ToolDefinition[]> {
    const enabled = await this.deps.feedback?.getEnabled().catch(() => false) ?? false;
    const slop = await this.deps.slopJobs?.getEnabled().catch(() => false) ?? false;
    const changelog = await this.deps.changelog?.getEnabled().catch(() => false) ?? false;
    return this.list(capability).filter(
      (entry) =>
        (enabled || !entry.name.startsWith('feedback_')) &&
        (slop || !entry.name.startsWith('slop_job_')) &&
        (changelog || !entry.name.startsWith(PROJECT_CHANGELOG_TOOL_PREFIX)),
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
    const argsObj = normalizeArgs(normalized, args);
    const validationError = validateAgainstSchema(
      entry.definition.inputSchema,
      argsObj,
      normalized === 'project_file_upsert' && normalizeFileEncoding(argsObj['encoding']) === 'base64' ? 'content' : undefined,
    );
    if (validationError) {
      return wrapContent('Invalid params: ' + validationError, true);
    }
    try {
      const result = await entry.handler(argsObj, host, engine);
      return wrapContent(result);
    } catch (err) {
      const error = callerError(err, { tool: normalized, hostId: host.id }, trace);
      return { ...wrapContent({ error }, true), structuredContent: { error } };
    }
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

/**
 * Minimal validation of `args` against a tool's declared JSON-schema-like
 * `inputSchema`: checks that every `required` property is present (and, for
 * `integer`/`number` properties, coercible to a finite number). Closed schemas
 * also reject undeclared fields and enforce their declared string types. This
 * is not a full JSON-schema implementation — just enough to turn
 * missing/malformed fields into a clear error instead of silently coercing
 * them in a handler. Returns a human-readable message, or null when `args`
 * satisfies the schema.
 */
function validateAgainstSchema(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
  emptyStringField?: string,
): string | null {
  const required = Array.isArray(schema['required']) ? (schema['required'] as unknown[]) : [];
  const properties =
    schema['properties'] && typeof schema['properties'] === 'object'
      ? (schema['properties'] as Record<string, { type?: unknown; enum?: unknown; minLength?: unknown }>)
      : {};
  // Missing-required is checked BEFORE undeclared-argument, and the order is
  // load-bearing. `normalizeArgs` turns a bare scalar it cannot place into
  // `{value: scalar}`, so on a closed schema the other order answers
  // `'value' is not allowed` — true, and useless. `'slug' is required` tells the
  // caller what to do.
  for (const key of required) {
    if (typeof key !== 'string') continue;
    const value = args[key];
    // An explicit `minLength: 0` marks a required string that may be empty
    // (for example, new_text can delete the selected memory text).
    const mayBeEmpty = value === '' && (properties[key]?.minLength === 0 || key === emptyStringField);
    if (value === undefined || value === null || (value === '' && !mayBeEmpty)) {
      return "'" + key + "' is required";
    }
    const propType = properties[key]?.type;
    if ((propType === 'integer' || propType === 'number') && !isFiniteNumeric(value)) {
      return "'" + key + "' must be a number";
    }
  }
  if (schema['additionalProperties'] === false) {
    for (const key of Object.keys(args)) {
      if (!Object.prototype.hasOwnProperty.call(properties, key)) {
        return "'" + key + "' is not allowed";
      }
    }
    for (const [key, property] of Object.entries(properties)) {
      const value = args[key];
      if (value === undefined) continue;
      if (property.type === 'string' && typeof value !== 'string') {
        return "'" + key + "' must be a string";
      }
      const enumError = enumViolation(key, property, value);
      if (enumError) return enumError;
    }
  }
  return null;
}

/**
 * Enforce a declared `enum`, which the validator previously ignored entirely:
 * `project_feedback_create.type`, the board `role` arguments and
 * `project_card_release.resolution` all declared one and none was ever checked,
 * so a bad value travelled to the service and came back as a vaguer error.
 *
 * Case-folded when every member is lowercase, because the services normalize
 * before they compare — `normalizeFeedbackPayload` lower-cases `type`, and
 * `normalizeProjectBoardRole` does the same for roles. A strict check here
 * would start rejecting `"Bug"` and `"Plan"`, which work today.
 */
function enumViolation(key: string, property: { enum?: unknown }, value: unknown): string | null {
  const allowed = property.enum;
  if (!Array.isArray(allowed) || allowed.length === 0) return null;
  const members = allowed.map((entry) => String(entry));
  const foldable = members.every((member) => member === member.toLowerCase());
  const candidate = typeof value === 'string' && foldable ? value.trim().toLowerCase() : value;
  if (members.some((member) => member === candidate)) return null;
  return "'" + key + "' must be one of: " + members.join(', ');
}

function isFiniteNumeric(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string' && value.trim() !== '') return Number.isFinite(Number(value));
  return false;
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
    ...projectTools(deps),
    ...projectChangelogTools(deps),
    ...skillTools(deps),
    ...workflowTools(deps),
    ...resourceTools(deps),
    ...projectBoardTools(deps),
    ...gitDirectorTools(deps),
    ...slopJobTools(deps),
    ...transferTools(deps),
    ...fsTools(deps),
    ...agentMessagingTools(deps),
    ...scheduleTools(deps),
  ];

  const entries = new Map<string, ToolEntry>();
  for (const input of inputs) {
    const capability: Capability = input.definition.capability ?? 'host';
    // Normalize: ensure capability is reflected in the definition we expose
    // so list() consumers don't need to re-derive it.
    const def: ToolDefinition =
      input.definition.capability === undefined
        ? { ...input.definition, capability }
        : input.definition;
    entries.set(def.name, {
      definition: def,
      handler: input.handler,
      capability,
    });
  }
  return entries;
}
