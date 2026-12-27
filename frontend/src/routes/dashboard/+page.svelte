<script lang="ts">
  /**
   * Overview: an operator's five-second read. One sentence says how things stand, then what waits on
   * the operator, then how much each engine has left, then who works right now beside the fleet's
   * counts. Every part opens the page that owns it.
   */
  import { tick, untrack } from "svelte";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { IconAction, MoreLink, PageShell, Panel, Section, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { accountsQuery, paceQuery } from "#lib/api/accounts.ts";
  import { createRunnerStateQuery } from "#lib/api/runner.ts";
  import { overviewQuery } from "#lib/api/overview.ts";
  import { hostsListQueryOptions, hostStatusKind } from "#lib/api/hosts.ts";
  import type { HostsListResponse } from "#lib/api/types.ts";
  import { agentSessionsQueryOptions, type AgentSessionsResponse } from "#lib/api/agentSessions.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { updatesMissing } from "#lib/stores/ws-status.ts";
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
  import WorkingNow from "#lib/components/dashboard/WorkingNow.svelte";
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

  // The Overview had Provider/Engines/Runner tabs. Their links (`?tab=runner` from older bookmarks)
  // still land on the matching section; what hosts have installed moved to Engines.
  const LEGACY_TABS: Record<string, string> = { runner: "runner", provider: "usage" };
  $effect(() => {
    if (page.url.searchParams.get("tab") === "engines" || page.url.hash === "#engines") { void goto(resolve("engines"), { replace: true }); return; }
    const wanted = LEGACY_TABS[page.url.searchParams.get("tab") ?? ""];
    if (!wanted) return;
    // The credential check is a Fleet figure, drawn only with admin.read: without it land on Fleet.
    const target = wanted === "runner" && !auth.can("admin.read") ? "fleet" : wanted;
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
  const noHosts = $derived(hosts.data !== undefined && (hosts.data.hosts ?? []).length === 0);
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
  // to show, the server is down for all of them. One page-level failure names it with one Retry, and
  // the sections make no claims of their own. What Needs you did load stays above it.
  const failedHard = (q: { isError: boolean; data: unknown; error: unknown }) => q.isError && q.data === undefined && !accessDenied(q.error);
  const outage = $derived.by(() => {
    const reads = [overview, accounts, runner, ...(auth.can("hosts.read") ? [hosts] : []), ...(auth.can("agent_portal.read") ? [sessions] : [])];
    if (!reads.every(failedHard)) return null;
    return errorText(overview.error) ?? "the server returned no reason";
  });
  // Every read refused for the same capability: "No access" once under the title, not once per
  // section (INT-7). A refusal does not change on retry, so there is no Retry and no Refresh.
  const refused = $derived.by(() => {
    if (outage || needs.list.failed.length > 0 || needs.list.pending) return null;
    return sharedDenial([overview, accounts, runner, ...(auth.can("hosts.read") ? [hosts] : []), ...(auth.can("agent_portal.read") ? [sessions] : [])]);
  });
  const blocked = $derived(outage !== null || refused !== null);
  const showWorking = $derived(sessions.data?.enabled || (sessions.isPending && auth.can("agent_portal.read")));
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

<PageShell title="Overview" verdict={blocked ? null : verdict} inlineActions phoneVerdict="lead">
  {#snippet actions()}
    <!-- The page keeps itself current. Only while live updates are missing does it offer Refresh; during an outage the
         outage block's Retry is the page's one retry control (INT-7). -->
    {#if $updatesMissing && !blocked}
      <IconAction label="Refresh" onclick={refresh} disabled={refreshing}>
        <RefreshCw class={refreshing ? "animate-spin" : ""} aria-hidden="true" />
        {#snippet tip()}{#if refreshing}Refreshing…{:else if updatedAt}Updated <Timestamp value={updatedAt} live />{:else}Refresh{/if}{/snippet}
      </IconAction>
    {/if}
    <!-- The first host is the next thing to do; every further one starts on Hosts. Registering one needs
         hosts.security_transition (owner and admin): other roles are not offered it. -->
    {#if noHosts && auth.can("hosts.security_transition")}
      <Button href={resolve("hosts?dialog=new-host")} class="pointer-coarse:min-h-11"><Plus class="h-4 w-4" /> Add host</Button>
    {/if}
  {/snippet}

  <div class={["flex flex-col", blocked ? "gap-4" : "gap-8"]}>
    {#if !blocked || needs.list.rows.length || needs.list.notices.length}
      <div class="flex flex-col gap-3">
        <NeedsYou {needs} {hotPaces} rowsOnly={blocked} />
        {#if !blocked}
          <CapacityNotice />
          <OnboardingNotice />
        {/if}
      </div>
    {/if}

    {#if outage}
      <div data-testid="overview-outage">
        <StateBlock state="error" message={`Could not load the Overview: ${outage.replace(/\.$/, "")}.`} onRetry={retryAll} busy={retrying} />
      </div>
    {:else if refused}
      <div data-testid="overview-denied">
        <StateBlock state="denied" capability={refused.capability} />
      </div>
    {:else}
      {#if allDisabled}
        <Section id="usage" title="Usage">
          <StateBlock state="disabled" message="All engines are off" description="Turn an engine on to see its usage and run agents.">
            {#snippet action()}<Button variant="outline" href={resolve("engines")}>Configure engines</Button>{/snippet}
          </StateBlock>
        </Section>
      {:else}
        <Section id="usage" title="Usage">
          {#snippet actions()}
            {#if !accessDenied(accounts.error)}<MoreLink href={resolve("accounts")} label="All accounts" />{/if}
          {/snippet}
          <EngineQuota
            accounts={accountRows}
            loading={accounts.isPending}
            error={accounts.isError ? loadFailure(accounts.error, accountRows ? "Could not refresh accounts" : "Could not load provider accounts") : null}
            onRetry={() => accounts.refetch()}
          />
        </Section>
      {/if}

      <!-- Fleet alone takes the whole width: beside nothing it would leave a hole. -->
      <div class={["grid grid-cols-1 gap-x-8 gap-y-8", showWorking && "lg:grid-cols-[minmax(0,1fr)_minmax(18rem,22rem)] lg:items-start"]}>
        {#if showWorking}
          <Section id="working" title="Working now">
            {#snippet actions()}<MoreLink href={resolve("agents")} label="All agents" />{/snippet}
            {#if sessions.data}<WorkingNow sessions={sessions.data.sessions ?? []} />
            {:else}<Panel class="px-4"><StateBlock state="loading" message="Loading the agents" rows={3} lines={2} /></Panel>{/if}
          </Section>
        {/if}
        <Section id="fleet" title="Fleet">
          <!-- Usage names its own failed accounts read with Retry; the row says "—" for it. The credential check names its own. -->
          <FleetStrip namedElsewhere={allDisabled ? [] : ["accounts"]} />
        </Section>
      </div>
    {/if}
  </div>
</PageShell>
