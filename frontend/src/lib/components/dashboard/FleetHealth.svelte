<script lang="ts">
  /**
   * The Overview's fleet tier: one bounded band with a cell per fleet question (EX-1). Hosts: how
   * many, how many online now, how many need attention by the Hosts page's own rule. Agents: how
   * many are live and working, by the Agents list's liveness. Accounts: how many can take work and
   * how many sign-ins need attention, for switched-on engines (Accounts' pools). Credential check:
   * the runner's state and its engines. Each cell links to its owner; a signal this operator may
   * not read is left out (and not requested), a pending one shows a placeholder and a failed one
   * says so: never 0.
   *
   * One grammar per cell: heading, figure, one plain line, one consequence line. Figures are always
   * ink; only the consequence line takes `warning`/`destructive`, and it is a link only where it
   * leads somewhere narrower than the heading (the Hosts attention filter). A state that is a word,
   * not a number ("Not configured"), is set at heading size, never as a figure.
   *
   * Every query here is one the owning page or Needs you already runs, under the same key.
   */
  import { resolve } from "$app/paths";
  import { createQuery } from "@tanstack/svelte-query";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { Timestamp } from "#lib/components/page/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { accessDenied } from "#lib/api/access-denied.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { hostsListQueryOptions, hostStatusKind } from "#lib/api/hosts.ts";
  import type { HostsListResponse } from "#lib/api/types.ts";
  import { insecureApprovalsPendingQuery } from "#lib/api/overview.ts";
  import { agentSessionsQueryOptions, type AgentSessionsResponse } from "#lib/api/agentSessions.ts";
  import { accountsQuery } from "#lib/api/accounts.ts";
  import { createRunnerStateQuery } from "#lib/api/runner.ts";
  import { attentionCount, hostAttention } from "#lib/components/hosts/hostAttention.ts";
  import { enginePools } from "#lib/components/accounts/account-state.ts";
  import { countNeedsOperator } from "#lib/agents/inbox.ts";
  import { accountCounts, agentCounts, runnerSummary } from "./overview";

  const auth = $derived($authStore);
  const fleet = useFleetEngines();
  const canHosts = $derived(auth.can("hosts.read"));
  const canAgents = $derived(auth.can("agent_portal.read"));
  const canAccounts = $derived(auth.can("auth.read_metadata"));
  const canRunner = $derived(auth.can("admin.read"));

  // Without `hosts.read` the cell is not shown, so the list is not requested either (it would answer 403).
  const hosts = createQuery<HostsListResponse>(() => ({ ...hostsListQueryOptions(), enabled: canHosts }));
  const approvals = insecureApprovalsPendingQuery();
  const accounts = accountsQuery();
  const runner = createRunnerStateQuery();
  const sessions = createQuery<AgentSessionsResponse>(
    () => ({ ...agentSessionsQueryOptions(), enabled: canAgents }),
  );

  // Offline and an expiring access window are judged against the clock, as on Hosts.
  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => { now = Date.now(); }, 30_000);
    return () => clearInterval(timer);
  });

  type Cell<T> = { status: "pending" } | { status: "error"; retry: () => unknown; error: unknown } | { status: "ok"; value: T; stale: boolean; retry: () => unknown };
  type Readable<D> = { isPending: boolean; isError: boolean; error?: unknown; data: D | undefined; refetch: () => unknown };
  function cell<D, T>(query: Readable<D>, pick: (data: D) => T): Cell<T> {
    if (query.data !== undefined) return { status: "ok", value: pick(query.data), stale: query.isError, retry: query.refetch };
    return query.isError ? { status: "error", retry: query.refetch, error: query.error } : { status: "pending" };
  }

  // A request counts while it is pending, unexpired and its host still polls (the Hosts page's rule).
  const waiting = $derived(new Set(
    ((approvals.data?.requests ?? []) as Array<{ host_id: number; status: string; live?: boolean; expires_at?: string | null }>)
      .filter((r) => r.status === "pending" && r.live !== false && (!r.expires_at || Date.parse(r.expires_at) > now))
      .map((r) => r.host_id),
  ));
  const hostCell = $derived(cell(hosts, (data) => {
    const list = data.hosts ?? [];
    return {
      total: list.length,
      online: list.filter((host) => hostStatusKind(host, now) === "online").length,
      attention: list.filter((host) => attentionCount(hostAttention(host, { pendingApproval: waiting.has(host.id), disabledEngines: $fleet.disabled, now })) > 0).length,
    };
  }));
  const agentCell = $derived(cell(sessions, (data) => ({
    off: data.enabled === false,
    ...agentCounts(data.sessions ?? [], now),
    waiting: countNeedsOperator(data.sessions ?? []),
  })));
  const accountCell = $derived(cell(accounts, (data) => accountCounts(enginePools((data.accounts ?? []).filter((account) => $fleet.isEnabled(account.engine))))));
  const runnerCell = $derived(cell(runner, (data) => runnerSummary(data.runner ?? null, $fleet.enabled)));

  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  // The runner cannot verify. Without a runner URL that is how the installation is set up (existing
  // credentials keep serving), so it warns; a configured runner that cannot run is a failure. Both block
  // every new credential, which is the consequence the cell names.
  const RUNNER_DOWN = {
    unconfigured: { word: "Not configured", tone: "text-warning" },
    unavailable: { word: "Unavailable", tone: "text-destructive" },
  } as const;
</script>

{#snippet heading(title: string, href: string, label: string)}
  <h3 class="text-body">
    <a {href} class="group inline-flex min-h-6 items-center gap-1 rounded font-medium text-muted-foreground outline-hidden hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-label={label}>
      {title}<ChevronRight class="h-4 w-4 transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
    </a>
  </h3>
{/snippet}

{#snippet figure(value: string | number, unit: string)}
  <p class="flex min-h-8 flex-wrap items-baseline gap-x-1.5"><span class="text-2xl font-semibold leading-tight tabular-nums" data-testid="figure">{value}</span><span class="text-body-sm text-muted-foreground">{unit}</span></p>
{/snippet}

<!-- A state in words takes the figure's line, at heading size: a word is not a measurement. -->
{#snippet word(text: string)}
  <p class="flex min-h-8 items-center text-h2" data-testid="state-word">{text}</p>
{/snippet}

{#snippet placeholder()}
  <div class="space-y-1.5" role="status" aria-label="Loading"><Skeleton class="h-7 w-16" /><Skeleton class="h-4 w-32" /></div>
{/snippet}

{#snippet failed(what: string, retry: () => unknown, error: unknown)}
  {@const denial = accessDenied(error)}
  {#if denial}
    <!-- A 403 does not change on retry: "No access", with what is missing, and no Retry (INT-7). -->
    <p class="text-body-sm font-medium" role="status">No access</p>
    <p class="text-caption text-muted-foreground">{denial.capability ? `Needs ${denial.capability}` : "Your role does not allow this"}</p>
  {:else}
    <p class="text-body-sm text-warning" role="alert">Could not load {what}.</p>
    <Button size="sm" variant="outline" class="w-fit" onclick={() => retry()}>Retry</Button>
  {/if}
{/snippet}

{#snippet staleNote(stale: boolean, what: string, retry: () => unknown)}
  {#if stale}
    <p class="text-caption text-warning">Last known; {what} did not refresh. <button type="button" class="underline underline-offset-2 hover:text-foreground" onclick={() => retry()}>Retry</button></p>
  {/if}
{/snippet}

<ul class="grid grid-cols-1 gap-px overflow-hidden rounded-lg border bg-border min-[360px]:grid-cols-2 lg:auto-cols-fr lg:grid-flow-col lg:grid-cols-none min-[360px]:max-lg:[&>li:last-child:nth-child(odd)]:col-span-2" aria-label="Fleet at a glance" data-testid="fleet-health">
  {#if canHosts}
    <li class="flex min-w-0 flex-col gap-1 bg-card px-3 py-3 sm:px-4" data-testid="health-hosts">
      {@render heading("Hosts", resolve("hosts"), "Hosts")}
      {#if hostCell.status === "pending"}{@render placeholder()}
      {:else if hostCell.status === "error"}{@render failed("hosts", hostCell.retry, hostCell.error)}
      {:else}
        {@const h = hostCell.value}
        {@render figure(h.total, h.total === 1 ? "host" : "hosts")}
        {#if h.total === 0}
          <p class="text-body-sm text-muted-foreground">No hosts registered</p>
        {:else}
          <p class="text-body-sm">{h.online} online{#if h.total - h.online > 0}<span class="text-muted-foreground">{" · "}{h.total - h.online} offline</span>{/if}</p>
          {#if h.attention > 0}
            <a href={resolve("hosts?status=attention")} class="w-fit rounded text-body-sm font-medium text-warning underline-offset-2 outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring" data-testid="health-attention">{plural(h.attention, "needs", "need")} attention</a>
          {:else}
            <p class="text-body-sm text-muted-foreground">None need attention</p>
          {/if}
        {/if}
        {@render staleNote(hostCell.stale, "hosts", hostCell.retry)}
      {/if}
    </li>
  {/if}

  {#if canAgents}
    <li class="flex min-w-0 flex-col gap-1 bg-card px-3 py-3 sm:px-4" data-testid="health-agents">
      {@render heading("Agents", resolve("agents"), "Agents")}
      {#if agentCell.status === "pending"}{@render placeholder()}
      {:else if agentCell.status === "error"}{@render failed("agent sessions", agentCell.retry, agentCell.error)}
      {:else if agentCell.value.off}
        <p class="text-body-sm text-muted-foreground">Agent sessions are off</p>
        <a href={resolve("settings#agent-sessions")} class="w-fit text-body-sm text-primary underline-offset-2 hover:underline">Agent session settings</a>
      {:else}
        {@const a = agentCell.value}
        {@render figure(a.live, "live")}
        <p class="text-body-sm">{a.working} working<span class="text-muted-foreground">{" · "}{a.live - a.working} idle</span></p>
        {#if a.waiting > 0}
          <p class="text-body-sm font-medium text-warning" data-testid="health-attention">{a.waiting} waiting for you</p>
        {:else}
          <p class="text-body-sm text-muted-foreground">None waiting for you</p>
        {/if}
        {@render staleNote(agentCell.stale, "agent sessions", agentCell.retry)}
      {/if}
    </li>
  {/if}

  {#if canAccounts}
    <li class="flex min-w-0 flex-col gap-1 bg-card px-3 py-3 sm:px-4" data-testid="health-accounts">
      {@render heading("Accounts", resolve("accounts"), "Accounts")}
      {#if accountCell.status === "pending"}{@render placeholder()}
      {:else if accountCell.status === "error"}{@render failed("accounts", accountCell.retry, accountCell.error)}
      {:else}
        {@const c = accountCell.value}
        {@render figure(c.total, $fleet.known ? (c.total === 1 ? "account" : "accounts") : (c.total === 1 ? "stored account" : "stored accounts"))}
        <p class="text-body-sm">{c.usable} usable{#if c.paused > 0}<span class="text-muted-foreground">{" · "}{c.paused} paused or being removed</span>{/if}</p>
        {#if c.attention > 0}
          <p class="text-body-sm font-medium text-destructive" data-testid="health-attention">{plural(c.attention, "sign-in needs", "sign-ins need")} attention</p>
        {:else}
          <p class="text-body-sm text-muted-foreground">{c.total ? "No sign-in problems" : "No accounts for switched-on engines"}</p>
        {/if}
        {@render staleNote(accountCell.stale, "accounts", accountCell.retry)}
      {/if}
    </li>
  {/if}

  {#if canRunner}
    <li class="flex min-w-0 flex-col gap-1 bg-card px-3 py-3 sm:px-4" data-testid="health-runner">
      <!-- With every engine off the page has no verification section: the heading goes to Engines. -->
      {@render heading("Credential check", $fleet.known && !$fleet.enabled.length ? resolve("engines") : "#runner", "Credential check details")}
      {#if runnerCell.status === "pending"}{@render placeholder()}
      {:else if runnerCell.status === "error"}{@render failed("the credential check", runnerCell.retry, runnerCell.error)}
      {:else}
        {@const r = runnerCell.value}
        {#if r.state === "none"}
          <!-- No status from the server is unknown: neither checked nor "not configured". -->
          {@render word("No status reported")}
          <p class="text-body-sm text-muted-foreground">The runner has not reported its state</p>
        {:else if r.state !== "ready"}
          {@render word(RUNNER_DOWN[r.state].word)}
          <p class="text-body-sm font-medium {RUNNER_DOWN[r.state].tone}" data-testid="health-attention">New credentials cannot be stored</p>
        {:else if r.of === 0}
          {@render figure("—", "no engine switched on")}
          <p class="text-body-sm text-muted-foreground">Nothing to check</p>
        {:else}
          {@render figure(`${r.ok} of ${r.of}`, r.of === 1 ? "engine checked OK" : "engines checked OK")}
          {#if r.failed > 0}
            <p class="text-body-sm font-medium text-destructive" data-testid="health-attention">{plural(r.failed, "engine fails", "engines fail")}</p>
          {:else}
            <p class="text-body-sm text-muted-foreground">No failures</p>
          {/if}
        {/if}
        {#if r.state !== "none"}<p class="text-body-sm text-muted-foreground">{#if r.checkedAt}Checked <Timestamp value={r.checkedAt} compact />{:else}Not checked yet{/if}</p>{/if}
        {@render staleNote(runnerCell.stale, "runner state", runnerCell.retry)}
      {/if}
    </li>
  {/if}
</ul>
