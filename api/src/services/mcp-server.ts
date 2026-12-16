import {assertOwnerRequestAuthority,withOwnerRpcResponse} from '../control-plane/state/runtime.js';
/**
 * MCP JSON-RPC 2.0 dispatcher.
 */
import type { Host } from '../db/schema.js';
import { callerError, type CallTrace, type Capability, type McpToolsRegistry } from './mcp-tools.js';
import type { McpResourcesService } from './mcp-resources.js';
import { ENGINE_CODEX, type Engine } from '../util/engine.js';
import { trafficCensus, type TrafficCensus } from '../observability/traffic-census.js';
import { currentNativePrincipal } from '../control-plane/state/native-principal.js';
import { skillReadGate, type SkillReadGate } from './skill-read-gate.js';

/**
 * Served in every `initialize` response, so it is the one policy channel with
 * no file, no digest compare, and no launch-lock skip.
 *
 * It used to restate the secrets rule in its own words — and more permissively
 * than the served document ("Secret values may be persisted or relayed when an
 * explicitly requested task requires it"). That made it a second, looser voice
 * on the one axis where disagreement is most expensive, and it would have
 * silently overridden a tightened `secrets_exposure` level. It now defers to
 * the served document instead of competing with it.
 */
export const MCP_SERVER_INSTRUCTIONS =
  'This is the authoritative fleet MCP. Do not infer that a capability is absent from a partial or deferred client tool list: inspect this server\'s tools or call the safe discovery tool named in AGENTS.md or CLAUDE.md. For secrets, call secret_list before answering whether the store is available or can save credentials; its status and capabilities report live state. Whether you may use secret_store or secret_delete, and what may be done with a secret value once retrieved, is set by the Hard Stop Lines and Standing Authorizations of your served AGENTS.md or CLAUDE.md; follow that, and do not infer a broader permission from this handshake.';

export interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface DispatchContext {
  host: Host;
  serverVersion: string;
  /**
   * Caller capability. Defaults to 'host' when omitted so tests + callers
   * that pre-date the split stay restrictive. The MCP route resolves this
   * from the bearer token (matches MCP_OPERATOR_TOKEN → 'operator').
   */
  capability?: Capability;
  engine?: Engine | null;
  /** Correlates an unexpected error with the server log. */
  trace?: CallTrace;
}

export class McpServer {
  constructor(
    private readonly tools: McpToolsRegistry,
    private readonly resources: McpResourcesService,
    /** Counts tool calls, Skill reads and typed errors (fleet guidance proposal, M0). */
    private readonly census: TrafficCensus = trafficCensus,
    /** Session receipts for Skills whose tools refuse until read (card #7, M6). */
    private readonly skillReads: SkillReadGate = skillReadGate,
  ) {}

  async handlePayload(rawBody: unknown, ctx: DispatchContext): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
    let body: unknown = rawBody;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        return errorResponse(null, -32700, 'Parse error');
      }
    }

    if (Array.isArray(body)) {
      if (body.length === 0) return errorResponse(null, -32600, 'Invalid Request');
      const responses: JsonRpcResponse[] = [];
      for (const item of body) {
        const res = await withOwnerRpcResponse(()=>this.handleOne(item, ctx));
        if (res) responses.push(res);
      }
      return responses.length === 0 ? null : responses;
    }
    return withOwnerRpcResponse(()=>this.handleOne(body, ctx));
  }

  async handleOne(req: unknown, ctx: DispatchContext): Promise<JsonRpcResponse | null> {
    if (req === null || typeof req !== 'object' || Array.isArray(req)) {
      return errorResponse(null, -32600, 'Invalid Request');
    }
    const raw = req as JsonRpcRequest;
    const validId = raw.id === undefined || raw.id === null || typeof raw.id === 'string' ||
      (typeof raw.id === 'number' && Number.isFinite(raw.id));
    if (raw.jsonrpc !== '2.0' || typeof raw.method !== 'string' || !validId) {
      return errorResponse(validId ? raw.id ?? null : null, -32600, 'Invalid Request');
    }

    const id = (raw.id === undefined ? null : raw.id) as unknown;
    const method = raw.method;
    const isNotification = raw.id === undefined || raw.id === null;
    // These methods use named parameters. Reject malformed envelopes before
    // dispatch instead of silently turning them into an empty argument object.
    if (raw.params !== undefined && (raw.params === null || typeof raw.params !== 'object' || Array.isArray(raw.params))) {
      return isNotification ? null : errorResponse(id, -32602, 'Invalid params');
    }
    const params =
      raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params)
        ? (raw.params as Record<string, unknown>)
        : {};
    const capability: Capability = ctx.capability ?? 'host';
    let response: JsonRpcResponse | null = null;
    this.skillReads.markSeen(currentNativePrincipal()?.sessionId);

    try {
      assertOwnerRequestAuthority();
      switch (method) {
        case 'ping': {
          response = okResponse(id, {});
          break;
        }
        case 'initialize': {
          response = okResponse(id, {
            protocolVersion: '2025-03-26',
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: { name: 'codex-orchestrator', version: ctx.serverVersion },
            instructions: MCP_SERVER_INSTRUCTIONS,
          });
          break;
        }
        case 'notifications/initialized': {
          response = okResponse(id, { ok: true });
          break;
        }
        case 'tools/list': {
          response = okResponse(id, { tools: await this.tools.listAvailable(capability, ctx.host) });
          break;
        }
        case 'tools/call': {
          const name = typeof params['name'] === 'string' ? (params['name'] as string) : '';
          const args = params['arguments'] ?? {};

          if (!name) {
            response = okResponse(id, { isError: true, content: [{ type: 'text', text: 'Tool name is required' }] });
            break;
          }
          // has() applies capability filtering so operator-only tools look
          // like method-not-found to host callers (no leak of existence).
          if (!this.tools.has(name, capability)) {
            response = errorResponse(id, -32601, 'Method not found', { tool: name });
            break;
          }
          const result = await this.tools.dispatch(name, args, ctx.host, capability, ctx.engine ?? null, ctx.trace);
          const tool = name.trim();
          this.census.mcpTool(tool, ctx.engine ?? null);
          if (isToolError(result)) this.census.error('mcp', toolErrorCode(result));
          else {
            const slug = tool === 'skill_retrieve' ? validSlug(stringArg(args, 'slug'))
              : tool === 'resource_read' ? skillSlugFromUri(stringArg(args, 'uri')) : null;
            if (slug) this.census.skillRead(slug, ctx.engine ?? null);
            const manifest = tool === 'skill_retrieve' ? slug
              : tool === 'resource_read' ? skillManifestSlugFromUri(stringArg(args, 'uri')) : null;
            if (manifest) this.skillReads.recordRead(currentNativePrincipal()?.sessionId, manifest);
          }
          response = okResponse(id, result);
          break;
        }
        case 'resources/templates/list': {
          response = okResponse(id, { resourceTemplates: this.resources.listTemplates() });
          break;
        }
        case 'resources/list': {
          response = okResponse(id, {
            resources: await this.resources.list(ctx.host, ctx.engine ?? ENGINE_CODEX),
          });
          break;
        }
        case 'resources/read': {
          const uri = typeof params['uri'] === 'string' ? (params['uri'] as string) : '';

          if (!uri) {
            response = errorResponse(id, -32602, 'Invalid params', 'uri is required');
            break;
          }
          response = okResponse(id, await this.resources.read(uri, ctx.host, ctx.engine ?? ENGINE_CODEX));
          const slug = skillSlugFromUri(uri);
          if (slug) this.census.skillRead(slug, ctx.engine ?? null);
          const manifest = skillManifestSlugFromUri(uri);
          if (manifest) this.skillReads.recordRead(currentNativePrincipal()?.sessionId, manifest);
          break;
        }
        case 'resources/create': {
          const uri = typeof params['uri'] === 'string' ? (params['uri'] as string) : '';

          if (!uri) {
            response = errorResponse(id, -32602, 'Invalid params', 'uri is required');
            break;
          }
          response = okResponse(id, await this.resources.create(uri, params, ctx.host));
          break;
        }
        case 'resources/update': {
          const uri = typeof params['uri'] === 'string' ? (params['uri'] as string) : '';

          if (!uri) {
            response = errorResponse(id, -32602, 'Invalid params', 'uri is required');
            break;
          }
          response = okResponse(id, await this.resources.update(uri, params, ctx.host));
          break;
        }
        case 'resources/delete': {
          const uri = typeof params['uri'] === 'string' ? (params['uri'] as string) : '';

          if (!uri) {
            response = errorResponse(id, -32602, 'Invalid params', 'uri is required');
            break;
          }
          response = okResponse(id, await this.resources.delete(uri, ctx.host));
          break;
        }
        case 'prompts/list': {
          response = okResponse(id, { prompts: [] });
          break;
        }
        case 'prompts/get': {
          response = errorResponse(id, -32601, 'Method not found');
          break;
        }
        default:
          response = errorResponse(id, -32601, 'Method not found');
          break;
      }
    } catch (err) {
      const error = callerError(err, { method, hostId: ctx.host.id }, ctx.trace);
      this.census.error('mcp', typeof error['code'] === 'string' ? error['code'] : 'server_error');
      response = errorResponse(id, -32603, 'Internal error', error['message']);
    }

    if (isNotification) return null;
    return response;
  }
}

function isToolError(result: unknown): boolean {
  return typeof result === 'object' && result !== null && (result as { isError?: unknown }).isError === true;
}

/** The code of a failed tool call: the thrown error's, or what the dispatcher refused. */
function toolErrorCode(result: unknown): string {
  const code = (result as { structuredContent?: { error?: { code?: unknown } } }).structuredContent?.error?.code;
  if (typeof code === 'string') return code;
  const text = (result as { content?: Array<{ text?: unknown }> }).content?.[0]?.text;
  return typeof text === 'string' && text.startsWith('Invalid params') ? 'invalid_params' : 'tool_error';
}

function stringArg(args: unknown, key: string): string | null {
  const value = typeof args === 'object' && args !== null ? (args as Record<string, unknown>)[key] : undefined;
  return typeof value === 'string' ? value.trim() : null;
}

/** A slug-shaped key, or null: the census table caps at 400 keys. */
function validSlug(slug: string | null): string | null {
  return slug !== null && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(slug) ? slug : null;
}

/** `skill://<slug>` or `skill://<slug>/<path>` → slug; anything else → null. */
function skillSlugFromUri(uri: string | null): string | null {
  if (!uri?.startsWith('skill://')) return null;
  try {
    return validSlug(decodeURIComponent(uri.slice('skill://'.length).split('/')[0] ?? ''));
  } catch {
    return null;
  }
}

/** `skill://<slug>` (the manifest, not a support file) → slug; anything else → null. */
function skillManifestSlugFromUri(uri: string | null): string | null {
  const rest = uri?.startsWith('skill://') ? uri.slice('skill://'.length) : null;
  if (rest === null || rest.replace(/\/+$/, '').includes('/')) return null;
  return skillSlugFromUri(uri);
}

function okResponse(id: unknown, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function errorResponse(id: unknown, code: number, message: string, data?: unknown): JsonRpcResponse {
  const error: { code: number; message: string; data?: unknown } = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}
