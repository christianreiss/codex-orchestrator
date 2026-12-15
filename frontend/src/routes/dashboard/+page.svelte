<script lang="ts">
  /**
   * Overview: an operator's five-second read, in the order every surface shares (Direction B):
   * one verdict sentence under the title, then what is waiting on the operator (Needs you), then
   * each engine's quota pool and pace, then the fleet's activity as one strip (hosts, agents,
   * accounts, credential check). Credential check and engine installs follow as reference; every
   * part links to the page that owns it.
   */
  import { tick, untrack } from "svelte";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { PageShell, Section, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { accountsQuery, paceQuery } from "#lib/api/accounts.ts";
  import { createRunnerStateQuery } from "#lib/api/runner.ts";
  import { overviewQuery } from "#lib/api/overview.ts";
  import { hostsListQueryOptions, hostStatusKind } from "#lib/api/hosts.ts";
  import type { HostsListResponse } from "#lib/api/types.ts";
  import { agentSessionsQueryOptions, type AgentSessionsResponse } from "#lib/api/agentSessions.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { enginePools, poolAtLimit } from "#lib/components/accounts/account-state.ts";
  import { paceEngines } from "#lib/components/accounts/pace.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { readout } from "#lib/verdict/verdict.ts";
  import { overviewVerdict } from "#lib/components/dashboard/overview-verdict.ts";
  import { agentCounts } from "#lib/components/dashboard/overview.ts";
  import { createNeedsYou } from "#lib/components/dashboard/needs-you-state.svelte.ts";
  import { signInEngines } from "#lib/components/dashboard/needs-you-signals.ts";
  import { isOverviewRead, oldestRead } from "#lib/components/dashboard/overview-reads.ts";
  import CapacityNotice from "#lib/components/dashboard/CapacityNotice.svelte";
  import OnboardingNotice from "#lib/components/dashboard/OnboardingNotice.svelte";
  import NeedsYou from "#lib/components/dashboard/NeedsYou.svelte";
  import FleetStrip from "#lib/components/dashboard/FleetStrip.svelte";
  import EngineQuota from "#lib/components/dashboard/EngineQuota.svelte";
  import EngineTable from "#lib/components/dashboard/EngineTable.svelte";
  import RunnerStatus from "#lib/components/dashboard/RunnerStatus.svelte";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import Plus from "@lucide/svelte/icons/plus";
  import { accessDenied, errorText, loadFailure, sharedDenial } from "#lib/api/access-denied.ts";
  import { engineActiveQuery } from "#lib/api/settings.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { scrollToAnchor } from "#lib/utils/anchor.ts";

  const qc = useQueryClient();
  // Same key as the fleet store, mounted here so Refresh (every active Overview read) re-reads which
  // engines belong to the fleet.
  engineActiveQuery();
  const overview = overviewQuery();
  const accounts = accountsQuery();
  const runner = createRunnerStateQuery();

  // Only the operator's own Refresh says "Refreshing…". Live events (host heartbeats, account
  // updates) refetch in the background about every second on a busy fleet; showing each one
  // made the freshness line and the button flicker. The timestamp moves when new data lands.
  let refreshing = $state(false);
  // Freshness of what the page shows: the oldest read it renders (0 = none loaded), Needs you and
  // the notices included, so "Updated" never calls a page current while part of it is old (INT-6).
  let updatedAt = $state(0);
  $effect(() => {
    const cache = qc.getQueryCache();
    const measure = () => { updatedAt = oldestRead(cache.findAll({ type: "active" })); };
    measure();
    return cache.subscribe(measure);
  });
  async function refresh() {
    refreshing = true;
    try {
      // Every read the page renders, mounted ones only: Refresh matters most while live updates are down.
      await qc.refetchQueries({ type: "active", predicate: (query) => isOverviewRead(query.queryKey) });
    } finally {
      refreshing = false;
    }
  }

  // The Overview had Provider/Engines/Runner tabs. Their links (`?tab=runner` from older bookmarks,
  // `?tab=engines#engines` from Engines) still land on the matching section.
  const LEGACY_TABS: Record<string, string> = { runner: "runner", engines: "engines", provider: "usage" };
  $effect(() => {
    const target = LEGACY_TABS[page.url.searchParams.get("tab") ?? ""];
    if (!target) return;
    untrack(() => {
      const params = new URLSearchParams(page.url.search);
      params.delete("tab");
      const query = params.toString();
      void goto(`${query ? `?${query}` : page.url.pathname}#${target}`, { replace: true, reset: false }).then(async () => {
        await tick();
        // Sections above the target load after the first paint and push it down: scroll again once settled.
        scrollToAnchor(target);
      });
    });
  });

  const accountRows = $derived(accounts.data?.accounts);
  const fleet = useFleetEngines();

  // The verdict sentence reads what the sections below read, under the same keys.
  const needs = createNeedsYou();
  const auth = $derived($authStore);
  const hosts = createQuery<HostsListResponse>(() => ({ ...hostsListQueryOptions(), enabled: auth.can("hosts.read") }));
  const sessions = createQuery<AgentSessionsResponse>(() => ({ ...agentSessionsQueryOptions(), enabled: auth.can("agent_portal.read") }));
  const pace = paceQuery();
  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => { now = Date.now(); }, 30_000);
    return () => clearInterval(timer);
  });
  const quotaRead = $derived(readout(auth.can("auth.read_metadata") && $fleet.enabled.length > 0, accounts, (data) => {
    const paced = new Map(paceEngines(pace.data, $fleet.enabled).map((p) => [p.engine, p.verdict]));
    // Engines already counted by Needs you's sign-in row (a row, not a notice for a role that cannot act).
    const signedIn = new Set(needs.list.rows.some((row) => row.id === "accounts") ? signInEngines(data.accounts ?? [], $fleet.isEnabled) : []);
    return enginePools((data.accounts ?? []).filter((account) => $fleet.isEnabled(account.engine)))
      .map((pool) => ({ label: engineLabel(pool.engine), verdict: paced.get(pool.engine) ?? null, noRoom: pool.nearQuota, atLimit: poolAtLimit(pool), pooled: pool.pooled, signIn: signedIn.has(pool.engine) }));
  }));
  // The engines whose Too hot pace the lead counts (C-16): Needs you names them while its list is empty.
  const hotPaces = $derived(quotaRead.status === "ok" ? quotaRead.value.filter((fact) => fact.verdict === "hot" && !fact.signIn).map((fact) => fact.label) : []);
  const verdict = $derived(overviewVerdict({
    needs: needs.list,
    hosts: readout(auth.can("hosts.read"), hosts, (data) => {
      const list = data.hosts ?? [];
      return { total: list.length, online: list.filter((host) => hostStatusKind(host, now) === "online").length };
    }),
    agents: sessions.data?.enabled === false ? { status: "hidden" } : readout(auth.can("agent_portal.read"), sessions, (data) => agentCounts(data.sessions ?? [], now)),
    quota: quotaRead,
  }));
  // Every engine suspended: one recovery path instead of an empty quota table, runner and install list.
  const allDisabled = $derived($fleet.known && $fleet.enabled.length === 0);

  // One outage, said once (must-fix 7): when every read this page makes has failed and none has data
  // to show, the server is down for all of them. One page-level failure names it and what is not
  // shown, with one Retry; the sections make no claims of their own.
  const failedHard = (q: { isError: boolean; data: unknown; error: unknown }) => q.isError && q.data === undefined && !accessDenied(q.error);
  const outage = $derived.by(() => {
    const reads = [overview, accounts, runner, ...(auth.can("hosts.read") ? [hosts] : []), ...(auth.can("agent_portal.read") ? [sessions] : [])];
    if (!reads.every(failedHard) || needs.list.rows.length > 0) return null;
    return errorText(overview.error) ?? "the server returned no reason";
  });
  // Every read refused for the same capability: "No access" once under the title, not once per
  // section (INT-7). A refusal does not change on retry, so there is no Retry and no Refresh.
  const refused = $derived.by(() => {
    // "Every read refused": a Needs-you signal that answered keeps the page's sections, each
    // saying No access where its own read was refused.
    if (outage || needs.list.rows.length > 0 || needs.list.failed.length > 0 || needs.list.answered > 0 || needs.list.pending) return null;
    return sharedDenial([overview, accounts, runner, ...(auth.can("hosts.read") ? [hosts] : []), ...(auth.can("agent_portal.read") ? [sessions] : [])]);
  });
  let retrying = $state(false);
  async function retryAll() {
    retrying = true;
    try {
      needs.retry();
      await refresh();
    } finally {
      retrying = false;
    }
  }
</script>

{#snippet freshness()}
  {#if updatedAt}
    <span class="text-body-sm text-muted-foreground">{#if refreshing}Refreshing…{:else}Updated <Timestamp value={updatedAt} live />{/if}</span>
  {/if}
  <!-- During an outage the outage block's Retry is the page's one retry control (INT-7). -->
  {#if !outage && !refused}
    <Button variant="outline" class="pointer-coarse:min-h-11" onclick={refresh} disabled={refreshing}>
      <RefreshCw class="h-4 w-4 {refreshing ? 'animate-spin' : ''}" /> Refresh
    </Button>
  {/if}
  <!-- Registering a host needs hosts.security_transition (owner and admin): other roles are not offered it. -->
  {#if auth.can("hosts.security_transition")}
    <Button href={resolve("hosts?dialog=new-host")} class="pointer-coarse:min-h-11"><Plus class="h-4 w-4" /> Add host</Button>
  {/if}
{/snippet}

<PageShell title="Overview" verdict={outage || refused ? null : verdict} inlineActions phoneVerdict="lead">
  {#snippet actions()}
    <!-- On a phone Needs you comes first; freshness and the page actions follow it. -->
    <div class="flex flex-wrap items-center gap-2 max-md:hidden">{@render freshness()}</div>
  {/snippet}

  {#if outage}
    <div data-testid="overview-outage">
      <StateBlock state="error" message={`Could not load the Overview: ${outage.replace(/\.$/, "")}.`} onRetry={retryAll} busy={retrying} />
      <p class="mt-2 text-body-sm text-muted-foreground">Access requests, waiting agents, quota, hosts, agents, accounts and the credential check are not shown until the server answers.</p>
    </div>
  {:else if refused}
    <div data-testid="overview-denied">
      <StateBlock state="denied" capability={refused.capability} />
    </div>
  {:else}
  <div class="flex flex-col gap-8">
    <div class="flex flex-col gap-3">
      <NeedsYou {needs} {hotPaces} />
      <div class="flex flex-wrap items-center gap-2 md:hidden">{@render freshness()}</div>
    </div>

    <CapacityNotice />

    <OnboardingNotice />

    {#if allDisabled}
      <Section id="usage" title="Engines">
        <StateBlock state="disabled" message="All engines are disabled fleet-wide" description="Quota, credential check and engine installs appear for switched-on engines. Retained accounts remain available in Accounts.">
          {#snippet action()}<Button variant="outline" href={resolve("engines")}>Configure engines</Button>{/snippet}
        </StateBlock>
      </Section>
    {:else}
      <Section id="usage" title="Quota by engine" description="Each engine's accounts judged as one pool, its next reset and whether the current pace fits. Every account is listed in Accounts.">
        {#snippet actions()}{#if !accessDenied(accounts.error)}<Button size="sm" variant="outline" href={resolve("accounts")}>Open Accounts</Button>{/if}{/snippet}
        <EngineQuota
          accounts={accountRows}
          loading={accounts.isPending}
          error={accounts.isError ? loadFailure(accounts.error, accountRows ? "Could not refresh accounts" : "Could not load provider accounts") : null}
          onRetry={() => accounts.refetch()}
        />
      </Section>
    {/if}

    <!-- Activity comes after quota (the shared fact order); what needs you is said above, once. -->
    <Section id="fleet" title="Fleet">
      <!-- Quota by engine and Credential check name their own failed read with Retry; the strip says "—" for those. -->
      <FleetStrip namedElsewhere={allDisabled ? [] : ["accounts", "runner"]} />
    </Section>

    {#if !allDisabled}
      <!-- grid-cols-1 is minmax(0, 1fr): an implicit auto track would grow to the tables' width and scroll the page at 320 px / 200 % text (ACC-4). -->
      <div class="grid grid-cols-1 gap-8 xl:grid-cols-2">
        <Section id="runner" title="Credential check" description="The runner checks a credential with the provider before it is stored.">
          <RunnerStatus />
        </Section>

        <Section id="engines" title="Engine installs" description="Hosts reporting each CLI, and the latest release.">
          {#snippet actions()}<Button size="sm" variant="outline" href={resolve("engines")}>Configure engines</Button>{/snippet}
          {#if overview.isError}
            <div class="mb-2">
              <StateBlock
                state="error"
                cause={overview.error}
                message={`${overview.data ? "Overview could not refresh; showing the last snapshot" : "Could not load fleet overview"}: ${overview.error?.message || "the server returned no reason"}`}
                onRetry={() => overview.refetch()}
              />
            </div>
          {/if}
          <!-- The error block above already says why there is no snapshot; a second "unavailable" line would repeat it. -->
          {#if overview.data || !overview.isError}<EngineTable overview={overview.data} loading={overview.isPending} />{/if}
        </Section>
      </div>
    {/if}
  </div>
  {/if}
</PageShell>
