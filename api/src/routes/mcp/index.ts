import { slopJobsService } from '../../services/slop-jobs.js';
import { browserService } from '../../services/browser.js';
import { callService } from '../../services/calls/service.js';
import { ProjectChangelogService } from '../../services/project-changelog.js';
import {addOwnerResponseProof} from '../../control-plane/state/runtime.js';
import { requireOwnerRuntime } from '../../control-plane/state/runtime.js';
import { ownedNativeSession,ownedEngineState } from '../../control-plane/state/messaging.js';
import { withNativePrincipal } from '../../control-plane/state/native-principal.js';
import { assertHostNotExpired, recordHostContact } from '../../services/host-lifecycle.js';
import { HostSpawnService } from '../../services/host-spawn.js';
import { createAgentMessagingService } from '../../services/agent-messaging.js';
/**
 * MCP transport routes.
 *
 * GET /mcp — probe. Returns 405 with body `"POST only, JSON-RPC 2.0"`.
 * When `MCP_ALLOW_REQUEST_HOST_ORIGIN=false` (default), any browser-style
 * request that supplies an Origin header is rejected with 403 (the allow
 * list is empty by default).
 *
 * POST /mcp — JSON-RPC 2.0 dispatcher. Accepts an mcp-session token in
 * Authorization: Bearer, falling back to a host API key for compatibility
 * with cdx/clx clients that go straight from auth to MCP. Both pass the host
 * decision of `/auth` (`app.admitHost`).
 */
import { SchedulesService } from '../../services/schedules.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import type { RouteContext } from '../index.js';
import { raw } from '../../http/reply.js';
import { ForbiddenError, UnauthorizedError } from '../../http/errors.js';
import { extractApiKey } from '../../util/api-key-helpers.js';
import { resolveRequestEngine } from '../../util/engine-resolution.js';
import { ENGINE_CODEX } from '../../util/engine.js';

import { McpSessionService } from '../../services/mcp-session.js';
import { McpMemoriesService } from '../../services/mcp-memories.js';
import { SharedMemoriesService } from '../../services/shared-memories.js';
import { SecretsService } from '../../services/secrets.js';
import { HostProjectsService } from '../../services/host-projects.js';
import { HostSkillsService } from '../../services/host-skills.js';
import { McpToolsRegistry, type Capability } from '../../services/mcp-tools.js';
import { McpFsTools } from '../../services/mcp-fs.js';
import { McpResourcesService } from '../../services/mcp-resources.js';
import { McpServer } from '../../services/mcp-server.js';
import { GitDirectorNotifications } from '../../services/git-director/notifications.js';
import { GitDirectorService } from '../../services/git-director.js';
import { AgentTransfersService } from '../../services/agent-transfers.js';
import { createRunnerGitDirectorJudge } from '../../services/git-director-judge.js';
import { createRunnerClaudeAdapter } from '../../services/adapters/runner-claude.js';
import { createRunnerValidationService } from '../../services/runner-validation.js';
import { ProviderAccountsService } from '../../services/provider-accounts.js';
import { createAuthTrafficVerifier } from '../../services/auth-traffic-verification.js';
import { SettingsService } from '../../services/settings.js';
import { FeedbackService } from '../../services/feedback.js';
import { BoardService } from '../../services/board/index.js';
import { sharedLegacyToolUse } from '../../services/board/compat/usage.js';
import { publishImportProgress } from '../../services/board/events.js';
import { createWorkflowsService } from '../agent-messaging/workflows.js';
import { ApiKeyRequestCalls } from '../../services/api-key-requests/agent-calls.js';
import type { PlanPortalSender } from '../../services/plans/portal.js';
import { PlansService } from '../../services/plans.js';
import { createAgentPortalService } from '../../services/agent-portal.js';
import { ENGINE_CLAUDE } from '../../util/engine.js';
import { assertHostEngineEnabled } from '../../services/host-engine-policy.js';
import { readFleetEngineState } from '../../services/engine-switch.js';
import type { Host } from '../../db/schema.js';

export async function registerMcpRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  const sessions = new McpSessionService(ctx.db);
  const memories = new McpMemoriesService(ctx.db);
  const sharedMemories = new SharedMemoriesService(ctx.db);
  const projects = new HostProjectsService(ctx.db, { presenceFreshSeconds: ctx.env.AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS });
  const skills = new HostSkillsService(ctx.db);

  // fs_* tools are only registered when MCP_FS_ROOT points at an existing
  // directory. Other operator tools are independent of the filesystem root.
  const fsRootRaw = (ctx.env as { MCP_FS_ROOT?: string }).MCP_FS_ROOT;
  let fsTools: McpFsTools | undefined;
  if (fsRootRaw && fsRootRaw.trim()) {
    const abs = resolvePath(fsRootRaw.trim());
    if (existsSync(abs) && statSync(abs).isDirectory()) {
      fsTools = new McpFsTools({
        root: abs,
        maxReadBytes: Number((ctx.env as { MCP_FS_MAX_READ_BYTES?: number }).MCP_FS_MAX_READ_BYTES) || 1024 * 1024,
        maxListEntries: Number((ctx.env as { MCP_FS_MAX_LIST_ENTRIES?: number }).MCP_FS_MAX_LIST_ENTRIES) || 1000,
        maxSearchHits: Number((ctx.env as { MCP_FS_MAX_SEARCH_HITS?: number }).MCP_FS_MAX_SEARCH_HITS) || 200,
      });
    }
  }

  // The secrets service needs the access log: `secret_get` writes its own audit
  // row, carrying the slug and failing closed, rather than relying on the
  // generic tools/call row McpServer logs on a best-effort basis.
  const secrets = new SecretsService({ db: ctx.db, keyring: ctx.keyring });

  // Git Director. The judge is deliberately allowed to be null: with no runner
  // configured `createRunnerClaudeAdapter` returns null, the factory below
  // returns null in turn, and every contended decision falls back to the
  // deterministic verdict. A fleet with no inference reachable still arbitrates
  // merges — it just does it by policy alone.
  const runnerValidation = createRunnerValidationService({ db: ctx.db, keyring: ctx.keyring });
  const gitDirectorTraffic = createAuthTrafficVerifier({
    db: ctx.db,
    runnerValidation,
    engine: ENGINE_CLAUDE,
    log: app.log,
    // Same account choice as every other server-side run (`server-account-lease.ts`).
    pool: { accounts: new ProviderAccountsService(ctx.db, ctx.keyring) },
  });
  const taskMessaging = createAgentMessagingService(ctx.db, ctx.env, ctx.keyring);
  const gitDirector = new GitDirectorService({
    notifications: new GitDirectorNotifications(taskMessaging),
    db: ctx.db,
    settings: new SettingsService(ctx.db),
    freshSeconds: ctx.env.AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS,
    cloneArchiveDays: ctx.env.GIT_DIRECTOR_CLONE_ARCHIVE_DAYS,
    judge: createRunnerGitDirectorJudge({
      adapter: createRunnerClaudeAdapter({
        env: ctx.env,
        getAuthSnapshot: gitDirectorTraffic.getAuthSnapshot,
        onExecSuccess: gitDirectorTraffic.recordExecSuccess,
        releaseAuthSnapshot: gitDirectorTraffic.releaseSnapshot,
      }),
    }),
  });

  // The project board (card #3): its tools, the 1.0 adapters and their usage counter.
  const board = new BoardService({ db: ctx.db, storageRoot: ctx.env.DATA_ROOT, progress: publishImportProgress });
  const boardUsage = sharedLegacyToolUse(new SettingsService(ctx.db), (err) => app.log.warn({ err }, 'board legacy tool counter'));

  const transfers = new AgentTransfersService({
    db: ctx.db,
    settings: new SettingsService(ctx.db),
    dataRoot: ctx.env.DATA_ROOT ?? '/app/storage',
  });

  const workflows = createWorkflowsService(ctx, taskMessaging);
  const resources = new McpResourcesService({ memories, sharedMemories, projects, skills, workflows, board });
  // One question in the calling agent's portal conversation, sent as that agent.
  const askInPortal: PlanPortalSender = (sessionId, bridge, event) =>
    createAgentPortalService(ctx.db, ctx.env, ctx.keyring).addAgentEvent(sessionId, bridge.token, { clientEventId: event.clientEventId, type: 'waiting_input', source: 'bridge', payload: event.payload }, bridge.hostId);
  const tools = new McpToolsRegistry({
    feedback: new FeedbackService(ctx.db, ctx.keyring),
    hostSpawn: new HostSpawnService(ctx),
    schedules: new SchedulesService(ctx.db, ctx.keyring),
    taskMessaging,
    memories,
    sharedMemories,
    projects,
    skills,
    resources,
    fs: fsTools,
    secrets,
    gitDirector,
    board,
    boardUsage,
    transfers,
    workflows,
    slopJobs: slopJobsService(ctx),
    browser: browserService(ctx),
    calls: callService(ctx),
    changelog: new ProjectChangelogService(ctx.db),
    apiKeyRequests: new ApiKeyRequestCalls({
      db: ctx.db,
      keyring: ctx.keyring,
      publicBaseUrl: ctx.env.PUBLIC_BASE_URL,
      portal: askInPortal,
    }),
    plans: new PlansService({
      db: ctx.db,
      keyring: ctx.keyring,
      publicBaseUrl: ctx.env.PUBLIC_BASE_URL,
      // Plan event notices (card #2 §4.4) ride the bus as server notices.
      notify: (addressIds, content, noticeId) => taskMessaging.noticeAddresses(addressIds, content, noticeId),
      // A decision batch is one prompt in the coordinator's portal conversation, sent as that agent.
      portal: askInPortal,
    }),
  }, { enforceSchema: ctx.env.MCP_SCHEMA_ENFORCE, log: app.log });
  const server = new McpServer(tools, resources);

  const operatorToken = Buffer.from((ctx.env.MCP_OPERATOR_TOKEN ?? '').trim());

  function detectCapability(req: FastifyRequest): Capability {
    const token = /^Bearer[ \t]+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!token || operatorToken.length === 0) return 'host';
    const candidate = Buffer.from(token);
    return candidate.length === operatorToken.length && timingSafeEqual(candidate, operatorToken) ? 'operator' : 'host';
  }

  async function resolveHost(req: FastifyRequest, capability: Capability): Promise<Host | null> {
    const headers = req.headers as Record<string, string | string[] | undefined>;
    let key: string | null;
    let hostLookupReq = req;
    if (capability === 'operator') {
      const xk = headers['x-api-key'];
      key = typeof xk === 'string' && xk.trim() ? xk.trim() : Array.isArray(xk) && xk[0] ? xk[0].trim() : null;
      // app.resolveHostFromKey() re-derives the key from req.headers via
      // extractApiKey(), which would pick the operator bearer again; strip
      // Authorization so it falls through to X-Api-Key like we just did.
      hostLookupReq = { headers: { ...headers, authorization: undefined } } as FastifyRequest;
    } else {
      key = extractApiKey(headers);
    }
    if (!key) return null;
    const fromSession = await sessions.verify(key);
    if (fromSession) return fromSession;
    return app.resolveHostFromKey(hostLookupReq);
  }

  // Every branch that answers through `reply` returns it. An async handler that
  // resolves to undefined after send() makes Fastify send a second time while
  // the async onSend hooks are still running, and the uncaught
  // ERR_HTTP_HEADERS_SENT that follows terminates the API process.

  // GET /mcp — probe (advisory only).
  app.get('/mcp', async (req, reply) => {
    const origin = (req.headers['origin'] ?? '') as string;
    if (!ctx.env.MCP_ALLOW_REQUEST_HOST_ORIGIN && origin) {
      return raw(reply).code(403).header('content-type', 'text/plain').send('Origin not allowed');
    }
    reply.header('Allow', 'POST');
    return raw(reply).code(405).header('content-type', 'text/plain').send('POST only, JSON-RPC 2.0');
  });

  // POST /mcp — JSON-RPC dispatch.
  app.post('/mcp', async (req, reply) => {
    const origin = (req.headers['origin'] ?? '') as string;
    if (!ctx.env.MCP_ALLOW_REQUEST_HOST_ORIGIN && origin) {
      return raw(reply).code(403).type('application/json').send(JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32099, message: 'Origin not allowed' },
        id: null,
      }));
    }

    const capability = detectCapability(req);
    let host = await resolveHost(req, capability);
    if (!host) {
      throw new UnauthorizedError('Invalid MCP credential', 'invalid_mcp_credential');
    }
    // Large communicator MCP uploads use HTTPS rather than control frames.
    // Bind their bearer to the signed host key just as the WebSocket dispatcher
    // does; this transport never grants operator capabilities.
    if (req.headers['x-cxx-communicator'] === '1') {
      const transportHost = await app.resolveHostFromKey({
        headers: { ...req.headers, authorization: undefined },
      } as FastifyRequest);
      if (!transportHost || transportHost.id !== host.id || capability !== 'host') {
        throw new UnauthorizedError(
          'MCP credential does not belong to this communicator host',
          'communicator_mcp_host_mismatch',
        );
      }
    }
    if (host.status && host.status !== 'active') {
      throw new ForbiddenError(`Host ${host.status}`, `host_${host.status}`);
    }
    // The operator bearer stands for an operator, whose machine is not the
    // host the key selects: address and window rules are about that host.
    if (capability === 'operator') assertHostNotExpired(host);
    else host = await app.admitHost(req, host);

    const body = req.body;
    // `isEngine(header) ? header : ENGINE_CODEX` used to live here, so
    // `X-Engine: gemini` ran the request against Codex without a word — while
    // `/auth` rejected that exact value. Both sides share one strict resolver
    // now: a malformed header is a validation error, never a silent Codex.
    //
    // An *omitted* header still resolves to Codex, unchanged. That default is
    // load-bearing for deployed wrappers, and a Claude-only host still gets a
    // 403 `engine_disabled` from the check below rather than being quietly
    // re-pointed at the engine it happens to have enabled.
    const engine = resolveRequestEngine(req, undefined, { fallback: ENGINE_CODEX });
    assertHostEngineEnabled(host, engine, await readFleetEngineState(ctx.db));
    host = await recordHostContact(ctx.db, host);
    req.authHost = host;
    const sessionHeader=req.headers['x-agent-session-id'],bridgeHeader=req.headers['x-agent-bridge-token'];
    let nativePrincipal:{sessionId:string;bridgeToken:string}|undefined;
    if(sessionHeader!==undefined||bridgeHeader!==undefined){
      if(typeof sessionHeader!=='string'||typeof bridgeHeader!=='string'||!sessionHeader||!bridgeHeader)throw new UnauthorizedError('Paired native session credentials required','agent_bridge_unauthorized');
      const owner=requireOwnerRuntime(ctx.db),{session}=ownedNativeSession(owner.state.snapshot(),sessionHeader,bridgeHeader);
      if(session.hostId!==host.id||session.engine!==engine)throw new ForbiddenError('Native session does not belong to this MCP host and engine','agent_bridge_host_mismatch');
      nativePrincipal={sessionId:sessionHeader,bridgeToken:bridgeHeader};
    }
    addOwnerResponseProof('mcp-engine',snapshot=>{const current=snapshot.hosts.get(host.id);if(!current)throw new UnauthorizedError('Host revoked');assertHostEngineEnabled(current,engine,ownedEngineState(snapshot));});
    if(nativePrincipal){const proof=nativePrincipal;addOwnerResponseProof('mcp-native',snapshot=>{const {session}=ownedNativeSession(snapshot,proof.sessionId,proof.bridgeToken);if(session.hostId!==host.id||session.engine!==engine)throw new UnauthorizedError('Native binding changed');});}
    const dispatch=()=>server.handlePayload(body, {
      host,
      serverVersion: '2.0.0',
      capability,
      engine,
      trace: { requestId: req.id, log: req.log },
    });
    const result=await (nativePrincipal?withNativePrincipal(nativePrincipal,dispatch):dispatch());

    if (result === null) {
      return raw(reply).code(202).send();
    }

    return raw(reply).type('application/json').code(200).send(JSON.stringify(result));
  });
}
