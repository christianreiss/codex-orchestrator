/** The agent's side of key requests over MCP: who calls, the portal question and what comes back. */
import type { Host } from '../../db/schema.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { currentNativePrincipal } from '../../control-plane/state/native-principal.js';
import { ApiKeyRequestsService, type ApiKeyRequestsDeps, type FiledRequest, type KeyRequestCaller } from '../api-key-requests.js';
import type { ApiSurfaceId } from '../api-surfaces.js';
import { nativePlanCaller } from '../plans.js';
import { sendKeyRequestQuestion, type KeyRequestPortalSender } from './portal.js';

export class ApiKeyRequestCalls {
  private readonly service: ApiKeyRequestsService;
  constructor(private readonly deps: ApiKeyRequestsDeps & { portal?: KeyRequestPortalSender }) {
    this.service = new ApiKeyRequestsService(deps);
  }

  private snapshot() {
    return ownerRuntimeFor(this.deps.db).state.snapshot();
  }
  private caller(host: Pick<Host, 'id'>): KeyRequestCaller {
    const agent = nativePlanCaller(this.snapshot());
    // A session bound on another host never speaks for this one.
    return { host, agent: agent?.hostId === host.id ? agent : null };
  }

  async request(
    args: { api: string; name: string; purpose: string; secret_slug?: string; expires_at?: string | null; request_id: string },
    host: Pick<Host, 'id'>,
  ): Promise<Record<string, unknown>> {
    const caller = this.caller(host);
    return this.asked(caller, await this.service.request(
      { api: args.api as ApiSurfaceId, name: args.name, purpose: args.purpose, secretSlug: args.secret_slug, expiresAt: args.expires_at, requestId: args.request_id },
      caller,
    ));
  }

  async replace(
    args: { replaces: string; reason: string; secret_slug?: string; expires_at?: string | null; request_id: string },
    host: Pick<Host, 'id'>,
  ): Promise<Record<string, unknown>> {
    const caller = this.caller(host);
    return this.asked(caller, await this.service.replace(
      { replaces: args.replaces, reason: args.reason, secretSlug: args.secret_slug, expiresAt: args.expires_at, requestId: args.request_id },
      caller,
    ));
  }

  /** The operator's question for a new request, and the answer to the agent. */
  private async asked(caller: KeyRequestCaller, { row, created }: FiledRequest): Promise<Record<string, unknown>> {
    const native = currentNativePrincipal();
    if (created && caller.agent && native)
      await sendKeyRequestQuestion(this.deps.portal, this.snapshot(), { sessionId: native.sessionId, token: native.bridgeToken, hostId: caller.agent.hostId }, row, this.service.replacedKey(row));
    return {
      ...this.service.agentView(row),
      replayed: !created,
      next: caller.agent
        ? 'Keep working; an APIKEY/1 message brings the decision.'
        : 'This session has no agent address, so no message can reach it: check api_key_request_status.',
    };
  }

  status(id: string | undefined, host: Pick<Host, 'id'>): Record<string, unknown> {
    return { requests: this.service.listOwn(this.caller(host), id).map((row) => this.service.agentView(row)) };
  }
}
