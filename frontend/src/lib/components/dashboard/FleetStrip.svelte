<script lang="ts">
  /**
   * The Overview's activity figures (Direction B, after quota): hosts online and live agents working,
   * each with a status bar of its parts, accounts usable and the credential check, as one
   * `FigureRow` (operator decision 2026-12-16: the numbers are said here once, not again in the
   * verdict sentence). What needs the operator is said in the verdict sentence and Needs you; the
   * figures only count, in ink, and link to their owner. The credential check is `RunnerStatus`.
   *
   * A signal this operator may not read is left out (and not requested), a pending one shows a
   * placeholder, a failed one "—" with one line naming it and Retry, a refused one "No access"
   * with the capability, without Retry (INT-7); a stale one says it is the last known value.
   * Every query is one the owning page or Needs you already runs, under the same key.
   */
  import { resolve } from "$app/paths";
  import { createQuery } from "@tanstack/svelte-query";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { InfoIcon, WarningIcon } from "#lib/verdict/tone-icons.ts";
  import { Figure, FigureRow, StackBar } from "#lib/components/page/index.ts";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { accessDenied, type AccessDenial } from "#lib/api/access-denied.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { hostsListQueryOptions, hostStatusKind } from "#lib/api/hosts.ts";
  import type { HostsListResponse } from "#lib/api/types.ts";
  import { agentSessionsQueryOptions, type AgentSessionsResponse } from "#lib/api/agentSessions.ts";
  import { accountsQuery } from "#lib/api/accounts.ts";
  import { enginePools } from "#lib/components/accounts/account-state.ts";
  import { accountCounts, agentBreakdown, hostBreakdown } from "./overview";
  import RunnerStatus from "./RunnerStatus.svelte";
  import { NEEDS_YOU_ACTION } from "./needs-you";

  type Props = {
    /** Reads whose failure another region of the page already names with its Retry: the strip shows "—" for them and no second line. */
    namedElsewhere?: ReadonlyArray<"hosts" | "agents" | "accounts" | "runner">;
  };
  let { namedElsewhere = [] }: Props = $props();

  const auth = $derived($authStore);
  const fleet = useFleetEngines();
  const canHosts = $derived(auth.can("hosts.read"));
  const canAgents = $derived(auth.can("agent_portal.read"));
  const canAccounts = $derived(auth.can("auth.read_metadata"));
  const canRunner = $derived(auth.can("admin.read"));

  const hosts = createQuery<HostsListResponse>(() => ({ ...hostsListQueryOptions(), enabled: canHosts }));
  const accounts = accountsQuery();
  const sessions = createQuery<AgentSessionsResponse>(() => ({ ...agentSessionsQueryOptions(), enabled: canAgents }));

  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => { now = Date.now(); }, 30_000);
    return () => clearInterval(timer);
  });

  type Readable<D> = { isPending: boolean; isError: boolean; error?: unknown; data: D | undefined; refetch: () => unknown };
  type Problem = { id: string; what: string; denied: AccessDenial | null; stale: boolean; retry: () => unknown };
  type State = "ok" | "pending" | "error" | "denied";

  /** A read's state for its figure: the figure once there is data, else pending, refused or failed. */
  function stateOf<D>(query: Readable<D>): State {
    if (query.data !== undefined) return "ok";
    if (!query.isError) return "pending";
    return accessDenied(query.error) ? "denied" : "error";
  }
  function problem<D>(id: string, what: string, query: Readable<D>): Problem | null {
    if (!query.isError) return null;
    return { id, what, denied: accessDenied(query.error), stale: query.data !== undefined, retry: query.refetch };
  }

  const hostParts = $derived(hosts.data ? hostBreakdown((hosts.data.hosts ?? []).map((host) => hostStatusKind(host, now))) : null);
  const agentsOff = $derived(sessions.data?.enabled === false);
  // Agents waiting for an operator take the warning tone only for one who can answer them, as in
  // Needs you; for the others they are a plain part in words (D-8, C1).
  const canAnswer = $derived(auth.can(NEEDS_YOU_ACTION.agents));
  const agentParts = $derived.by(() => {
    if (!sessions.data || agentsOff) return null;
    const parts = agentBreakdown(sessions.data.sessions ?? [], now);
    if (canAnswer) return parts;
    return { ...parts, segments: parts.segments.map((part) => (part.id === "needs-you" ? { ...part, label: "waiting for an operator", tone: "muted" as const } : part)) };
  });
  const accountParts = $derived(accounts.data ? accountCounts(enginePools((accounts.data.accounts ?? []).filter((account) => $fleet.isEnabled(account.engine)))) : null);

  const failures = $derived([
    canHosts ? problem("hosts", "hosts", hosts) : null,
    canAgents ? problem("agents", "agent sessions", sessions) : null,
    canAccounts ? problem("accounts", "accounts", accounts) : null,
  ].filter((entry): entry is Problem => entry !== null && !namedElsewhere.includes(entry.id as never)));
</script>

<!-- One figure: a number linking to its owner, or a state in words at body size, never a made-up 0 (INT-6, INT-7). -->
{#snippet figureValue(state: State, href: string, value: string | null, word: string | null, what: string)}
  {#if state === "pending"}
    <span role="status" aria-label={`Loading ${what}`}><Skeleton class="h-6 w-16" /></span>
  {:else if state === "error"}
    <span class="text-muted-foreground" data-testid="figure">—<span class="sr-only"> (could not load)</span></span>
  {:else if state === "denied"}
    <span class="text-body font-medium" data-testid="state-word">No access</span>
  {:else if word !== null}
    <a href={href} class="rounded text-body font-medium underline-offset-2 outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center" data-testid="state-word">{word}</a>
  {:else}
    <a href={href} class="rounded whitespace-nowrap outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center" data-testid="figure">{value}</a>
  {/if}
{/snippet}

{#if canHosts || canAgents || canAccounts || canRunner}
  <FigureRow label="Fleet at a glance" testId="fleet-health" class="gap-x-12 gap-y-5">
    {#if canHosts}
      {@const st = stateOf(hosts)}
      {@const none = hostParts?.total === 0}
      <Figure label={none ? "Hosts" : "Hosts online"} testId="health-hosts" state={st}>
        {@render figureValue(st, resolve("hosts"), hostParts ? `${hostParts.online} of ${hostParts.total}` : null, none ? "No hosts registered" : null, "hosts")}
        {#snippet extra()}{#if hostParts && !none}<dd><StackBar parts={hostParts.segments} testId="hosts-bar" /></dd>{/if}{/snippet}
      </Figure>
    {/if}
    {#if canAgents}
      {@const st = stateOf(sessions)}
      {@const word = agentsOff ? "Agent sessions are off" : agentParts && !agentParts.live ? "None live" : null}
      <Figure label={word ? "Agents" : "Live agents working"} testId="health-agents" state={st}>
        {@render figureValue(st, agentsOff ? resolve("settings#agent-sessions") : resolve("agents"), agentParts ? `${agentParts.working} of ${agentParts.live}` : null, word, "agents")}
        {#snippet extra()}{#if agentParts && agentParts.live}<dd><StackBar parts={agentParts.segments} testId="agents-bar" /></dd>{/if}{/snippet}
      </Figure>
    {/if}
    {#if canAccounts}
      {@const st = stateOf(accounts)}
      {@const none = accountParts?.total === 0}
      <Figure label={none ? "Accounts for switched-on engines" : $fleet.known ? "Accounts usable" : "Stored accounts usable"} testId="health-accounts" state={st}>
        {@render figureValue(st, resolve("accounts"), accountParts ? `${accountParts.usable} of ${accountParts.total}` : null, none ? "No accounts" : null, "accounts")}
      </Figure>
    {/if}
    {#if canRunner}<RunnerStatus />{/if}
  </FigureRow>
  {#each failures as failure (failure.id)}
    {#if failure.denied}
      <!-- A 403 does not change on retry: "No access", with what is missing, and no Retry (INT-7). -->
      <p class="mt-2 text-body-sm text-muted-foreground" role="status" data-testid="fleet-problem-{failure.id}">No access to {failure.what}: {failure.denied.capability ? `needs ${failure.denied.capability}` : "your role does not allow this"}.</p>
    {:else if failure.stale}
      <!-- The last known figure stays and the next refresh repairs it: polite and muted, like the stale quota pace (C-8). -->
      <p class="mt-2 flex flex-wrap items-center gap-2 text-body-sm text-muted-foreground" role="status" data-testid="fleet-problem-{failure.id}">
        <InfoIcon class="h-4 w-4 shrink-0" aria-hidden="true" data-glyph="info" />
        Last known; {failure.what} did not refresh.
        <Button size="sm" variant="outline" onclick={() => failure.retry()}>Retry</Button>
      </p>
    {:else}
      <p class="mt-2 flex flex-wrap items-center gap-2 text-body-sm text-warning" role="alert" data-testid="fleet-problem-{failure.id}">
        <WarningIcon class="h-4 w-4 shrink-0" aria-hidden="true" data-glyph="warning" />
        Could not load {failure.what}.
        <Button size="sm" variant="outline" onclick={() => failure.retry()}>Retry</Button>
      </p>
    {/if}
  {/each}
{/if}
