/**
 * The Overview's Needs you reads, shared by the list and the page's verdict sentence so both say
 * the same counts (see needs-you.ts for what is counted). Every query is one the owning page or the
 * shell already runs, under the same key: no polling and no listener of its own. Construct it
 * during component init.
 */
import { createQuery } from "@tanstack/svelte-query";
import { fromStore } from "svelte/store";
import { authStore } from "#lib/stores/auth.ts";
import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
import { insecureApprovalsPendingQuery } from "#lib/api/overview.ts";
import { agentSessionsQueryOptions, type AgentSessionRow, type AgentSessionsResponse } from "#lib/api/agentSessions.ts";
import type { InsecureApprovalsPending } from "#lib/api/overview.ts";
import { accountsQuery } from "#lib/api/accounts.ts";
import { quotaStopsQuery } from "#lib/api/quota-stops.ts";
import { createRunnerStateQuery } from "#lib/api/runner.ts";
import { agentMessagingStateQuery } from "#lib/api/agentMessaging.ts";
import { stuckWakeUpsQuery } from "#lib/api/schedules.ts";
import { boardDisabled, inboxQueryOptions, waitingForYou, type InboxView } from "#lib/api/board.ts";
import { ApiError } from "#lib/api/client.ts";
import { keyQueryKeys, keysApi } from "#lib/api/keys.ts";
import { keyRequestsQuery } from "#lib/api/key-requests.ts";
import type { AdminApiKey } from "#lib/api/types.ts";
import { GATEWAY_SURFACES } from "../api-keys/gateway-model";
import { accountsSignal, agentsSignal, keysSignal, resetsSignal, runnerSignal } from "./needs-you-signals";
import { actionableRequests } from "../hosts/access-requests";
import { NEEDS_YOU_ACTION, needsYou, type NeedsYouId, type NeedsYouState, type Source } from "./needs-you";

export interface NeedsYouReads {
  readonly list: NeedsYouState;
  /** The waiting access requests, when this operator may read them and they are loaded. */
  readonly requests: InsecureApprovalsPending["requests"] | null;
  /** The agent sessions, when readable, loaded and agent sessions are switched on. */
  readonly sessions: readonly AgentSessionRow[] | null;
  /** The project questions that wait, when this operator may answer them, they are loaded and the board is on. */
  readonly inbox: InboxView | null;
  retry(): void;
}

export function createNeedsYou(): NeedsYouReads {
  const fleetStore = fromStore(useFleetEngines());
  const authState = fromStore(authStore);
  const auth = $derived(authState.current);
  const fleetState = $derived(fleetStore.current);

  const canReadHosts = $derived(auth.can("hosts.read"));
  const canReadAgents = $derived(auth.can("agent_portal.read"));
  const canReadStops = $derived(auth.can("agent_messaging.read"));
  // Fresh-start approvals and stuck wake-ups: only for an operator who may release them (D-12).
  const canRelease = $derived(auth.can("agent_messaging.read") && auth.can("agent_messaging.manage"));
  const canReadKeys = $derived(auth.can("auth.read_metadata"));
  // Board questions can only be addressed to someone who may take part (N5).
  const canAnswer = $derived(auth.can("projects.read") && auth.can("projects.participate"));

  // Same keys as the sidebar, Agents, Accounts and the background checks.
  const approvals = insecureApprovalsPendingQuery();
  const accounts = accountsQuery();
  const runner = createRunnerStateQuery();
  // Same key as the Accounts section; quota.stops.changed keeps it current.
  const stops = quotaStopsQuery(() => canReadStops);
  const sessions = createQuery<AgentSessionsResponse>(() => ({ ...agentSessionsQueryOptions(), enabled: canReadAgents }));
  // Same key as the Messaging page; agent_messaging.queue.changed keeps it current.
  const messaging = agentMessagingStateQuery(() => canRelease);
  // schedules.changed keeps it current.
  const wakes = stuckWakeUpsQuery(() => canRelease);
  // Same key as the Projects badge and the Questions page; question changes keep it current.
  const inbox = createQuery(() => inboxQueryOptions(canAnswer));

  // Same key as the API keys page; api_key_request.changed keeps it current.
  const keyRequests = keyRequestsQuery(() => canReadKeys);
  // The server keeps the app keys per API: same four keys as the API keys page; apikey.updated keeps them current.
  const keyLists = GATEWAY_SURFACES.map(({ keys: engine }) => createQuery<AdminApiKey[]>(() => ({ queryKey: keyQueryKeys.list(engine), queryFn: () => keysApi.list(engine), enabled: canReadKeys })));
  const appKeys = $derived.by((): Readable<AdminApiKey[]> => {
    const failed = keyLists.find((query) => query.isError);
    const loaded = keyLists.every((query) => query.data !== undefined);
    return { isPending: !loaded, isError: !!failed, error: failed?.error, data: loaded ? keyLists.flatMap((query) => query.data ?? []) : undefined };
  });

  type Readable<D> = { isPending: boolean; isError: boolean; error?: unknown; data: D | undefined };
  function read<D, T>(allowed: boolean, query: Readable<D>, pick: (data: D) => T): Source<T> {
    if (!allowed) return { status: "hidden" };
    if (query.isError && query.error instanceof ApiError && query.error.status === 403) return { status: "denied" };
    if (query.isError) return { status: "error" };
    if (query.data === undefined) return { status: "pending" };
    return { status: "ok", value: pick(query.data) };
  }

  const list = $derived(
    needsYou({
      // Only requests whose host still waits, unexpired: the rule of the access box and every other count.
      approvals: read(canReadHosts, approvals, (data) => actionableRequests(data.requests).length),
      agents: sessions.data?.enabled === false
        ? { status: "hidden" }
        : read(canReadAgents, sessions, (data) => agentsSignal(data.sessions ?? [])),
      runner: read(auth.can("admin.read"), runner, (data) => runnerSignal(data.runner, fleetState.enabled)),
      accounts: read(auth.can("auth.read_metadata"), accounts, (data) => accountsSignal(data.accounts ?? [], fleetState.isEnabled, auth.can("auth.login"))),
      keys: read(canReadKeys, appKeys, (data) => keysSignal(data)),
      keyRequests: read(canReadKeys, keyRequests, (data) => data.requests?.length ?? 0),
      resets: read(auth.can("auth.read_metadata"), accounts, (data) => resetsSignal(data.accounts ?? [], fleetState.isEnabled)),
      stops: read(canReadStops, stops, (data) => data.actionable_count ?? data.open_count ?? 0),
      freshStarts: read(canRelease, messaging, (data) => data.needs_fresh_start ?? 0),
      wakes: read(canRelease, wakes, (data) => data.needs_operator ?? 0),
      // A switched-off board asks nobody anything: hidden, not failed.
      questions: boardDisabled(inbox.error) ? { status: "hidden" } : read(canAnswer, inbox, (data) => waitingForYou(data.counts)),
      // What this operator may not act on is a neutral notice, never a count (D-8).
      act: Object.fromEntries((Object.keys(NEEDS_YOU_ACTION) as NeedsYouId[]).map((id) => [id, auth.can(NEEDS_YOU_ACTION[id])])),
    }),
  );

  return {
    get list() { return list; },
    get requests() { return canReadHosts && approvals.data ? (approvals.data.requests ?? []) : null; },
    get sessions() { return canReadAgents && sessions.data && sessions.data.enabled !== false ? (sessions.data.sessions ?? []) : null; },
    get inbox() { return canAnswer && inbox.data && !inbox.isError ? inbox.data : null; },
    retry() {
      const refetch: Record<NeedsYouId, () => unknown> = {
        approvals: () => approvals.refetch(),
        agents: () => sessions.refetch(),
        runner: () => runner.refetch(),
        accounts: () => accounts.refetch(),
        keys: () => Promise.all(keyLists.filter((query) => query.isError).map((query) => query.refetch())),
        keyRequests: () => keyRequests.refetch(),
        resets: () => accounts.refetch(),
        stops: () => stops.refetch(),
        freshStarts: () => messaging.refetch(),
        wakes: () => wakes.refetch(),
        questions: () => inbox.refetch(),
      };
      for (const entry of list.failed) void refetch[entry.id]();
    },
  };
}
