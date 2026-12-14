<script lang="ts">
  /**
   * Overview: an operator's five-second read. First what is waiting on the operator (Needs you),
   * then the fleet at a glance (hosts, agents, accounts, credential check), then each engine's
   * quota pool and pace. Credential check and engine installs follow as reference; every part
   * links to the page that owns it.
   */
  import { tick, untrack } from "svelte";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { PageShell, Section, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { accountsKeys, accountsQuery } from "#lib/api/accounts.ts";
  import { createRunnerStateQuery } from "#lib/api/runner.ts";
  import { overviewQuery } from "#lib/api/overview.ts";
  import { hostsKeys } from "#lib/api/hosts.ts";
  import { agentSessionKeys } from "#lib/api/agentSessions.ts";
  import CapacityNotice from "#lib/components/dashboard/CapacityNotice.svelte";
  import OnboardingNotice from "#lib/components/dashboard/OnboardingNotice.svelte";
  import NeedsYou from "#lib/components/dashboard/NeedsYou.svelte";
  import FleetHealth from "#lib/components/dashboard/FleetHealth.svelte";
  import EngineQuota from "#lib/components/dashboard/EngineQuota.svelte";
  import EngineTable from "#lib/components/dashboard/EngineTable.svelte";
  import RunnerStatus from "#lib/components/dashboard/RunnerStatus.svelte";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import Plus from "@lucide/svelte/icons/plus";
  import { accessDenied, loadFailure } from "#lib/api/access-denied.ts";
  import { engineActiveQuery } from "#lib/api/settings.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { scrollToAnchor } from "#lib/utils/anchor.ts";

  const qc = useQueryClient();
  // Same key as the fleet store, so Refresh re-reads which engines belong to the fleet.
  const engineState = engineActiveQuery();
  const overview = overviewQuery();
  const accounts = accountsQuery();
  const runner = createRunnerStateQuery();

  // Only the operator's own Refresh says "Refreshing…". Live events (host heartbeats, account
  // updates) refetch in the background about every second on a busy fleet; showing each one
  // made the freshness line and the button flicker. The timestamp moves when new data lands.
  let refreshing = $state(false);
  // Freshness of what the page shows: the older of the two snapshots (0 = never loaded).
  const updatedAt = $derived(
    overview.dataUpdatedAt && accounts.dataUpdatedAt ? Math.min(overview.dataUpdatedAt, accounts.dataUpdatedAt) : 0,
  );
  async function refresh() {
    refreshing = true;
    try {
      await Promise.all([
        overview.refetch(), accounts.refetch(), runner.refetch(), engineState.refetch(),
        // The fleet tier and the pace read these; refetch them only where they are mounted.
        qc.refetchQueries({ queryKey: hostsKeys.list(), exact: true, type: "active" }),
        qc.refetchQueries({ queryKey: agentSessionKeys.list, exact: true, type: "active" }),
        qc.refetchQueries({ queryKey: accountsKeys.pace(), exact: true, type: "active" }),
      ]);
    } finally {
      refreshing = false;
    }
  }

  // The Overview had Provider/Engines/Runner tabs. Their links (`?tab=runner` from Needs you and
  // Chatty, `?tab=engines#engines` from Engines) still land on the matching section.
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
  // Every engine suspended: one recovery path instead of an empty quota table, runner and install list.
  const allDisabled = $derived($fleet.known && $fleet.enabled.length === 0);
</script>

<PageShell title="Overview" description="What needs you, how the fleet is doing and how much quota each engine has left.">
  {#snippet actions()}
    {#if updatedAt}
      <span class="text-body-sm text-muted-foreground">{#if refreshing}Refreshing…{:else}Updated <Timestamp value={updatedAt} live />{/if}</span>
    {/if}
    <Button variant="outline" onclick={refresh} disabled={refreshing}>
      <RefreshCw class="h-4 w-4 {refreshing ? 'animate-spin' : ''}" /> Refresh
    </Button>
    <Button href={resolve("hosts?dialog=new-host")}><Plus class="h-4 w-4" /> Add host</Button>
  {/snippet}

  <div class="flex flex-col gap-8">
    <NeedsYou />

    <CapacityNotice />

    <OnboardingNotice />

    <Section id="fleet" title="Fleet">
      <FleetHealth />
    </Section>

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

      <div class="grid gap-8 xl:grid-cols-2">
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
</PageShell>
