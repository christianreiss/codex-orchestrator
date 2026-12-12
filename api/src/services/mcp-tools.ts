import { z } from 'zod';
import {
  CHANGELOG_KINDS,
  PROJECT_CHANGELOG_TOOL_PREFIX,
  type ProjectChangelogService,
} from './project-changelog.js';
import { normalizeFileEncoding } from './project-file-encoding.js';
import type { SlopJobsService } from './slop-jobs.js';
import type { FastifyBaseLogger } from 'fastify';
import { ServiceUnavailableError, ValidationError } from '../http/errors.js';
import { toApiError } from '../http/plugins/envelope.js';
import type { HostSpawnService } from './host-spawn.js';
import type { WorkflowsService } from './workflows.js';
import type { FeedbackService } from './feedback.js';
import { FEEDBACK_TYPES, FEEDBACK_STATUSES, FEEDBACK_PRIORITIES, feedbackUpdateSchema } from './feedback-contract.js';
import { versionStates, reviewStates, deliveryStates } from './feedback/contract.js';
import type { AgentMessagingService } from './agent-messaging.js';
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
import { MEMORY_MAX_CONTENT } from './memory-validation.js';
import type { SharedMemoriesService } from './shared-memories.js';
import type { HostProjectsService } from './host-projects.js';
import type { HostSkillsService } from './host-skills.js';
import type { McpFsTools } from './mcp-fs.js';
import type { McpResourcesService } from './mcp-resources.js';
import type { SecretListing, SecretsService } from './secrets.js';
import { parseSecretScope } from './secret-scope.js';
import type { GitDirectorService } from './git-director.js';
import type { AgentTransfersService } from './agent-transfers.js';
import type { ProjectBoardService } from './project-board.js';
import { PROJECT_BOARD_ROLES } from './project-board-roles.js';
import { ENGINE_CODEX, type Engine } from '../util/engine.js';
import { PROJECT_FEEDBACK_STATUSES, PROJECT_FEEDBACK_TYPES } from './project-feedback-types.js';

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

type ToolHandler = (args: Record<string, unknown>, host: Host, engine?: Engine | null) => Promise<unknown>;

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

function secretCapabilities(enabled: boolean): Record<string, boolean> {
  return {
    list: enabled,
    search: enabled,
    get: enabled,
    create: enabled,
    rotate_owned: enabled,
    delete_owned: enabled,
    mutate_operator_owned: false,
    mutate_other_host_owned: false,
  };
}

/**
 * Mirrors `secretCapabilities`: an agent must be able to tell "the Director is
 * off" from "the Director is on and nobody has registered yet" without guessing
 * from an empty list.
 */
function gitDirectorCapabilities(enabled: boolean): Record<string, boolean> {
  return {
    register: enabled,
    list: enabled,
    join: enabled,
    merge_request: enabled,
    merge_status: enabled,
    release: enabled,
    enforce_merges: false,
  };
}

/**
 * Same contract as `gitDirectorCapabilities`. `list` stays true when the module
 * is off because that tool is the probe: it has to answer "disabled" rather
 * than fail, or an agent cannot tell a switched-off pool from an empty one.
 */
function transferCapabilities(enabled: boolean): Record<string, boolean> {
  return {
    list: true,
    put: enabled,
    get: enabled,
    info: enabled,
    delete: enabled,
    chunked: enabled,
    /** No addressing: anyone who knows an id can fetch it. */
    private_to_recipient: false,
  };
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
const COMPACT_SKILL_FIELDS = ['slug', 'display_name', 'sha256', 'allow_implicit_invocation', 'uri'] as const;

/**
 * Optional `limit` / `offset` of a listing tool. Returns null when neither is
 * given, so the caller keeps its unpaged answer byte for byte.
 */
function readPageArgs(args: Record<string, unknown>): { limit: number | null; offset: number } | null {
  const rawLimit = args['limit'];
  const rawOffset = args['offset'];
  if (rawLimit === undefined && rawOffset === undefined) return null;
  if (rawLimit !== undefined && rawLimit !== null && (!Number.isSafeInteger(rawLimit) || (rawLimit as number) < 1)) {
    throw new ValidationError("'limit' must be a positive integer", { param: 'limit' });
  }
  if (rawOffset !== undefined && rawOffset !== null && (!Number.isSafeInteger(rawOffset) || (rawOffset as number) < 0)) {
    throw new ValidationError("'offset' must be a non-negative integer", { param: 'offset' });
  }
  const limit = typeof rawLimit === 'number' ? rawLimit : null;
  const offset = typeof rawOffset === 'number' ? rawOffset : 0;
  return { limit, offset };
}

function pageOf<T>(items: T[], page: { limit: number | null; offset: number }): { items: T[]; total: number; next_offset: number | null } {
  const end = page.limit === null ? items.length : page.offset + page.limit;
  return { items: items.slice(page.offset, end), total: items.length, next_offset: end < items.length ? end : null };
}

/**
 * `skill_list` narrowing, applied to the whole listing (stored and managed
 * Skills alike) so both are filtered the same way. With neither argument the
 * listing is returned untouched, byte for byte.
 */
function narrowSkillListing<T extends { skills: Record<string, unknown>[] }>(
  listing: T,
  args: Record<string, unknown>,
): T {
  const rawQuery = args['query'];
  const rawCompact = args['compact'];
  if (rawQuery !== undefined && rawQuery !== null && typeof rawQuery !== 'string') {
    throw new ValidationError("'query' must be a string", { param: 'query' });
  }
  if (rawCompact !== undefined && rawCompact !== null && typeof rawCompact !== 'boolean') {
    throw new ValidationError("'compact' must be a boolean", { param: 'compact' });
  }
  const query = typeof rawQuery === 'string' ? rawQuery.trim().toLowerCase() : '';
  const compact = rawCompact === true;
  const page = readPageArgs(args);
  if (!query && !compact && !page) return listing;
  let skills = listing.skills;
  if (query) {
    skills = skills.filter((skill) =>
      ['slug', 'display_name', 'description'].some((field) => {
        const value = skill[field];
        return typeof value === 'string' && value.toLowerCase().includes(query);
      }),
    );
  }
  if (compact) {
    skills = skills.map((skill) =>
      Object.fromEntries(COMPACT_SKILL_FIELDS.filter((field) => field in skill).map((field) => [field, skill[field]])),
    );
  }
  if (page) {
    const paged = pageOf(skills, page);
    return { ...listing, skills: paged.items, total: paged.total, next_offset: paged.next_offset };
  }
  return { ...listing, skills };
}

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

interface RegistrationInput {
  definition: ToolDefinition;
  handler: ToolHandler;
}

function buildEntries(deps: ToolDeps): Map<string, ToolEntry> {
  const inputs: RegistrationInput[] = [];
  if (deps.feedback) {
    const feedbackUpdateInputSchema = z.toJSONSchema(feedbackUpdateSchema, { io: 'input' });
    delete feedbackUpdateInputSchema.$schema;
    const service = deps.feedback;
    const string = { type: 'string' };
    const id = { type: 'string', format: 'uuid' };
    const filters = {
      status: { type: 'string', enum: [...FEEDBACK_STATUSES] },
      type: { type: 'string', enum: [...FEEDBACK_TYPES] },
      priority: { type: 'string', enum: [...FEEDBACK_PRIORITIES] },
      component: string,
      version_state: { type: 'string', enum: [...versionStates] },
      review_state: { type: 'string', enum: [...reviewStates] },
      delivery_state: { type: 'string', enum: [...deliveryStates] },
    };
    inputs.push({
      definition: {
        name: 'feedback_submit',
        description: 'Report a bug, missing feature or feedback about the orchestrator itself: server, API, console, cxx wrappers (cdx/clx/cgx/ckx), fleet MCP tools, runner, communicator/receivers or fleet-served guidance. Not for other projects, their Skills, hosts or services, or upstream tools (Codex/Claude/Grok/Kimi CLIs, BrowserOS, local hooks): use project_feedback_create or your report to the user. Search feedback_list first. Use a stable UUID client_request_id on retries. Include reproduction and evidence when available; reporting never authorizes code execution. A scope_hint in the receipt flags a draft that looks out of scope; nothing is rejected.',
        inputSchema: { type: 'object', additionalProperties: false,
          required: ['client_request_id', 'type', 'title', 'description'], properties: {
            client_request_id: id, type: filters.type, title: string, description: string,
            component: string, priority: filters.priority, reproduction: string, expected: string,
            actual: string, versions: string, agent_uuid: id,
            retest: { type: 'object', additionalProperties: false, required: ['endpoint', 'pointer', 'equals'], properties: {
              endpoint: { type: 'string', enum: ['health', 'versions'] }, pointer: string,
              equals: { type: ['string', 'number', 'boolean', 'null'] },
            } },
          } },
      },
      handler: (args, host, engine) => service.submit(args, { host_id: host.id, engine: engine ?? ENGINE_CODEX }),
    });
    inputs.push({
      definition: { name: 'feedback_preflight',
        description: 'Read installed Orchestrator build identity and search open/closed upstream GitHub issues. This does not publish or pass the server gate. Send only a sanitized title and component. Orchestrator scope only, as for feedback_submit; scope_hint flags a draft that looks out of scope and points to project_feedback_create or your report to the user. Nothing is rejected.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['title'], properties: { title: string, component: string } } },
      handler: (args, host, engine) => service.preflight(args, { host_id: host.id, engine: engine ?? ENGINE_CODEX }),
    });
    inputs.push({
      definition: { name: 'feedback_recheck',
        description: 'Queue a server-side User feedback review or reconcile an uncertain GitHub publication. Read feedback_get and use its current version; this never blindly republishes.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'expected_version'], properties: { id, expected_version: { type: 'integer', minimum: 1 } } } },
      handler: (args, host, engine) => service.recheck(args, { host_id: host.id, engine: engine ?? ENGINE_CODEX }),
    });
    inputs.push({
      definition: {
        name: 'feedback_list',
        description: 'Search the central orchestrator inbox and find open work. Returns bounded summaries in priority order; use feedback_get for the original report and history.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {
          ...filters, query: string, limit: { type: 'integer', minimum: 1, maximum: 100 }, offset: { type: 'integer', minimum: 0 },
        } },
      },
      handler: (args, host, engine) => service.list(args, { host_id: host.id, engine: engine ?? ENGINE_CODEX }),
    });
    inputs.push({
      definition: {
        name: 'feedback_get', description: 'Read an orchestrator report, original evidence, claim owner, current version and append-only history.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id } },
      },
      handler: (args, host, engine) => service.get(args['id'], { host_id: host.id, engine: engine ?? ENGINE_CODEX }),
    });
    inputs.push({
      definition: {
        name: 'feedback_claim',
        description: 'Exclusively acquire, renew or release a feedback item for 30 minutes. Acquire requires a stable UUID client_request_id: retries return the same live token. Keep the returned claim_token for renew, release and updates; never include it in notes. Use a new request ID after expiry/release.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: {
          id, action: { type: 'string', enum: ['acquire', 'renew', 'release'] },
          client_request_id: id, claim_token: id, agent_uuid: id, reason: string,
        } },
      },
      handler: (args, host, engine) => service.claim(args, { host_id: host.id, engine: engine ?? ENGINE_CODEX }),
    });
    inputs.push({
      definition: {
        name: 'feedback_update',
        description: 'Append evidence or triage a report using expected_version from feedback_get. A live claim_token is required to finish work. resolved requires resolution, fix_ref and verification; blocked/dismissed require reason; duplicate requires duplicate_of. Deployment is separate and deployed requires deployment_ref. A version conflict requires rereading, never blind retry.',
        inputSchema: feedbackUpdateInputSchema,
      },
      handler: (args, host, engine) => service.update(args, { host_id: host.id, engine: engine ?? ENGINE_CODEX }),
    });
  }

  if (deps.hostSpawn) {
    const service = deps.hostSpawn;
    inputs.push({ definition: {
      name: 'host_spawn_prepare',
      description: 'Register a NEW system and return one-time setup material for installation over SSH by the calling agent. Requires System Spawn enabled and an active VIP source host. Never rotates existing hosts or starts an agent. Keep client_message_id for retries. Optional secret_scope limits which fleet secrets the new host may list, read, store and delete: exact slugs or a prefix ending in * (tower.*); [] allows none; omitted leaves it unrestricted unless this host is itself scoped, whose scope it then inherits and may not exceed.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {
        fqdn: { type: 'string' }, engines: { type: 'array', minItems: 1, items: { type: 'string', enum: ['codex', 'claude', 'grok', 'kimi'] } },
        secure: { type: 'boolean', default: true }, client_message_id: { type: 'string' },
        daemon: { type: 'object', properties: { mode: { type: 'string', enum: ['none', 'permanent', 'timed'] }, username: { type: 'string' }, default_cwd: { type: 'string' }, duration_minutes: { type: 'integer', minimum: 1, maximum: 10080 } }, required: ['mode'] },
        secret_scope: { type: ['array', 'null'], items: { type: 'string' }, maxItems: 100 },
      }, required: ['fqdn', 'engines', 'client_message_id'] },
    }, handler: (args, host) => service.prepare(args, host.id) });
    inputs.push({ definition: {
      name: 'host_spawn_status',
      description: 'Read your system provisioning status and setup material. Installer download is not installation proof. To renew a consumed or expired installer set renew_installer and supply a stable client_message_id. Requires System Spawn enabled and an active VIP source host.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {
        operation_id: { type: 'string' }, renew_installer: { type: 'boolean' }, client_message_id: { type: 'string' },
      }, required: ['operation_id'] },
    }, handler: (args, host) => service.status(args, host.id) });
  }

  // Host-capability tools (memory_*, project_*, skill_*).
  inputs.push({
    definition: {
      name: 'memory_store',
      description:
        'Store HOST-LOCAL scratch memory on this machine only. Not visible to any other host and cannot be listed, so nobody else can discover it. For anything another agent or host should see, use shared_memory_write instead.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          content: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          metadata: { type: 'object' },
        },
        required: ['content'],
      },
    },
    handler: async (args, host, engine) => deps.memories.store(args, host, engine ?? null),
  });
  inputs.push({
    definition: {
      name: 'memory_retrieve',
      description: 'Retrieve a host-local scratch memory by exact id. Only sees memories written on THIS host.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    },
    handler: async (args, host) => deps.memories.retrieve(args, host),
  });
  inputs.push({
    definition: {
      name: 'memory_search',
      description:
        'Search HOST-LOCAL scratch memories written on this machine only. This is NOT the place to look things up about the fleet, other hosts, or past decisions — use shared_memory_search for that.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          limit: { type: 'integer' },
        },
        required: ['query'],
      },
    },
    handler: async (args, host) => deps.memories.search(args, host),
  });
  inputs.push({
    definition: {
      name: 'memory_delete',
      description: 'Delete a host-local scratch memory by id (soft delete).',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    },
    handler: async (args, host) => deps.memories.delete(args, host),
  });
  // Fleet-wide shared memory. Unlike memory_* (host-scoped) and project_memory_*
  // (project-scoped), these documents are visible to every host and both
  // engines. `shared_memory_list` is the discovery entry point — it needs no
  // query, so a fresh agent can see what the fleet knows before guessing search
  // terms.
  if (deps.sharedMemories) {
    const shared = deps.sharedMemories;
    inputs.push({
      definition: {
        name: 'shared_memory_list',
        description:
          'THE place to look up what this fleet knows: hosts, conventions, runbooks, past decisions. Lists every shared document — no query or arguments needed, so call it first when you are asked about something you do not already know, BEFORE searching the filesystem. Returns slug, title, summary, tags, size and a preview. Visible from every host and every engine, unlike memory_*.',
        inputSchema: {
          type: 'object',
          properties: {
            tags: { type: 'array', items: { type: 'string' } },
            prefix: { type: 'string' },
            limit: { type: 'integer' },
            offset: { type: 'integer' },
            include_content: { type: 'boolean' },
          },
        },
      },
      handler: async (args, host) => shared.list(args, host),
    });
    inputs.push({
      definition: {
        name: 'shared_memory_search',
        description:
          'Search everything this fleet has written down — runbooks, host facts, architecture notes, past decisions — across every host. Use this, not memory_search, to look something up. Returns ranked passages with their heading and chunk number; pass mode="documents" for one entry per document. If it returns nothing, try shared_memory_list to see what exists.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            mode: { type: 'string', enum: ['chunks', 'documents'] },
            limit: { type: 'integer' },
          },
          required: ['query'],
        },
      },
      handler: async (args, host) => shared.search(args, host),
    });
    inputs.push({
      definition: {
        name: 'shared_memory_read',
        description:
          'Read a shared memory document by slug, after finding it with shared_memory_list or shared_memory_search. Returns a bounded window (max_chars, default 32000). For inspection, use chunk/from_chunk/to_chunk as needed. Before a whole-document replacement, start at offset 0 without chunk selectors, follow next_offset until truncated is false, and require the same memory.sha256 on every window.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            chunk: { type: 'integer' },
            from_chunk: { type: 'integer' },
            to_chunk: { type: 'integer' },
            offset: { type: 'integer' },
            max_chars: { type: 'integer' },
          },
          required: ['slug'],
        },
      },
      handler: async (args, host) => shared.read(args, host),
    });
    inputs.push({
      definition: {
        name: 'shared_memory_write',
        description:
          'Record something the whole fleet should know, in a document every host and all four engines can find. Use this instead of writing a local notes file. Writing an EXISTING slug replaces its ENTIRE body. Never replace from a search excerpt, preview, chunk, or partial read. First reconstruct the complete body with shared_memory_read from offset 0 through every next_offset, require one stable memory.sha256, preserve unaffected content, and pass that digest as expected_sha256. On conflict or a changed page digest, restart the full read and reapply the correction. To add new material to an accurate document, prefer shared_memory_append. Search before creating a near-duplicate slug. Up to 1 MiB.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            content: { type: 'string' },
            title: { type: 'string' },
            summary: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            metadata: { type: 'object' },
            expected_sha256: { type: 'string' },
          },
          required: ['slug', 'content'],
        },
      },
      handler: async (args, host, engine) => shared.write(args, host, engine ?? null),
    });
    inputs.push({
      definition: {
        name: 'shared_memory_replace',
        description:
          'Correct one fact in a shared memory document, or change its title, summary or tags, without re-sending its body. Replaces exactly one occurrence of old_text with new_text (may be empty to delete the text) on the server. Fails when old_text occurs zero times or more than once, so include enough surrounding text to be unique. old_text and new_text go together; leave both out to change only labels. Optional title, summary and tags replace those labels in the same revision (tags replace the whole list, [] clears it; an empty title or summary is ignored); labels you leave out and metadata are kept. Pass at least the text pair or one label. expected_sha256 is required: pass the memory.sha256 from shared_memory_read; a changed body is a conflict, so re-read and retry. The digest covers the body only, so a label-only change keeps memory.sha256 and does not detect another label change. Same size limit and revision history as shared_memory_write. For a larger rewrite use shared_memory_write; to add material use shared_memory_append.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            old_text: { type: 'string' },
            new_text: { type: 'string', minLength: 0 },
            title: { type: 'string' },
            summary: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            expected_sha256: { type: 'string' },
          },
          required: ['slug', 'expected_sha256'],
        },
      },
      handler: async (args, host, engine) => shared.replace(args, host, engine ?? null),
    });
    inputs.push({
      definition: {
        name: 'shared_memory_append',
        description:
          'Append to a shared memory document, creating it when absent. Safe for concurrent writers, unlike read-modify-write with shared_memory_write.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            content: { type: 'string' },
            heading: { type: 'string' },
            separator: { type: 'string' },
            title: { type: 'string' },
            summary: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            metadata: { type: 'object' },
          },
          required: ['slug', 'content'],
        },
      },
      handler: async (args, host, engine) => shared.append(args, host, engine ?? null),
    });
    inputs.push({
      definition: {
        name: 'shared_memory_delete',
        description:
          'Retire a shared memory document only when the whole record is invalid, superseded, or replaced by another record — not merely because one fact inside it is stale. Deleting is part of curating the corpus: a document that states something untrue is worse than no document, because the next agent cannot tell it is stale. Soft delete — the slug stays reserved and a later write revives it, so this is recoverable.',
        inputSchema: {
          type: 'object',
          properties: { slug: { type: 'string' } },
          required: ['slug'],
        },
      },
      handler: async (args, host, engine) => shared.delete(args, host, engine ?? null),
    });
  }
  // Fleet credential store. Available to any enrolled host agent, because an
  // agent that cannot reach its credentials falls back to
  // scraping them off the filesystem or pestering the operator — which is the
  // failure mode this store exists to remove. Nothing here writes to disk, so
  // revocation takes effect on the next call.
  if (deps.secrets) {
    const store = deps.secrets;
    inputs.push({
      definition: {
        name: 'secret_list',
        description:
          'THE fleet credential store and its read-only capability probe. Call this FIRST whenever a task needs a credential OR asks whether the store is available or can save secrets. Never infer absence from a partial or deferred client tool list. Returns live status, capabilities, and metadata for visible secrets — never values. Optional `query` (every word must match slug, name, description or tags), `limit` and `offset` page the secrets and add `total` and `next_offset` (null on the last page); `compact: true` returns only slug, name and owned_by_you per secret. Status and capabilities are always returned. No arguments returns everything. status=available means secret_store can create a new slug and rotate only credentials owned by this host; secret_delete has the same ownership limit. status=disabled means those operations are unavailable. A `scope` array appears only when an operator restricted this host to some secrets: anything outside it is hidden here and refused by secret_get, secret_store and secret_delete. Pick a matching slug, then call secret_get. Values are never written to this machine.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            limit: { type: 'integer', minimum: 1 },
            offset: { type: 'integer', minimum: 0 },
            compact: { type: 'boolean' },
          },
        },
      },
      handler: async (args, host) => {
        const rawQuery = args['query'];
        const rawCompact = args['compact'];
        if (rawQuery !== undefined && rawQuery !== null && typeof rawQuery !== 'string') {
          throw new ValidationError("'query' must be a string", { param: 'query' });
        }
        if (rawCompact !== undefined && rawCompact !== null && typeof rawCompact !== 'boolean') {
          throw new ValidationError("'compact' must be a boolean", { param: 'compact' });
        }
        const page = readPageArgs(args);
        const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
        const enabled = await store.getEnabled();
        let secrets: SecretListing[] = [];
        if (enabled) {
          secrets = query
            ? await store.searchForHost(query, host.id, Number.MAX_SAFE_INTEGER, host.secretScope)
            : await store.listForHost(host.id, host.secretScope);
        }
        const out: Record<string, unknown> = {
          status: enabled ? 'available' : 'disabled',
          capabilities: secretCapabilities(enabled),
        };
        // Only a restricted host gets the key, so an agent can tell "outside
        // my scope" from "the fleet has no such credential".
        const scope = parseSecretScope(host.secretScope);
        if (scope !== null) out['scope'] = scope;
        let shown: SecretListing[] = secrets;
        if (page) {
          const paged = pageOf(secrets, page);
          shown = paged.items;
          out['total'] = paged.total;
          out['next_offset'] = paged.next_offset;
        }
        out['secrets'] =
          rawCompact === true
            ? shown.map((row) => ({ slug: row.slug, name: row.name, owned_by_you: row.owned_by_you }))
            : shown;
        return out;
      },
    });
    inputs.push({
      definition: {
        name: 'secret_search',
        description:
          'Find a fleet credential by what it is for, when you do not already know its slug — "github", "bookstack token", "production database", "checkmk". Each query word must match somewhere in slug, name, description or tags. Returns the same metadata as secret_list and NEVER a value, ranked by matching field count then slug. Omit query to list by slug instead. Optional limit is a positive safe integer (default 50), applied after matching and ranking. Use this rather than guessing a slug, and follow up with secret_get on the one you picked. If it finds nothing, retry with fewer or broader words (every word must match), or call secret_list (query/limit/offset/compact page it) to see everything the fleet holds before concluding the credential does not exist.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            limit: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER, default: 50 },
          },
          // `query` is deliberately not required: validateAgainstSchema rejects
          // an empty string, and a search surface that cannot enumerate forces
          // callers to guess. Omitting it degrades to a listing.
        },
      },
      handler: async (args, host) => {
        const enabled = await store.getEnabled();
        return {
          status: enabled ? 'available' : 'disabled',
          capabilities: secretCapabilities(enabled),
          secrets: enabled
            ? await store.searchForHost(
                String(args['query'] ?? ''),
                host.id,
                args['limit'] as number | undefined,
                host.secretScope,
              )
            : [],
        };
      },
    });
    inputs.push({
      definition: {
        name: 'secret_get',
        description:
          'Fetch the plaintext of one fleet credential by slug, after finding it with secret_list or secret_search. When a local command only needs the value in its environment, do not call this: run the shell command `cxx secret exec --env NAME=SLUG [--env NAME=SLUG]... -- COMMAND [ARGS...]` instead (cxx 0.9.220+; also cdx/clx/cgx/ckx), which reads the secret with the same audit and replaces itself with COMMAND, so the value never enters your context. Use it only for the task-authorized operation you are making now. Prefer a tool-native secret parameter; otherwise use stdin, an inherited file descriptor, or a process-scoped environment variable. When the task explicitly requires a credential in a configuration, file, log, or response, use the requested destination and avoid unnecessary copies. Do not enable shell tracing; sanitize diagnostic subprocess output and unset process-scoped variables immediately. Do not cache it: revocation is instant, so call this again if needed later. Every call is recorded in the fleet MCP audit log against this host and slug, whether or not it succeeds.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { slug: { type: 'string' } },
          required: ['slug'],
        },
      },
      handler: async (args, host, engine) =>
        store.getForHost(String(args['slug'] ?? ''), host, engine ?? ENGINE_CODEX),
    });
    inputs.push({
      definition: {
        name: 'secret_store',
        description:
          'Save a credential of your own into the fleet store, or rotate one you already saved. Use this instead of writing a token into a config file, a .env, a memory, or a note — this is the only place a credential belongs. Creating: pass slug, name, value, and a description saying what the credential opens and when to reach for it, because that description is all any agent (including you, later) has to go on. Rotating: pass the same slug with the new value; everything else you omit is left alone, and the response says whether the value actually changed. You may only change secrets this host created. A slug an operator created, or one another host owns, is refused — read those with secret_get and ask an operator to change them. Slugs are permanent: pick a descriptive one, because renaming means deleting and recreating, which breaks every agent that learned the old name. ' +
          'To save a key file or a command\'s output without the value ever entering your context, run the shell command `cxx secret store SLUG --file PATH` or `<command> | cxx secret store SLUG --stdin` instead (cxx 0.9.210+; also cdx/clx/cgx/ckx; optional --name, --description, --tag): it calls this tool for you and prints only the slug, the status and the byte count.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            slug: { type: 'string' },
            name: { type: 'string' },
            value: { type: 'string' },
            description: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
          },
          required: ['slug', 'value'],
        },
      },
      handler: async (args, host, engine) =>
        store.storeForHost(
          {
            slug: String(args['slug'] ?? ''),
            // An omitted name stays empty here: creation falls back to the slug,
            // rotation keeps the stored name, as the description promises.
            name: args['name'] === undefined ? '' : String(args['name']),
            value: String(args['value'] ?? ''),
            description: args['description'] === undefined ? undefined : String(args['description']),
            tags: Array.isArray(args['tags']) ? (args['tags'] as string[]) : undefined,
          },
          host,
          engine ?? ENGINE_CODEX,
        ),
    });
    inputs.push({
      definition: {
        name: 'secret_delete',
        description:
          'Retire a credential this host created, by slug. Revocation is immediate: nothing is cached on any machine, so the next secret_get for it fails everywhere at once. Use this when a credential is rotated away upstream, or when the thing it opened is gone. You may only delete secrets this host created — operator-created ones and other hosts’ are refused. The slug stays reserved and secret_store can revive it later with a fresh value.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { slug: { type: 'string' } },
          required: ['slug'],
        },
      },
      handler: async (args, host, engine) =>
        store.deleteForHost(String(args['slug'] ?? ''), host, engine ?? ENGINE_CODEX),
    });
  }
  inputs.push({
    definition: {
      name: 'project_list',
      description:
        'List shared projects available to this host. Archived projects are left out unless include_archived is set. Each record is compact (slug, title, name, description, seq and timestamps, plus about_bytes); the full `about` document is left out because one project can hold tens of kilobytes. Read it with project_summary, or pass include_about to embed it here.',
      inputSchema: {
        type: 'object',
        properties: { include_archived: { type: 'boolean' }, include_about: { type: 'boolean' } },
        additionalProperties: false,
      },
    },
    handler: async (args, host) =>
      deps.projects.listProjects(host, { ...args, include_about: args['include_about'] ?? false }),
  });
  inputs.push({
    definition: {
      name: 'project_bootstrap',
      description:
        'Read shared project bootstrap context. Inlines whole file bodies and can be very large — prefer project_summary.',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.bootstrap(String(args['slug'] ?? ''), host),
  });
  inputs.push({
    definition: {
      name: 'project_summary',
      description:
        'Read a project: what it is, what it holds, what is open on its board, and what you hold. File metadata only, note and event previews only — this is the call to make first, and the one that stays cheap on a project with real artifacts.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          worktree_path: { type: 'string' },
          username: { type: 'string' },
          engine: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.summary(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_files',
      description:
        'List a project\'s files as metadata only (stored_name, size_bytes, mime_type, sha256). Read one body with project_file_read.',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.listFileSummaries(String(args['slug'] ?? ''), host),
  });
  inputs.push({
    definition: {
      name: 'project_notes',
      description: 'List a project\'s notes',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.listNotes(String(args['slug'] ?? ''), host),
  });
  inputs.push({
    definition: {
      name: 'project_feedback_list',
      description: 'List a project\'s feedback items',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.listFeedback(String(args['slug'] ?? ''), host),
  });
  inputs.push({
    definition: {
      name: 'project_detail',
      description:
        'Read full shared project state, including every file body. Can be very large — prefer project_summary.',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.projectDetail(String(args['slug'] ?? ''), host),
  });
  inputs.push({
    definition: {
      name: 'project_changes',
      description:
        'List project changes since a sequence number. Pass payloads:"preview" to trim note and card bodies to a preview.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          since: { type: 'integer' },
          // The bootstrap doctrine says "changes since the stored latest_seq",
          // which reads as `since_seq` often enough that agents passed it — and
          // got the whole log back, because an undeclared argument was simply
          // dropped. Accepting it is cheaper than being right about the name.
          since_seq: { type: 'integer' },
          payloads: { type: 'string', enum: ['full', 'preview'] },
        },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) =>
      deps.projects.listChanges(
        String(args['slug'] ?? ''),
        Number(args['since'] ?? args['since_seq'] ?? 0),
        host,
        args,
      ),
  });
  inputs.push({
    definition: {
      name: 'project_create',
      description:
        'Create a shared project. board_template picks the lane set — "software" (plan/code/review/verify, the default) or "migration" (discovery/plan/cutover/verify).',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          about: { type: 'object' },
          roster_markdown: { type: 'string' },
          board_template: { type: 'string' },
          project: { type: 'string' },
          agents_markdown: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.createProject(args, host),
  });
  inputs.push({
    definition: {
      name: 'project_update',
      description:
        "Update a project's about block or roster. About is merged into what is there by default, so bumping status or last_verified does not mean restating the whole object; pass replace:true to overwrite it wholesale.",
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          about: { type: 'object' },
          replace: { type: 'boolean' },
          roster_markdown: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.updateProject(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_archive',
      description:
        'Close a project. It drops out of project_list and the resource catalogue but stays readable and writable by slug, and project_unarchive reopens it. Use this when work is finished; project deletion is an operator action in the console.',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' }, reason: { type: 'string' } },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.archiveProject(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_unarchive',
      description: 'Reopen an archived project',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.unarchiveProject(String(args['slug'] ?? ''), host),
  });
  inputs.push({
    definition: {
      name: 'project_note_delete',
      description: 'Delete a project note by numeric id',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' }, id: { type: 'integer' } },
        additionalProperties: false,
        required: ['slug', 'id'],
      },
    },
    handler: async (args, host) =>
      deps.projects.deleteNote(String(args['slug'] ?? ''), Number(args['id']), host),
  });
  inputs.push({
    definition: {
      name: 'project_feedback_update',
      description:
        'Triage a feedback item: move its status through open, acknowledged, resolved or dismissed, or correct its type, title or body.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          id: { type: 'integer' },
          status: { type: 'string', enum: [...PROJECT_FEEDBACK_STATUSES] },
          type: { type: 'string', enum: [...PROJECT_FEEDBACK_TYPES] },
          title: { type: 'string' },
          body: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'id'],
      },
    },
    handler: async (args, host) =>
      deps.projects.updateFeedback(String(args['slug'] ?? ''), Number(args['id']), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_note_upsert',
      description: 'Create or update a project note (update when id is provided, create otherwise)',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          id: { type: 'integer' },
          header: { type: 'string' },
          body: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'header', 'body'],
      },
    },
    handler: async (args, host) => {
      const idRaw = args['id'];
      const noteId =
        idRaw === null || idRaw === undefined || idRaw === '' ? null : Number(idRaw);
      return deps.projects.upsertNote(String(args['slug'] ?? ''), noteId, args, host);
    },
  });
  inputs.push({
    definition: {
      name: 'project_todo_create',
      description: 'Create a project todo item',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          title: { type: 'string' },
          detail: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'title'],
      },
    },
    handler: async (args, host) => deps.projects.createTodo(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_todo_update',
      description: 'Update an existing project todo (title/detail)',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          id: { type: 'integer' },
          title: { type: 'string' },
          detail: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'id', 'title'],
      },
    },
    handler: async (args, host) =>
      deps.projects.updateTodo(String(args['slug'] ?? ''), Number(args['id']), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_todo_done',
      description: 'Mark a project todo as done',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          id: { type: 'integer' },
        },
        additionalProperties: false,
        required: ['slug', 'id'],
      },
    },
    handler: async (args, host) =>
      deps.projects.setTodoDone(String(args['slug'] ?? ''), Number(args['id']), true, host),
  });
  inputs.push({
    definition: {
      name: 'project_todo_undone',
      description: 'Reopen a project todo (clear the done flag)',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          id: { type: 'integer' },
        },
        additionalProperties: false,
        required: ['slug', 'id'],
      },
    },
    handler: async (args, host) =>
      deps.projects.setTodoDone(String(args['slug'] ?? ''), Number(args['id']), false, host),
  });
  inputs.push({
    definition: {
      name: 'project_feedback_create',
      description: 'Create a project feedback entry for later triage',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          type: { type: 'string', enum: PROJECT_FEEDBACK_TYPES },
          title: { type: 'string' },
          body: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'type', 'title', 'body'],
      },
    },
    handler: async (args, host) => deps.projects.createFeedback(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_file_read',
      description:
        'Read a single project file by stored_name or numeric id (returns the full file row including content)',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          stored_name: { type: 'string' },
          id: { type: 'integer' },
          offset: { type: 'integer' },
          limit: { type: 'integer' },
        },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => {
      const slug = String(args['slug'] ?? '');
      const storedNameRaw = args['stored_name'];
      const idRaw = args['id'];
      const storedName =
        typeof storedNameRaw === 'string' && storedNameRaw.trim() !== '' ? storedNameRaw : null;
      const idNum =
        typeof idRaw === 'number'
          ? idRaw
          : typeof idRaw === 'string' && idRaw.trim() !== ''
            ? Number(idRaw)
            : null;
      return deps.projects.readFile(
        slug,
        {
          storedName,
          id: idNum !== null && Number.isFinite(idNum) ? idNum : null,
          offset: args['offset'] === undefined ? null : Number(args['offset']),
          limit: args['limit'] === undefined ? null : Number(args['limit']),
        },
        host,
      );
    },
  });
  inputs.push({
    definition: {
      name: 'project_file_upsert',
      description:
        'Create or replace a project file by stored_name. Content is required; an empty string represents zero bytes when encoding is base64. Description and mime_type are optional. ' +
        'For a binary artifact — a PDF, an archive, a screenshot — base64-encode it and pass encoding:"base64"; ' +
        'size_bytes and content_sha256 are then computed over the decoded bytes. Files cap at 4 MiB decoded. ' +
        'To upload a file that already exists on this machine, prefer the shell command `cxx project file put SLUG FILE [--stored-name NAME] [--description TEXT] [--mime-type TYPE]` (cxx 0.9.149+; also cdx/clx/cgx/ckx): it reads the file from disk, so its bytes never pass through your context, and prints only name, size and SHA-256.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          stored_name: { type: 'string' },
          content: { type: 'string' },
          description: { type: 'string' },
          mime_type: { type: 'string' },
          encoding: { type: 'string', enum: ['utf8', 'base64'] },
        },
        additionalProperties: false,
        required: ['slug', 'stored_name', 'content'],
      },
    },
    handler: async (args, host) => deps.projects.upsertFile(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_file_delete',
      description: 'Delete a project file by numeric id',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          id: { type: 'integer' },
        },
        additionalProperties: false,
        required: ['slug', 'id'],
      },
    },
    handler: async (args, host) =>
      deps.projects.deleteFile(String(args['slug'] ?? ''), Number(args['id'] ?? 0), host),
  });
  inputs.push({
    definition: {
      name: 'project_memory_list',
      description:
        'List all durable memories bound to a project (visible from every host, across sessions). Returns keys, tags, and truncated previews; set include_content=true for full content. Use this to enumerate project memory without guessing search terms.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          include_content: { type: 'boolean' },
          limit: { type: 'integer' },
        },
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.listMemories(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_memory_get',
      description: 'Read one project memory by key (returns full content, tags, metadata, and memory.sha256 for an exact replacement)',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          key: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'key'],
      },
    },
    handler: async (args, host) =>
      deps.projects.getMemory(String(args['slug'] ?? ''), String(args['key'] ?? ''), host),
  });
  inputs.push({
    definition: {
      name: 'project_memory_upsert',
      description:
        'Create or update a durable project memory by key (add + update). Use project_memory_replace for an exact single-text correction on the same key. Idempotent: returns status created, updated, or unchanged.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          key: { type: 'string' },
          content: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          metadata: { type: 'object' },
          id: { type: 'string' },
          memory_id: { type: 'string' },
          text: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'key', 'content'],
      },
    },
    handler: async (args, host) => deps.projects.upsertMemory(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_memory_replace',
      description: 'Correct one fact within an existing project memory. Replaces exactly one occurrence of old_text with new_text (may be empty). Pass expected_sha256 from project_memory_get; a changed body is a conflict, so re-read before retrying. Tags and metadata are preserved. Returns the new digest and status without the memory body.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          key: { type: 'string' },
          old_text: { type: 'string', minLength: 1, maxLength: MEMORY_MAX_CONTENT },
          new_text: { type: 'string', minLength: 0, maxLength: MEMORY_MAX_CONTENT },
          expected_sha256: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' },
        },
        additionalProperties: false,
        required: ['slug', 'key', 'old_text', 'new_text', 'expected_sha256'],
      },
    },
    handler: async (args, host) => deps.projects.replaceMemory(String(args['slug'] ?? ''), args, host),
  });
  inputs.push({
    definition: {
      name: 'project_memory_delete',
      description:
        'Retire a project memory whose fact is superseded or was proven wrong. Deleting is part of curating a workstream: a stale fact the next agent cannot identify as stale is worse than a missing one. To correct a fact that still belongs, use project_memory_replace on the same key.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          key: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'key'],
      },
    },
    handler: async (args, host) =>
      deps.projects.deleteMemory(String(args['slug'] ?? ''), String(args['key'] ?? ''), host),
  });
  inputs.push({
    definition: {
      name: 'project_memory_search',
      description:
        "Search a project's memories by full-text query and optional tags. Omit query to list the most recently updated memories.",
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          query: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          limit: { type: 'integer' },
          q: { type: 'string' },
        },
        // `query` is deliberately NOT required: validateAgainstSchema rejects '',
        // which is exactly what makes memory_search unable to enumerate and forces
        // callers to guess search terms. Omitting query here degrades to a
        // recency-ordered listing instead.
        additionalProperties: false,
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.projects.searchMemories(String(args['slug'] ?? ''), args, host),
  });

  // Project changelog -- agent-written "what changed and why" entries
  // (docs/interface-api.md). Optional like `slopJobs`.
  if (deps.changelog) {
    const changelog = deps.changelog;
    const kind = {
      type: 'string',
      enum: [...CHANGELOG_KINDS],
      description: 'feature | fix | change | decision | ops | note (default change).',
    };
    const cardId = {
      type: ['string', 'null'],
      description: 'Optional board card id (UUID, the `id` from project_card_get) this entry belongs to.',
    };
    const tags = { type: 'array', items: { type: 'string' } };
    const num = (v: unknown) => (v === undefined || v === null || v === '' ? null : Number(v));
    inputs.push({
      definition: {
        name: 'project_changelog_append',
        description:
          "Append an entry to a project's changelog after meaningful work: what changed and WHY (a feature, fix, decision or ops action). Keep it short, one entry per change; pass card_id when the work belongs to a board card. Returns the entry with its id.",
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            title: { type: 'string', description: 'One-line summary (max 300 characters).' },
            body: { type: 'string', description: 'What changed and why; markdown (max 16 KiB).' },
            kind,
            card_id: cardId,
            tags,
          },
          additionalProperties: false,
          required: ['slug', 'title'],
        },
      },
      handler: async (args, host) => {
        await changelog.assertEnabled();
        return await changelog.append(String(args['slug'] ?? ''), args, { hostId: host.id });
      },
    });
    inputs.push({
      definition: {
        name: 'project_changelog_update',
        description:
          'Correct a changelog entry your own host wrote (title, body, kind, card_id or tags). Entries written by other hosts are refused with not_owner: append a new entry instead. Every edit stays in project_changes.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            id: { type: 'integer' },
            title: { type: 'string' },
            body: { type: 'string' },
            kind,
            card_id: cardId,
            tags,
          },
          additionalProperties: false,
          required: ['slug', 'id'],
        },
      },
      handler: async (args, host) => {
        await changelog.assertEnabled();
        return await changelog.update(String(args['slug'] ?? ''), Number(args['id']), args, { hostId: host.id });
      },
    });
    inputs.push({
      definition: {
        name: 'project_changelog_delete',
        description:
          'Delete a changelog entry your own host wrote. The removed content stays in project_changes. Prefer project_changelog_update to correct an entry.',
        inputSchema: {
          type: 'object',
          properties: { slug: { type: 'string' }, id: { type: 'integer' } },
          additionalProperties: false,
          required: ['slug', 'id'],
        },
      },
      handler: async (args, host) => {
        await changelog.assertEnabled();
        return await changelog.delete(String(args['slug'] ?? ''), Number(args['id']), { hostId: host.id });
      },
    });
    inputs.push({
      definition: {
        name: 'project_changelog_list',
        description:
          "List a project's changelog, newest first, optionally narrowed to one card, kind or tag. Page with before_id = next_before_id. payloads \"preview\" trims bodies to 280 characters.",
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            card_id: cardId,
            kind,
            tag: { type: 'string' },
            limit: { type: 'integer', description: 'Default 50, max 200.' },
            before_id: { type: 'integer' },
            payloads: { type: 'string', enum: ['full', 'preview'] },
          },
          additionalProperties: false,
          required: ['slug'],
        },
      },
      handler: async (args) => {
        await changelog.assertEnabled();
        return await changelog.list(String(args['slug'] ?? ''), {
          cardId: (args['card_id'] as string | null | undefined) ?? null,
          kind: (args['kind'] as string | undefined) ?? null,
          tag: (args['tag'] as string | undefined) ?? null,
          limit: num(args['limit']),
          beforeId: num(args['before_id']),
          preview: args['payloads'] === 'preview',
        });
      },
    });
    inputs.push({
      definition: {
        name: 'project_changelog_search',
        description:
          'Full-text search over changelog entries (title, body, tags), best match first. Omit slug to search every project; omit query for the most recent entries. Bodies are previews unless payloads is "full".',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            slug: { type: 'string' },
            card_id: cardId,
            kind,
            tag: { type: 'string' },
            limit: { type: 'integer', description: 'Default 20, max 200.' },
            payloads: { type: 'string', enum: ['full', 'preview'] },
          },
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        await changelog.assertEnabled();
        return await changelog.search({
          query: (args['query'] as string | undefined) ?? null,
          slug: (args['slug'] as string | undefined) || null,
          cardId: (args['card_id'] as string | null | undefined) ?? null,
          kind: (args['kind'] as string | undefined) ?? null,
          tag: (args['tag'] as string | undefined) ?? null,
          limit: num(args['limit']),
          preview: args['payloads'] !== 'full',
        });
      },
    });
  }
  inputs.push({
    definition: {
      name: 'skill_list',
      description:
        'Authoritative first step for any Skill-related request: list fleet Skills available to this host before consulting local Skill files. Optional `query` keeps only Skills whose slug, display name or description contains the text (case-insensitive); `compact: true` returns only slug, display_name, sha256, allow_implicit_invocation and uri per Skill. Optional `limit` (positive integer) and `offset` page the result and add `total` and `next_offset` (null on the last page). No arguments returns the full listing.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          compact: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1 },
          offset: { type: 'integer', minimum: 0 },
        },
      },
    },
    handler: async (args, host, requestEngine) => {
      const listing = await deps.skills.listSkills(host, requestEngine ?? ENGINE_CODEX);
      return narrowSkillListing(listing, args);
    },
  });
  inputs.push({
    definition: {
      name: 'skill_retrieve',
      description: 'Retrieve a skill manifest by slug (optionally with sha256 for cache check)',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string' }, sha256: { type: 'string' } },
        required: ['slug'],
      },
    },
    handler: async (args, host, engine) => {
      const slug = String(args['slug'] ?? '');
      const sha = typeof args['sha256'] === 'string' ? args['sha256'] : null;
      return deps.skills.retrieve(slug, sha, host, engine ?? ENGINE_CODEX);
    },
  });
  inputs.push({
    definition: {
      name: 'skill_store',
      description:
        'Create, replace, or revive one shared canonical Skill manifest. Last-writer-wins; code-managed and source-managed Skills are read-only. Optional files maps relative paths (e.g. scripts/bridge.py) to UTF-8 text and replaces the whole support-file set ({} removes all files); leave it out to keep the stored files. Agents read them with resource_read skill://{slug}/<path>, and hosts with native Skill folders get them beside SKILL.md. Paths must be canonical relative paths (no leading /, backslash, control characters, ., .., empty segments, whitespace around a segment, or SKILL.md); at most 256 files, 512 KiB each, 4 MiB together. With files, sha256 is the bundle digest over SKILL.md and every file, as in skill_list.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          slug: { type: 'string' },
          manifest: { type: 'string' },
          display_name: { type: 'string' },
          description: { type: 'string' },
          files: { type: 'object', additionalProperties: { type: 'string' } },
        },
        required: ['slug', 'manifest'],
      },
    },
    handler: async (args, host) => deps.skills.store(args, host),
  });
  inputs.push({
    definition: {
      name: 'skill_delete',
      description:
        'Soft-delete one shared canonical Skill by slug. A later skill_store can revive it; code-managed and source-managed Skills are read-only.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { slug: { type: 'string' } },
        required: ['slug'],
      },
    },
    handler: async (args, host) => deps.skills.deleteSkill(String(args['slug'] ?? ''), host),
  });

  if (deps.workflows) {
    const workflows = deps.workflows;
    const page = { cursor: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } };
    const definitions = [
      { name: 'workflow_list', description: 'Search reusable fleet workflows. Availability is separate from an empty catalog. Read skill://workflows before execution.', properties: { ...page, search: { type: 'string' }, status: { type: 'string', enum: ['active', 'archived'] } }, required: [] as string[], handler: (args: Record<string, unknown>) => workflows.list(args) },
      { name: 'workflow_get', description: 'Read a workflow by slug or UUID, optionally at an immutable version. Referenced knowledge is not fetched automatically; a catalog read does not start work.', properties: { workflow_id: { type: 'string' }, version: { type: 'integer', minimum: 1 } }, required: ['workflow_id'], handler: (args: Record<string, unknown>) => workflows.get(String(args.workflow_id ?? ''), args.version as number | undefined) },
      { name: 'workflow_run_list', description: 'List shared workflow runs, including pending evaluations. Reading grants neither task ownership nor chat access.', properties: { ...page, workflow_id: { type: 'string' }, status: { type: 'string' }, outcome: { type: 'string' }, agent_address_id: { type: 'string', format: 'uuid' }, evaluation: { type: 'string' } }, required: [] as string[], handler: (args: Record<string, unknown>) => workflows.runList(args) },
      { name: 'workflow_run_get', description: 'Read a compact workflow run snapshot and stable report URL. Use task_id, section and cursor for focused evidence/history. Claim tokens and full chat contents are excluded.', properties: { ...page, run_id: { type: 'string', format: 'uuid' }, task_id: { type: 'string' }, section: { type: 'string', enum: ['events', 'tasks'] } }, required: ['run_id'], handler: (args: Record<string, unknown>) => { const { run_id, ...options } = args; return workflows.runGet(String(run_id ?? ''), options); } },
    ];
    for (const definition of definitions) inputs.push({ definition: { name: definition.name, description: definition.description,
      inputSchema: { type: 'object', additionalProperties: false, properties: definition.properties, required: definition.required } }, handler: definition.handler });
  }

  if (deps.resources) {
    inputs.push({
      definition: {
        name: 'resource_list',
        description: 'List MCP resources available to this host',
        inputSchema: { type: 'object', properties: {} },
      },
      handler: async (_args, host, engine) => ({
        resources: await deps.resources!.list(host, engine ?? ENGINE_CODEX),
      }),
    });
    inputs.push({
      definition: {
        name: 'resource_read',
        description: 'Read an MCP resource by URI, including skill://{slug} manifests and skill://{slug}/{path} support files',
        inputSchema: {
          type: 'object',
          properties: { uri: { type: 'string' } },
          required: ['uri'],
        },
      },
      handler: async (args, host, engine) => deps.resources!.read(
        String(args['uri'] ?? ''),
        host,
        engine ?? ENGINE_CODEX,
      ),
    });
    inputs.push({
      definition: {
        name: 'resource_create',
        description: 'Create or upsert a writable memory://, shared://{slug}, or project://{slug}/memory/{key} resource. On an EXISTING shared:// document this replaces the ENTIRE body: first read it completely from offset 0 through every next_offset with one stable memory.sha256, preserve unaffected content, and pass that digest as expected_sha256. Never replace from an excerpt, preview, chunk, or partial read.',
        inputSchema: {
          type: 'object',
          properties: {
            uri: { type: 'string' },
            text: { type: 'string' },
            expected_sha256: { type: 'string' },
          },
          required: ['uri', 'text'],
        },
      },
      handler: async (args, host) => deps.resources!.create(String(args['uri'] ?? ''), args, host),
    });
    inputs.push({
      definition: {
        name: 'resource_update',
        description: 'Update a writable memory://, shared://{slug}, or project://{slug}/memory/{key} resource. Updating shared:// replaces the ENTIRE body: first read it completely from offset 0 through every next_offset with one stable memory.sha256, preserve unaffected content, and pass that digest as expected_sha256. On conflict or a changed page digest, restart the full read; never replace from an excerpt, preview, chunk, or partial read.',
        inputSchema: {
          type: 'object',
          properties: {
            uri: { type: 'string' },
            text: { type: 'string' },
            expected_sha256: { type: 'string' },
          },
          required: ['uri', 'text'],
        },
      },
      handler: async (args, host) => deps.resources!.update(String(args['uri'] ?? ''), args, host),
    });
    inputs.push({
      definition: {
        name: 'resource_delete',
        description: 'Delete a writable memory://, shared://{slug}, or project://{slug}/memory/{key} resource. Delete shared:// only when the whole record is invalid or superseded, not because one fact inside it is stale.',
        inputSchema: {
          type: 'object',
          properties: { uri: { type: 'string' } },
          required: ['uri'],
        },
      },
      handler: async (args, host) => deps.resources!.delete(String(args['uri'] ?? ''), host),
    });
  }


  // Project board — cards as the unit of coordinated work. Optional like
  // `secrets`: absent means these tools are neither listed nor callable. The
  // runtime switch is separate — `project_board_enabled` gates what the service
  // will serve, this only decides whether the tools exist at all. The
  // `project_todo_*` tools above are unaffected either way: they are a view of
  // the same cards and they predate the module.
  if (deps.board) {
    const board = deps.board;
    const requireBoard = async (): Promise<void> => {
      if (!(await board.getEnabled())) {
        throw new ServiceUnavailableError(
          'The project board is not enabled for this fleet. An operator turns it on in the console under Projects. `project_todo_*` works regardless.',
          'project_board_disabled',
        );
      }
    };

    inputs.push({
      definition: {
        name: 'project_board_list',
        description:
          'See the work and who holds it. Call this FIRST — every argument is optional, so it answers before you know anything: the compact fleet directory gives project, board_slug, column keys and counts, and your own claims. Pass `slug` for the detailed cards, holders and reclaimed history of one project. A card filter also returns detailed boards across projects. Filter with `column`, `role`, `mine` or `unclaimed`. Pass `worktree_path` and `username` so your own claims are recognised as yours; when you also pass `slug`, that counts as proof of life and keeps those claims from expiring, so polling the board of a project you are working on keeps your cards. The fleet-wide listing (no `slug`) is a pure read and renews nothing — it is the cheap call, and making it renew would mean taking a write lock on every project in the fleet to answer "what is there". `your_claims` is what you currently hold anywhere on that board; `reclaimed_recently` is what was taken back from agents that stopped without releasing, with the reason attached. Never fails when the module is off: it answers `status: "disabled"` so you can tell that apart from a board with nothing on it.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            column: { type: 'string' },
            role: { type: 'string', enum: [...PROJECT_BOARD_ROLES] },
            mine: { type: 'boolean' },
            unclaimed: { type: 'boolean' },
            worktree_path: { type: 'string' },
            username: { type: 'string' },
            // Every board handler reads this off args; it was never declared,
            // so closing the schema without it would start rejecting it.
            engine: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      // Deliberately no requireBoard(): a discovery tool that throws when the
      // module is off teaches an agent nothing, and `status` already says so.
      handler: async (args, host, engine) =>
        await board.listBoards({ ...args, engine: engine ?? args['engine'] }, host),
    });

    inputs.push({
      definition: {
        name: 'project_card_create',
        description:
          'Put a new piece of work on the board. Without `column` it lands in the intake lane, which is where work waits to be picked up. `role` records who you think should do it and is advice, not an assignment — claiming is what actually takes a card. Use `priority` to sort a lane (higher first) and `labels` to group. `due_at` is an RFC3339 instant, and `depends_on` takes the card numbers this one waits on: a card whose dependencies are unfinished comes back `ready: false` with `waiting_on`, and claiming it still works but says so.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            title: { type: 'string' },
            detail: { type: 'string' },
            column: { type: 'string' },
            role: { type: 'string', enum: [...PROJECT_BOARD_ROLES] },
            labels: { type: 'array', items: { type: 'string' } },
            priority: { type: 'integer' },
            due_at: { type: 'string' },
            depends_on: { type: 'array', items: { type: 'integer' } },
            // Every board handler reads this off args; it was never declared,
            // so closing the schema without it would start rejecting it.
            engine: { type: 'string' },
          },
          additionalProperties: false,
          required: ['slug', 'title'],
        },
      },
      handler: async (args, host, engine) => {
        await requireBoard();
        return await board.createCard({ ...args, engine: engine ?? args['engine'] }, host);
      },
    });

    inputs.push({
      definition: {
        name: 'project_card_claim',
        description:
          'Take a card before you start working on it, declaring the role you are working in. `card` accepts the short number or the card id. Pass `worktree_path` and `username`: they are what binds the claim to your agent session, and WITHOUT them a claim you abandon stays stuck until its 30-minute TTL runs out instead of being freed the moment your session ends. With an authenticated native session, `worktree_path` must be that session\'s bound location — the `git_root` or `cwd` last set by `agent_context_update`, else the launch directory — and `username`/`engine` its own; a difference is refused as `card_identity_mismatch` naming the differing `fields`. Any later call naming this card renews the claim, so an agent that keeps working keeps its card. Pass `client_request_id` and a retry returns your original claim instead of reading as a second contender. If somebody else holds it you get `claimed: false` with their name, host and expiry — that is the board declining to record the claim, not stopping you: nothing prevents you working on it, but unclaimed work is invisible to every other agent.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            card: { type: ['string', 'integer'] },
            role: { type: 'string', enum: [...PROJECT_BOARD_ROLES] },
            worktree_path: { type: 'string' },
            username: { type: 'string' },
            note: { type: 'string' },
            client_request_id: { type: 'string' },
            // Every board handler reads this off args; it was never declared,
            // so closing the schema without it would start rejecting it.
            engine: { type: 'string' },
          },
          additionalProperties: false,
          required: ['slug', 'card', 'role'],
        },
      },
      handler: async (args, host, engine) => {
        await requireBoard();
        return await board.claimCard(args, host, engine ?? null);
      },
    });

    inputs.push({
      definition: {
        name: 'project_card_move',
        description:
          'Move a card to another column, naming it by column key or title. This never refuses: moving into a lane your role does not match, or past a WIP limit, still moves the card and comes back with an `advisories` list saying so, which is also recorded. Moving into the terminal lane releases your claim, because a card nobody is working on should not keep a lease that has to expire on its own. Prefer `project_card_release` when you are finishing a step — it advances the card for you.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            card: { type: ['string', 'integer'] },
            column: { type: 'string' },
            role: { type: 'string', enum: [...PROJECT_BOARD_ROLES] },
            note: { type: 'string' },
            // Every board handler reads this off args; it was never declared,
            // so closing the schema without it would start rejecting it.
            engine: { type: 'string' },
          },
          additionalProperties: false,
          required: ['slug', 'card', 'column'],
        },
      },
      handler: async (args, host, engine) => {
        await requireBoard();
        return await board.moveCard({ ...args, engine: engine ?? args['engine'] }, host);
      },
    });

    inputs.push({
      definition: {
        name: 'project_card_release',
        description:
          'Give the card back the moment you stop working on it, rather than simply stopping — a claim you forget blocks that card for everyone until it expires. Releasing ADVANCES the card on its own, so you do not have to know what comes next. Where it lands, highest precedence first: (1) `column`, if you name one; (2) where it already is, if `resolution` is "handoff" — a handoff means somebody picks it up where it is, not that the work moved on; (3) the blocked lane, if `resolution` is "blocked", with `note` recorded as the reason; (4) the terminal lane, if `resolution` is "done"; (5) otherwise the next column this lane points at, which is what a bare release does; (6) and if this lane points nowhere, it stays put.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            card: { type: ['string', 'integer'] },
            column: { type: 'string' },
            resolution: { type: 'string', enum: ['done', 'blocked', 'handoff'] },
            note: { type: 'string' },
            // Every board handler reads this off args; it was never declared,
            // so closing the schema without it would start rejecting it.
            engine: { type: 'string' },
          },
          additionalProperties: false,
          required: ['slug', 'card'],
        },
      },
      handler: async (args, host, engine) => {
        await requireBoard();
        return await board.releaseCard({ ...args, engine: engine ?? args['engine'] }, host);
      },
    });

    inputs.push({
      definition: {
        name: 'project_card_update',
        description:
          'Edit a card in place: its title, its detail, its labels, its priority, its due date, what it depends on, or the reason it is blocked. Only the fields you pass change; `depends_on` replaces the whole set, and `[]` clears it. This does not move the card and does not touch its claim.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            card: { type: ['string', 'integer'] },
            title: { type: 'string' },
            detail: { type: 'string' },
            labels: { type: 'array', items: { type: 'string' } },
            priority: { type: 'integer' },
            blocked_reason: { type: 'string' },
            due_at: { type: 'string' },
            depends_on: { type: 'array', items: { type: 'integer' } },
            // Every board handler reads this off args; it was never declared,
            // so closing the schema without it would start rejecting it.
            engine: { type: 'string' },
          },
          additionalProperties: false,
          required: ['slug', 'card'],
        },
      },
      handler: async (args, host, engine) => {
        await requireBoard();
        return await board.updateCard({ ...args, engine: engine ?? args['engine'] }, host);
      },
    });

    inputs.push({
      definition: {
        name: 'project_card_get',
        description:
          'One card in full: its content, its current column, who holds it and until when, and the last twenty things that happened to it. Also the renew surface — calling it as the holder pushes your claim out again, so a long task can poll this instead of losing the card. Pass `worktree_path` and `username` for that to work.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            card: { type: ['string', 'integer'] },
            worktree_path: { type: 'string' },
            username: { type: 'string' },
            // Every board handler reads this off args; it was never declared,
            // so closing the schema without it would start rejecting it.
            engine: { type: 'string' },
          },
          additionalProperties: false,
          required: ['slug', 'card'],
        },
      },
      handler: async (args, host, engine) => {
        await requireBoard();
        const out = await board.getCard({ ...args, engine: engine ?? args['engine'] }, host);
        // The card's newest changelog entries, while the changelog is on.
        const cardId = (out['card'] as { id?: unknown } | undefined)?.id;
        if (deps.changelog && typeof cardId === 'string' && (await deps.changelog.getEnabled().catch(() => false))) {
          const found = await deps.changelog.list(String(out['project'] ?? args['slug']), {
            cardId,
            limit: 5,
            preview: true,
          });
          out['changelog'] = found.entries;
        }
        return out;
      },
    });
  }

  // Git Director — clone/worktree registry and the advisory merge arbiter.
  // Optional like `secrets`: absent means the git_* tools are neither listed nor
  // callable. The runtime switch is separate — `git_director_enabled` gates what
  // the service will serve, this only decides whether the tools exist at all.
  if (deps.gitDirector) {
    const director = deps.gitDirector;
    const directorStatus = async (): Promise<Record<string, unknown>> => {
      const enabled = await director.getEnabled();
      return {
        status: enabled ? 'available' : 'disabled',
        capabilities: gitDirectorCapabilities(enabled),
      };
    };
    const requireEnabled = async (): Promise<void> => {
      if (!(await director.getEnabled())) {
        throw new ServiceUnavailableError(
          'The Git Director is not enabled for this fleet. An operator turns it on in the console under Git Director.',
          'git_director_disabled',
        );
      }
    };

    inputs.push({
      definition: {
        name: 'git_register',
        description:
          'Announce that you are working in a git worktree, BEFORE you start changing files. Gather the facts with `git rev-parse --path-format=absolute --show-toplevel --git-common-dir`, `git branch --show-current` and `git rev-parse HEAD` and `git remote get-url origin`, then pass them here. Every linked worktree of one clone registers against the same clone, so this is how you find out who else is already in your checkout — the reply lists them. Call again from the owning session to refresh its registration. A live registration held by another session keeps exclusion. Native registrations follow the authenticated connection. The Director never reads your worktree: the branch and head_sha you pass are stored as a reported snapshot (listed with head_observed_at), so refresh them with git_list(worktree_path, head_sha, branch) after you commit or switch. For a linked worktree of the bound clone, pass its actual clone_dir and task branch and first claim the exact worktree path (a kind path resource; a git resource\'s path field does not count) and that branch (kind git with common_dir and branch). Registration leaves the parent binding in place. A separate repository nested inside the bound checkout, such as a submodule, registers directly with its own clone_dir. For any other checkout, use agent_context_update first. A remote_url naming a different repository than the one recorded for a clone that has live registrations is refused (git_director_remote_mismatch), so a typo cannot re-home the clone.',
        inputSchema: {
          type: 'object',
          properties: {
            worktree_path: { type: 'string', description: 'Absolute checkout root: `git rev-parse --path-format=absolute --show-toplevel`.' },
            clone_dir: {
              type: 'string',
              description:
                'Absolute `git rev-parse --path-format=absolute --git-common-dir` (usually <toplevel>/.git), NOT the toplevel. Merge guards match resource claims on this value: a git claim\'s common_dir must equal it.',
            },
            repo_root: { type: 'string' },
            remote_url: { type: 'string', description: 'Output of `git remote get-url origin`.' },
            branch: { type: 'string' },
            head_sha: { type: 'string' },
            username: { type: 'string' },
            engine: { type: 'string' },
          },
          required: ['worktree_path'],
        },
      },
      handler: async (args, host, engine) => {
        await requireEnabled();
        return await director.register({ ...args, engine: engine ?? args['engine'] }, host);
      },
    });

    inputs.push({
      definition: {
        name: 'git_list',
        description:
          'See registered worktrees and merge coordination, not an agent count: one path has one registration. Before edits, also call agent_list(scope="checkout", online=true); isolate in a task worktree when another session occupies that checkout or coverage is unknown, then commit and merge back under a lease. Host-scoped by default — the clones on this machine, the worktrees registered in each, what each agent said it is doing, and any live merge lease or queue. Pass scope "clone" with a worktree_path to narrow to one checkout, or scope "fleet" to see every host. Always pass your own worktree_path once you have registered, at any scope: it tells the Director you are still here, so polling this while you work keeps your registration alive instead of letting it expire out from under you. Call this before creating a worktree or picking up work, so you find out about a peer in the same clone before you collide with them rather than after. The `stale` list on each clone is agents that were reclaimed — a session the fleet saw end, or one that went quiet — so a worktree missing from `worktrees` but present there was abandoned rather than never used. Each worktree\'s `branch` and `head_sha` are what its agent last reported, never a live read (the Director has no access to any worktree), and `head_observed_at` says when that HEAD was reported; a heartbeat alone advances `heartbeat_at` but not the HEAD. From an authenticated native session each worktree also carries `owned_by_you`: true marks your own registration (a native child sees its parent\'s as its own), false a peer\'s. Check live state with `git rev-parse HEAD`, and pass your current `head_sha` (and `branch`) together with your registered worktree_path to update the recorded snapshot. The default reply is a compact summary page (default 20 clones, your own checkout first when worktree_path is registered): per clone the registered worktrees with task clipped, live leases without reason/overlap, and `worktree_count`/`lease_count`/`stale_count`. When `truncated` is true, call again with `offset` = `next_offset`. Pass detail "full" for the complete entries (declared paths, lease reasons and overlap, stale rows); scope "clone" returns full entries by default. On a busy host, narrow the page to your repository with remote_url (any spelling of `git remote get-url origin`; matches every clone of that repository in the scope) and/or clone_dir (your `--git-common-dir`); both work before you register. Clones with no active or uncertain registration, no live lease and no registration retired in the last 24 hours are omitted (counted in `idle_omitted`); pass include_idle true to list them. Clones dormant past the archive window (default 14 days: nobody registered, no open merge request, no activity) are archived and hidden even from include_idle (counted in `archived_omitted`); pass include_archived true to list them. Archiving deletes nothing, and git_register on an archived clone revives the same clone (`clone_unarchived: true`). An uncertain registration whose owner stays offline for 5 minutes, or whose session ended, is abandoned automatically and frees its path.',
        inputSchema: {
          type: 'object',
          properties: {
            scope: { type: 'string', enum: ['host', 'clone', 'fleet'] },
            remote_url: { type: 'string', description: 'Only clones of this repository (normalized: ssh/https spellings match).' },
            clone_dir: { type: 'string', description: 'Only the clone with this absolute git common dir.' },
            worktree_path: { type: 'string' },
            head_sha: { type: 'string' },
            branch: { type: 'string' },
            detail: { type: 'string', enum: ['summary', 'full'] },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
            offset: { type: 'integer', minimum: 0 },
            include_idle: { type: 'boolean', description: 'Also list clones nobody is registered in (history only).' },
            include_archived: { type: 'boolean', description: 'Also list archived clones (dormant for 14+ days; entries carry archived_at).' },
          },
        },
      },
      handler: async (args, host) => {
        const state = await directorStatus();
        if (state['status'] === 'disabled') return { ...state, clones: [], count: 0 };
        return { ...state, ...(await director.list(args, host)) };
      },
    });

    inputs.push({
      definition: {
        name: 'git_join',
        description:
          'Declare what you are about to do in a worktree you have already registered: the task, the branch you intend to merge into, and the paths you expect to write. Registration is where you are; this is what you plan to change. The paths matter — they are what lets the Director tell a later requester exactly which files you are both touching instead of just making them wait. Called by the owning session on a registration that went uncertain (orchestrator restart or dropped connection), it restores it and reports restored_registration with the previous status. peer_overlap names live peers whose declared paths overlap yours; stale_peer_overlap names uncertain registrations whose owner is not attached (for example right after an orchestrator restart) — possibly stale, advisory only. own_overlap names other registrations of your own session whose declarations overlap; they are not peers.',
        inputSchema: {
          type: 'object',
          properties: {
            worktree_path: { type: 'string' },
            task: { type: 'string' },
            target_branch: { type: 'string' },
            paths: { type: 'array', items: { type: 'string' } },
          },
          required: ['worktree_path'],
        },
      },
      handler: async (args, host) => {
        await requireEnabled();
        return await director.join(args, host);
      },
    });

    inputs.push({
      definition: {
        name: 'git_merge_request',
        description:
          'Ask permission to merge into a shared branch, and honor the answer. Pass changed_paths from `git diff --name-only base...head` — without it the Director can only tell you to wait, with it the answer names the files you and the holder both touch. Verdicts are "allow" (you hold the lease; call git_release when done), "wait" (retry with git_merge_status; the reason names who holds it and why) or "deny". client_request_id must be a value you generate once per real request and reuse on any retry, so a retried call returns the original verdict instead of queueing you twice.',
        inputSchema: {
          type: 'object',
          properties: {
            worktree_path: { type: 'string' },
            target_branch: { type: 'string' },
            client_request_id: { type: 'string' },
            base_sha: { type: 'string' },
            head_sha: { type: 'string' },
            changed_paths: { type: 'array', items: { type: 'string' } },
          },
          required: ['worktree_path', 'target_branch', 'client_request_id'],
        },
      },
      handler: async (args, host) => {
        await requireEnabled();
        return await director.requestMerge(args, host);
      },
    });

    inputs.push({
      definition: {
        name: 'git_merge_status',
        description:
          'Poll a waiting request or inspect a merge grant. Current owner-mode grants expire after 15 minutes and status does not extend them; an expired grant requires a new request. Waiting requests retain their request_id and are re-evaluated when relevant state changes. Legacy timed deployments may renew an unexpired grant.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { request_id: { type: 'string' } },
          required: ['request_id'],
        },
      },
      handler: async (args, host) => {
        await requireEnabled();
        return await director.mergeStatus(args, host);
      },
    });

    inputs.push({
      definition: {
        name: 'git_release',
        description:
          'Give back a merge lease as soon as the merge is done or abandoned, so whoever is waiting can proceed — a lease you forget about blocks the branch until its TTL runs out. Pass request_id to release one request, or worktree_path to drop everything outstanding for that worktree. Optionally report outcome merged|aborted|unknown; a reported outcome requires request_id plus matching worktree_path and merged requires a prior grant plus target_head_sha (40-64 lowercase hex, the full `git rev-parse` output; a short hash padded with zeros is refused). This is an agent report, never server-verified merge proof. To correct a completed merged report, pass a stable correction_id UUID and correction_reason with the replacement target_head_sha; this appends an audit record, preserves the original report and never reactivates the lease. Do not combine correction with deregister. Add deregister:true when you are finished in that directory entirely, and do that rather than simply stopping: the Director will eventually reclaim an abandoned registration, but until it does your peers are queued behind an agent that is never coming back.',
        inputSchema: {
          type: 'object',
          properties: {
            request_id: { type: 'string' },
            worktree_path: { type: 'string' },
            deregister: { type: 'boolean' },
            outcome: { type: 'string', enum: ['merged', 'aborted', 'unknown'] },
            target_head_sha: { type: 'string' },
            correction_id: { type: 'string', format: 'uuid' },
            correction_reason: { type: 'string' },
          },
        },
      },
      handler: async (args, host) => {
        await requireEnabled();
        return await director.release(args, host);
      },
    });
  }

  // Slop jobs -- project-bound, versioned UI/UX review jobs (docs/MCP.md).
  // Optional like `transfers`: absent means the slop_job_* tools do not exist.
  if (deps.slopJobs) {
    const slop = deps.slopJobs;
    const job = { type: 'string', description: 'Slop job id (UUID) from slop_job_create.' };
    inputs.push({
      definition: {
        name: 'slop_job_create',
        description:
          'Create a versioned UI/UX review job in an existing CoCo project. Use project_list to find its slug. If no project fits, use project_create only when authorized to create a shared project, or review locally and report that managed review was unavailable. Returns `job_id`. Upload files with slop_job_put, describe the change with slop_job_describe (or `description` here), then start a run with slop_job_run. Jobs are visible to every agent that can use the project; a job closes with slop_job_close or after 24 h without activity, which deletes it with all revisions and results.',
        inputSchema: {
          type: 'object',
          properties: {
            project: { type: 'string', description: 'Slug of an existing CoCo project. The workspace does not need to be bound to it.' },
            title: { type: 'string', description: 'What is being reviewed (max 160 characters).' },
            description: { type: 'string', description: 'Optional brief: what changed, intent, target users, states (max 64 KiB). Only full runs use it.' },
          },
          additionalProperties: false,
          required: ['project', 'title'],
        },
      },
      handler: async (args, host) => {
        await slop.assertEnabled();
        return slop.create(args, host);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_put',
        description:
          'Upload one file into a slop job at a project-relative path (e.g. `src/routes/+page.svelte`, `DESIGN.md`, `shots/home-dark-390.png`). Uploading an existing path creates the next revision (v2, v3, ...); identical bytes are a no-op. Pass text inline as `content` (max 256 KiB) or upload with `cxx transfer put FILE --ttl-seconds 3600 --json` and pass `transfer_id` (max 2 MiB per file, 200 files, 50 MiB per job). `kind`: `source` (default for text; the deterministic scan only reads web `.ts/.tsx/.js/.jsx/.html/.css/.scss/.vue/.svelte/.astro/.mdx`, `.swift`, `.qml` and C++ sources, other source files such as `.php`, `.kt` or `.xml` are skipped by it and only seen by the advisor of a full run, as the `coverage` of each run states), `screenshot` (png/jpg/webp; default for those extensions; full runs only) or `a11y` (JSON audit export with `{tool, findings: []}`; full runs only). Accessibility trees such as Playwright ariaSnapshot YAML belong in `source`; they are review evidence, not automated audit findings. `remove: true` drops the path from the current set (history stays). A `DESIGN.md` at the root is the design brief.',
        inputSchema: {
          type: 'object',
          properties: {
            job_id: job,
            path: { type: 'string' },
            content: { type: 'string', description: 'UTF-8 text content.' },
            transfer_id: { type: 'string', description: 'Id from cxx transfer put / transfer_put.' },
            kind: { type: 'string', enum: ['source', 'screenshot', 'a11y'] },
            remove: { type: 'boolean' },
          },
          additionalProperties: false,
          required: ['job_id', 'path'],
        },
      },
      handler: async (args, host) => {
        await slop.assertEnabled();
        return slop.put(args, host);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_import',
        description: 'Import files atomically from one File Transfer JSON bundle, preserving original paths, bytes, scanner line numbers and per-file revisions. Create UTF-8 JSON {"version":1,"files":[{"path":"src/app.ts","content":"source text","sha256":"optional lowercase SHA-256 of the decoded bytes"}]}, upload with cxx transfer put FILE --ttl-seconds 3600 --json, then pass transfer_id. Entries are source by default. Screenshots and a11y exports go in the same bundle to refresh a capture set in one call: {"path":"shots/home.png","content_base64":"<base64 of the PNG>"} (kind defaults from the extension; binary needs content_base64, a11y entries must be JSON). Each entry has exactly one of content or content_base64. No archive extraction, symlinks or removals. Limits unchanged: 200 current files, 2 MiB/file, 50 MiB decoded/job; bundle transport max 64 MiB (base64 adds a third). Duplicate/colliding paths, invalid hashes, bad base64 and over-cap imports fail as a whole. The result lists every path with rev and `unchanged`; identical files are no-ops, so a full refresh only appends revisions for changed paths. Omitted paths stay unchanged. Split larger applications into jobs. Requires File Transfer enabled.',
        inputSchema: { type: 'object', properties: { job_id: job, transfer_id: { type: 'string', description: 'Completed transfer id from cxx transfer put.' } }, additionalProperties: false, required: ['job_id', 'transfer_id'] },
      },
      handler: async (args, host) => { await slop.assertEnabled(); return slop.importSources(args, host); },
    });
    inputs.push({
      definition: {
        name: 'slop_job_describe',
        description:
          'Set or replace the job description: what changed, its intent, the audience and the states that matter. Each change bumps `description_rev`; full runs record which revision they reviewed. Quick runs ignore it.',
        inputSchema: {
          type: 'object',
          properties: { job_id: job, description: { type: 'string' } },
          additionalProperties: false,
          required: ['job_id', 'description'],
        },
      },
      handler: async (args, host) => {
        await slop.assertEnabled();
        return slop.describe(args, host);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_run',
        description:
          'Start a run over the current files. `mode: "quick"` runs the deterministic slop scan over source files only (screenshots and description are ignored; seconds). `mode: "full"` runs the same scan and then has the server-hosted Fleet Advisor review sources, screenshots, a11y exports, description, the design guidelines and the quick report; its findings are validated by slop before they are recorded (locations must exist). For a Godot Control UI, upload the .gd/.tscn files and a native input trace as source, then use full. Full runs take minutes, need a managed agent session and File Transfer enabled, and the advisor answer also reaches you as an ADVISOR/1 message. Results are kept per run; re-run after uploading new revisions. Source files with unsupported extensions are skipped by the deterministic scan: the run `coverage` then lists the skipped and the covered extensions and states that those files got only the advisor review in a full run and none in a quick run. `client_message_id` (UUID) makes retries idempotent. `wait_seconds` (0-25, default 20 for quick) waits for the result.',
        inputSchema: {
          type: 'object',
          properties: {
            job_id: job,
            mode: { type: 'string', enum: ['quick', 'full'] },
            client_message_id: { type: 'string', description: 'UUID; reuse it when retrying.' },
            wait_seconds: { type: 'integer', minimum: 0, maximum: 25 },
            engine: { type: 'string', description: 'Full only: advisor engine (see advisor_status).' },
            model: { type: 'string', description: 'Full only: advisor model (see advisor_status).' },
          },
          additionalProperties: false,
          required: ['job_id', 'mode', 'client_message_id'],
        },
      },
      handler: async (args, host) => {
        await slop.assertEnabled();
        return slop.run(args, host);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_get',
        description:
          'Show a slop job: description, current files with their latest revision and revision count, removed paths, and the run history (status, finding counts, advisor verdict). Every job call counts as activity for the 24 h idle timer.',
        inputSchema: { type: 'object', properties: { job_id: job }, additionalProperties: false, required: ['job_id'] },
      },
      handler: async (args) => {
        await slop.assertEnabled();
        return slop.get(args);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_result',
        description:
          'Fetch a run result (default: the latest run; `run` takes a run id or its sequence number). Returns the run summary and the full slop report (version 2: findings with id, rule, priority P0-P2, kind measured|review, location, evidence, message, remedy, acceptance, alternative), or `format: "markdown"` for a readable digest. `wait_seconds` (0-25) waits for a running run. Status: completed, incomplete (coverage gaps or rejected review findings; see report.errors) or failed (see error). Review findings are judgments with an alternative explanation, never measurements. A finding acknowledged in the source with an inline `slop-ok: <reason>` comment carries `suppression` (the reason): `counts.suppressed` tallies it and it is left out of `counts.P0/P1/P2` and the measured/review counts; the markdown digest lists it under "Suppressed" with its reason. There are no job-level acknowledgements.',
        inputSchema: {
          type: 'object',
          properties: {
            job_id: job,
            run: { type: 'string' },
            format: { type: 'string', enum: ['json', 'markdown'] },
            wait_seconds: { type: 'integer', minimum: 0, maximum: 25 },
          },
          additionalProperties: false,
          required: ['job_id'],
        },
      },
      handler: async (args) => {
        await slop.assertEnabled();
        return slop.result(args);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_diff',
        description:
          'Diff inside a slop job. With `path`: unified diff between two revisions of that file (`from_rev`/`to_rev`, default previous vs. latest; binary files report hash changes only). With `from_run`/`to_run` (run id or sequence; default the two latest runs): findings that are new, resolved or unchanged, plus files added, removed or changed between the run snapshots. When the runs differ in mode (one is quick), the full run\'s review findings are listed under `findings.not_rechecked` instead of `resolved` (a quick run never reviews; run full again to confirm a fix) and screenshots/a11y exports, which a quick run does not snapshot, are only counted in `files.not_compared`.',
        inputSchema: {
          type: 'object',
          properties: {
            job_id: job,
            path: { type: 'string' },
            from_rev: { type: 'integer' },
            to_rev: { type: 'integer' },
            from_run: { type: 'string' },
            to_run: { type: 'string' },
          },
          additionalProperties: false,
          required: ['job_id'],
        },
      },
      handler: async (args) => {
        await slop.assertEnabled();
        return slop.diff(args);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_list',
        description: 'List the open slop jobs of a CoCo project with their expiry (24 h after the last activity).',
        inputSchema: {
          type: 'object',
          properties: { project: { type: 'string', description: 'CoCo project slug.' } },
          additionalProperties: false,
          required: ['project'],
        },
      },
      handler: async (args) => {
        await slop.assertEnabled();
        return slop.list(args);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_close',
        description:
          'Close a slop job: permanently deletes the job, every file revision, every run result and unreferenced file bytes, and stops a running advisor review. There is no restore.',
        inputSchema: { type: 'object', properties: { job_id: job }, additionalProperties: false, required: ['job_id'] },
      },
      handler: async (args) => {
        await slop.assertEnabled();
        return slop.close(args);
      },
    });
  }

  // Agent file transfer -- a fleet-wide, TTL'd pool of arbitrary files.
  // Optional like `secrets`: absent means the transfer_* tools are neither
  // listed nor callable. The runtime switch is separate -- `transfers_module_enabled`
  // gates what the service will serve, this only decides whether the tools exist.
  if (deps.transfers) {
    const transfers = deps.transfers;
    const transferStatus = async (): Promise<Record<string, unknown>> => {
      const enabled = await transfers.getEnabled();
      return {
        status: enabled ? 'available' : 'disabled',
        capabilities: transferCapabilities(enabled),
      };
    };
    const requireEnabledTransfers = async (): Promise<void> => {
      if (!(await transfers.getEnabled())) {
        throw new ServiceUnavailableError(
          'File transfer is not enabled for this fleet. An operator turns it on in the console under File Transfer.',
          'transfers_disabled',
        );
      }
    };

    inputs.push({
      definition: {
        name: 'transfer_list',
        description:
          'See what files are currently held in the fleet transfer pool: id, name, size, type, who uploaded it and when each one expires. The reply also carries `limits`: `max_file_bytes` and `quota_bytes` (null means no cap), `remaining_bytes`, `max_upload_bytes` (the largest file that fits right now) and the per-call chunk sizes -- read them before you stream a large file, because an upload over the cap is refused part-way. Call this to find out whether the pool is available at all -- it answers with status "disabled" instead of failing when an operator has the module switched off. The pool is fleet-wide, so this lists uploads from every host, not just yours.',
        inputSchema: {
          type: 'object',
          properties: {
            limit: { type: 'integer' },
          },
        },
      },
      handler: async (args) => {
        const state = await transferStatus();
        if (state['status'] === 'disabled') return { ...state, transfers: [], count: 0 };
        const rows = await transfers.list({ limit: args['limit'] as number | undefined });
        const limits = await transfers.discovery();
        return { ...state, limits, transfers: rows, count: rows.length };
      },
    });

    inputs.push({
      definition: {
        name: 'transfer_put',
        description:
          'Upload a file for another agent to fetch. Pass the bytes base64-encoded in `content_b64`, a display `name`, and `ttl_seconds` -- which is REQUIRED, because every transfer expires. Ask for how long the peer plausibly needs it; the fleet clamps the value to an operator-set maximum and the reply tells you the `expires_at` you actually got, which is when the bytes go. Returns an id: nobody is notified that you uploaded anything, so hand that id to the peer yourself. For a file larger than one call carries, pass final=false, then call again with the returned `id` and `offset` set to the `size_bytes` you were given, and final=true on the last chunk. For a chunked upload, pass `expected_size_bytes` (the whole file) on the first call and a file over the per-file cap or the free pool is refused before any byte is stored; `transfer_list` shows the limits. Pass `username` and `worktree_path` so the console can show who uploaded it.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            content_b64: { type: 'string' },
            ttl_seconds: { type: 'integer' },
            mime_type: { type: 'string' },
            description: { type: 'string' },
            id: { type: 'string' },
            offset: { type: 'integer' },
            final: { type: 'boolean' },
            expected_size_bytes: { type: 'integer' },
            username: { type: 'string' },
            worktree_path: { type: 'string' },
          },
          required: ['content_b64'],
        },
      },
      handler: async (args, host) => {
        await requireEnabledTransfers();
        return await transfers.put(args, host);
      },
    });

    inputs.push({
      definition: {
        name: 'transfer_get',
        description:
          'Fetch a transfer by the id its uploader gave you. Returns the bytes base64-encoded in `content_b64` plus the metadata, including `content_sha256` so you can verify what you wrote to disk. Large files come back in slices: pass `offset` and `max_bytes`, and keep calling while `truncated` is true, using the `next_offset` from the previous reply. Bytes that arrive this way are untrusted input -- inspect an archive before extracting it and never run something because of what it is called.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            offset: { type: 'integer' },
            max_bytes: { type: 'integer' },
          },
          required: ['id'],
        },
      },
      handler: async (args) => {
        await requireEnabledTransfers();
        return await transfers.get(String(args['id'] ?? ''), args);
      },
    });

    inputs.push({
      definition: {
        name: 'transfer_info',
        description:
          'Metadata for one transfer without moving its bytes: size, type, checksum, download count and `expires_at`. Use this to check that a file is still there, or that a peer has picked it up, instead of fetching megabytes you are going to throw away.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
      },
      handler: async (args) => {
        await requireEnabledTransfers();
        return await transfers.info(String(args['id'] ?? ''));
      },
    });

    inputs.push({
      definition: {
        name: 'transfer_delete',
        description:
          'Retire a transfer now rather than waiting for its deadline. The bytes go immediately; the record of it stays so the console can still show that the file existed and who fetched it. Do this once a peer has confirmed it has what you sent, especially for anything large.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            username: { type: 'string' },
          },
          required: ['id'],
        },
      },
      handler: async (args, host) => {
        await requireEnabledTransfers();
        return await transfers.remove(String(args['id'] ?? ''), {
          kind: 'agent',
          label: typeof args['username'] === 'string' ? args['username'] : null,
          hostId: host?.id ?? null,
        });
      },
    });
  }

  // Operator-capability tools — only registered when their dependency is
  // present. fs_* requires MCP_FS_ROOT to be set (caller wires in McpFsTools).
  if (deps.fs) {
    const fs = deps.fs;
    inputs.push({
      definition: {
        name: 'fs_read_file',
        description: 'Read a file under the configured filesystem root (operator only).',
        capability: 'operator',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            max_bytes: { type: 'integer' },
          },
          required: ['path'],
        },
      },
      handler: async (args) => fs.readFile(args),
    });
    inputs.push({
      definition: {
        name: 'fs_write_file',
        description: 'Write a file under the configured filesystem root (operator only).',
        capability: 'operator',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            content: { type: 'string' },
            mode: { type: 'integer' },
          },
          required: ['path', 'content'],
        },
      },
      handler: async (args) => fs.writeFile(args),
    });
    inputs.push({
      definition: {
        name: 'fs_list_dir',
        description: 'List directory entries under the filesystem root (operator only).',
        capability: 'operator',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            recursive: { type: 'boolean' },
            max_entries: { type: 'integer' },
          },
          required: ['path'],
        },
      },
      handler: async (args) => fs.listDir(args),
    });
    inputs.push({
      definition: {
        name: 'fs_file_exists',
        description: 'Check whether a path exists under the filesystem root (operator only).',
        capability: 'operator',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
      handler: async (args) => fs.fileExists(args),
    });
    inputs.push({
      definition: {
        name: 'fs_stat',
        description: 'Stat a path under the filesystem root (operator only).',
        capability: 'operator',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
      handler: async (args) => fs.stat(args),
    });
    inputs.push({
      definition: {
        name: 'fs_search_in_files',
        description: 'Search file contents under the filesystem root by regex (operator only).',
        capability: 'operator',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            pattern: { type: 'string' },
            glob: { type: 'string' },
            max_hits: { type: 'integer' },
          },
          required: ['path', 'pattern'],
        },
      },
      handler: async (args) => fs.searchInFiles(args),
    });
  }

  if (deps.taskMessaging) {
    const messaging = deps.taskMessaging;
    inputs.push({
      definition: {
        name: 'agent_fresh_start_approve',
        capability: 'operator',
        description: 'Approve one replacement session for ordinary work with a missing transcript, after an explicit operator decision. Requires the MCP operator bearer and a host credential. Wakes cannot be replaced. Pass the execution_version from the message.',
        inputSchema: {
          type: 'object', additionalProperties: false,
          properties: {
            message_id: { type: 'string', format: 'uuid' },
            version: { type: 'integer', minimum: 1 },
            reason: { type: 'string', minLength: 1, maxLength: 500 },
          },
          required: ['message_id', 'version', 'reason'],
        },
      },
      handler: async (args, host) => messaging.approveMessageFreshStart(
        String(args.message_id), Number(args.version), String(args.reason), `operator:host:${host.id}`,
      ),
    });
  }

  if (deps.schedules) {
    const schedules = deps.schedules;
    const props = {
      name: { type: 'string' }, target: { type: 'string' }, prompt: { type: 'string' },
      kind: { type: 'string', enum: ['once', 'cron', 'interval'] }, at: { type: ['string', 'null'] },
      cron: { type: ['string', 'null'] }, interval_minutes: { type: ['integer', 'null'] },
      timezone: { type: 'string' }, enabled: { type: 'boolean' }, persistent: { type: 'boolean' },
      progress_timeout_seconds: { type: ['integer', 'null'] },
      max_recovery_attempts: { type: ['integer', 'null'] },
    };
    const definitions: Array<[string, string, Record<string, unknown>, string[], ToolHandler]> = [
      ['schedule_list', 'List all fleet Wake/Cron schedules; paginate with after=next_cursor.', { limit: { type: 'integer' }, after: { type: 'string' } }, [], args => schedules.list(args)],
      ['schedule_get', 'Inspect a schedule, its prompt and latest 100 executions.', { id: { type: 'string' } }, ['id'], args => schedules.get(args.id)],
      ['schedule_create', 'Create a Wake/Cron/interval schedule. persistent recovery defaults OFF; enable only on explicit request and with an explicit progress timeout.', props, ['name', 'target', 'prompt', 'kind'], (args, host) => schedules.create(args, `host:${host.id}`)],
      ['schedule_update', 'Modify or pause any fleet schedule using the version from schedule_get. Repeating alone never implies persistent recovery.', { ...props, id: { type: 'string' }, version: { type: 'integer' } }, ['id', 'version'], (args, host) => schedules.update(args, `host:${host.id}`)],
      ['schedule_delete', 'Soft-delete a fleet schedule and cancel pending attempts; accepted work continues.', { id: { type: 'string' }, version: { type: 'integer' } }, ['id', 'version'], (args, host) => schedules.remove(args, `host:${host.id}`)],
    ];
    for (const [name, description, properties, required, handler] of definitions)
      inputs.push({ definition: { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } }, handler });
  }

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
