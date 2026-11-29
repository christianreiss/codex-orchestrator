<script lang="ts">
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toStore } from "svelte/store";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { toast } from "svelte-sonner";
  import { PageShell, StatStrip, Toolbar, DataTable } from "$lib/components/page";
  import * as Table from "$lib/components/ui/table";
  import { Button } from "$lib/components/ui/button";
  import { hostsListQuery } from "$lib/api/hosts";
  import { accountsApi, accountsKeys, accountsQuery, type ProviderAccount } from "$lib/api/accounts";
  import { authStore } from "$lib/stores/auth";
  import { ENGINE_META, isEngine, type Engine } from "$lib/constants/engines";
  import { useFleetEngines } from "$lib/engines/fleet-engines";
  import AccountRow from "$lib/components/accounts/AccountRow.svelte";
  import AccountGroupRow from "$lib/components/accounts/AccountGroupRow.svelte";
  import AccountDialogs, { type AccountDialog } from "$lib/components/accounts/AccountDialogs.svelte";
  import AccountPolicy from "$lib/components/accounts/AccountPolicy.svelte";
  import AccountScopes from "$lib/components/accounts/AccountScopes.svelte";
  import PacePanel from "$lib/components/accounts/PacePanel.svelte";
  import EngineFilter from "$lib/components/accounts/EngineFilter.svelte";
  import QuotaStops from "$lib/components/accounts/QuotaStops.svelte";
  import {
    accountEntries, displayName, entryEngine, entryKey, matchesSearch, nearQuotaCounted, needsAttention, parseOpen, poolCoveredIds, signInName, toggleOpen,
    unprovenMoveMessage, verifyOutcome, NEAR_QUOTA_PERCENT, type AccountEntry,
  } from "$lib/components/accounts/account-state";
  import { UrlFilters } from "$lib/utils/url-filters.svelte";
  import { loginKeys, loginsApi } from "$lib/api/logins";
  import { openAdds, openRenewals, parseLoginParam } from "$lib/components/accounts/login-flow";
  import { base } from "$app/paths";

  const query = accountsQuery();
  const qc = useQueryClient();
  const fleet = useFleetEngines();
  const canManage = $derived($authStore.can("auth.manage"));
  const canLogin = $derived($authStore.can("auth.login"));
  // Running console sign-ins (no link or code here); accounts.login.updated keeps it current.
  // Read here too, so the dialogs open with it already known and their tabs never reorder.
  const logins = createQuery(toStore(() => ({ queryKey: loginKeys.overview(), queryFn: loginsApi.overview, enabled: $authStore.can("auth.read_metadata"), retry: false })));
  const renewals = $derived(openRenewals($logins.data));
  const adds = $derived(openAdds($logins.data));
  const hosts = hostsListQuery();
  const hostNames = $derived(new Map(($hosts.data?.hosts ?? []).map((host) => [host.id, host.fqdn])));

  // `open` lists the expanded engine groups (comma-separated), so a reload or shared link keeps them.
  const filterState = new UrlFilters({ q: "", engine: "all", open: "" });
  // A switched-off engine is not part of the fleet: no filter chip, no rows.
  const scope = $derived<Engine | "all">(isEngine(filterState.values.engine) && $fleet.isEnabled(filterState.values.engine) ? filterState.values.engine : "all");
  const search = $derived(filterState.values.q);
  let dialog = $state<AccountDialog | null>(null);

  const stored = $derived($query.data?.accounts ?? []);
  const accounts = $derived(stored.filter((a) => $fleet.isEnabled(a.engine)));
  // Kept server-side for a re-enable; counted so nobody thinks they were lost.
  const hidden = $derived(stored.length - accounts.length);
  // One group per engine with several accounts: the header judges the whole engine, its rows follow the search.
  const entries = $derived(accountEntries(accounts).filter((entry) => scope === "all" || entryEngine(entry) === scope));
  const shown = $derived(
    entries
      .map((entry): AccountEntry => (entry.kind === "group" ? { ...entry, rows: entry.rows.filter((a) => matchesSearch(a, search)) } : entry))
      .filter((entry) => (entry.kind === "group" ? entry.rows.length > 0 : matchesSearch(entry.account, search))),
  );
  const visibleCount = $derived(shown.reduce((sum, entry) => sum + (entry.kind === "group" ? entry.rows.length : 1), 0));
  // `open` is view state, not a filter: "Clear filters" and the count ignore it.
  const filtersOn = $derived(search.trim() !== "" || scope !== "all");
  const clearFilters = () => { filterState.values.q = ""; filterState.values.engine = "all"; };
  // Groups start collapsed; a search or an engine filter holds them open so matches stay visible.
  const openGroups = $derived(parseOpen(filterState.values.open));
  const toggle = (engine: string) => { filterState.values.open = toggleOpen(filterState.values.open, engine); };
  const attention = $derived(accounts.filter(needsAttention).length);
  // An engine with several usable accounts counts as near quota only when none of them has headroom.
  const nearQuota = $derived(nearQuotaCounted(accounts).length);
  const covered = $derived(poolCoveredIds(accounts));
  const stats = $derived([
    { label: accounts.length === 1 ? "account" : "accounts", value: accounts.length },
    { label: "need attention", value: attention, tone: attention ? ("danger" as const) : ("default" as const), hint: "Sign-in needed or the login failed" },
    { label: "near quota", value: nearQuota, tone: nearQuota ? ("warning" as const) : ("default" as const), hint: `Either usage window at ${NEAR_QUOTA_PERCENT}% or more. With several usable accounts of an engine, counted only when none has headroom.` },
  ]);

  // Policy is per engine: follow the engine filter, with Claude (the only live-switching engine) as the default view.
  const policyEngine = $derived<Engine | null>(scope !== "all" ? scope : $fleet.isEnabled("claude") ? "claude" : ($fleet.enabled[0] ?? null));

  const addDisabled = $derived($fleet.enabled.length === 0);
  const countLabel = $derived($query.data && filtersOn ? `${visibleCount} of ${accounts.length}` : "");

  // Changes run per account: a slow live check (Verify) of one account must not grey out the
  // actions of every other row. `pending` holds the accounts with a change in flight.
  type ChangeAction = "pause" | "resume" | "rename" | "remove" | "verify";
  let pending = $state<Record<number, ChangeAction>>({});
  const change = createMutation({
    mutationFn: async (input: { account: ProviderAccount; action: ChangeAction; label?: string }) => {
      const { account, action } = input;
      if (action === "remove") return accountsApi.remove(account.id);
      if (action === "verify") return accountsApi.verify(account.id);
      return accountsApi.update(account.id, action === "rename" ? { label: input.label } : { state: action === "pause" ? "paused" : "enabled" });
    },
    onMutate: (input) => { pending = { ...pending, [input.account.id]: input.action }; },
    onSuccess: (result, input) => {
      const name = displayName(input.account);
      if (input.action === "verify") {
        const outcome = verifyOutcome(result as Awaited<ReturnType<typeof accountsApi.verify>>, name, signInName(input.account));
        toast[outcome.tone](outcome.message);
        return;
      }
      if (dialog && "account" in dialog && dialog.account.id === input.account.id) dialog = null;
      toast.success(
        input.action === "pause" ? `${name} paused. New sessions skip it; running sessions move to another account whose login is proven.`
          : input.action === "resume" ? `${name} resumed`
            : input.action === "remove" ? `${name} is being removed`
              : "Account renamed",
      );
    },
    onError: (error, input) => toast.error(`${displayName(input.account)}: ${error.message}`),
    onSettled: (_result, _error, input) => {
      const { [input.account.id]: _done, ...rest } = pending;
      pending = rest;
      void qc.invalidateQueries({ queryKey: accountsKeys.all() });
    },
  });
  const busyFor = (account: ProviderAccount) => pending[account.id] !== undefined;
  const run = (account: ProviderAccount, action: ChangeAction) => $change.mutate({ account, action });
  // Pausing moves the account's running sessions: it asks first (INT-4); resuming does not.
  const toggleState = (account: ProviderAccount) => {
    if (account.state === "enabled") dialog = { kind: "pause", account };
    else run(account, "resume");
  };

  let drainError = $state<string | null>(null);
  const drain = createMutation({
    mutationFn: (input: { account: ProviderAccount; stop: boolean; target_percent?: number; pull?: boolean }) =>
      input.stop ? accountsApi.stopDrain(input.account.id) : accountsApi.startDrain(input.account.id, { target_percent: input.target_percent, pull: input.pull }),
    onMutate: () => { drainError = null; },
    onSuccess: (result, input) => {
      dialog = null;
      const ended = input.stop ? undefined : (result as Awaited<ReturnType<typeof accountsApi.startDrain>>).superseded?.[0];
      toast.success(input.stop ? "Drain stopped" : ended ? `Drain saved; the drain of ${ended.account_label ?? `#${ended.account_id}`} ended` : "Drain saved");
    },
    onError: (error, input) => { drainError = unprovenMoveMessage(error, displayName(input.account)) ?? error.message; },
    onSettled: () => { void qc.invalidateQueries({ queryKey: accountsKeys.all() }); },
  });
  const openDialog = (next: AccountDialog) => { drainError = null; dialog = next; };

  const cancelLogin = createMutation({
    mutationFn: (attemptId: string) => loginsApi.cancel(attemptId),
    onSuccess: () => toast.success("Sign-in cancelled"),
    onError: (error) => toast.error(error.message),
    onSettled: () => { void qc.invalidateQueries({ queryKey: loginKeys.overview() }); },
  });

  // `?login=new` (command palette) opens Add account on "Sign in here"; `?login=<id>` (palette,
  // Overview "Needs you") opens that account's renewal. The parameter is consumed once.
  let handledLogin = "";
  $effect(() => {
    const raw = page.url.searchParams.get("login");
    if (!raw) { handledLogin = ""; return; }
    if (raw === handledLogin) return;
    const param = parseLoginParam(raw);
    if (param?.kind === "renew" && !$query.data && !$query.isError) return;
    handledLogin = raw;
    if (param?.kind === "new") {
      if (canManage && !addDisabled) dialog = { kind: "add", signIn: true };
    } else if (param?.kind === "renew") {
      const target = accounts.find((account) => account.id === param.accountId && account.state !== "removing");
      if (target && canManage) dialog = { kind: "renew", account: target };
      else if (!target) toast.info("That account is not listed here any more.");
    }
    const url = new URL(page.url);
    url.searchParams.delete("login");
    void goto(url, { replaceState: true, keepFocus: true, noScroll: true });
  });
</script>

<PageShell title="Accounts" description="Subscription accounts shared by the fleet. New sessions use verified accounts that still have quota." width="wide">
  {#snippet actions()}
    {#if canManage}<Button disabled={addDisabled} title={addDisabled ? "Enable an engine under Engines before adding an account." : undefined} onclick={() => (dialog = { kind: "add" })}>Add account</Button>{/if}
  {/snippet}
  {#snippet subheader()}
    {#if $query.data}
      <StatStrip items={stats} />
      {#if $query.isError}<p class="text-body-sm text-warning" role="status">Account counts reflect the last successful load.</p>{/if}
    {/if}
  {/snippet}

  <Toolbar bind:search={filterState.values.q} searchPlaceholder="Search accounts" count={countLabel} filtersActive={filtersOn} onClearFilters={clearFilters}>
    {#snippet filters()}<EngineFilter value={scope} engines={$fleet.enabled} onChange={(next) => (filterState.values.engine = next)} />{/snippet}
  </Toolbar>

  {#if adds.length > 0}
    <ul class="space-y-1 text-body-sm text-muted-foreground" aria-label="Sign-ins adding an account">
      {#each adds as attempt (attempt.attempt_id)}
        <li>
          {ENGINE_META[attempt.engine].label} sign-in in progress{attempt.mine ? "" : " by another admin"}
          {#if attempt.mine && canManage}{" · "}<Button variant="link" size="sm" class="h-auto min-h-6 p-0" aria-label={`Continue ${ENGINE_META[attempt.engine].label} sign-in`} onclick={() => (dialog = { kind: "add", signIn: true, engine: attempt.engine })}>Continue</Button>{/if}
          {#if attempt.mine || canLogin}{" · "}<Button variant="link" size="sm" class="h-auto min-h-6 p-0" disabled={$cancelLogin.isPending} aria-label={`Cancel ${ENGINE_META[attempt.engine].label} sign-in`} onclick={() => $cancelLogin.mutate(attempt.attempt_id)}>Cancel</Button>{/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if hidden > 0}
    <p class="text-body-sm text-muted-foreground" role="status">
      {hidden} stored {hidden === 1 ? "account belongs" : "accounts belong"} to engines switched off fleet-wide and {hidden === 1 ? "is" : "are"} hidden. {hidden === 1 ? "It returns" : "They return"} when the engine is switched back on under <a class="text-primary underline-offset-2 hover:underline" href={`${base}/engines`}>Engines</a>.
    </p>
  {/if}

  <DataTable
    reflow
    items={shown}
    loading={$query.isPending}
    error={$query.error ?? null}
    onRetry={() => $query.refetch()}
    key={entryKey}
    filtered={search.trim() !== "" && entries.length > 0}
    onClearFilters={() => { filterState.values.q = ""; }}
    emptyTitle={scope === "all" ? "No accounts" : `No ${ENGINE_META[scope].label} accounts`}
    emptyDescription={`Add credentials here, or log in through ${(scope === "all" ? $fleet.enabled : [scope]).map((engine) => ENGINE_META[engine].command).join(", ")} on a registered host.`}
    caption="Provider accounts"
  >
    {#snippet emptyAction()}
      {#if canManage}<Button variant="outline" size="sm" disabled={addDisabled} onclick={() => (dialog = { kind: "add" })}>Add account</Button>{/if}
    {/snippet}
    {#snippet head()}
      <Table.Head>Account</Table.Head>
      <Table.Head>Status</Table.Head>
      <Table.Head>5-hour</Table.Head>
      <Table.Head>Weekly</Table.Head>
      <Table.Head>Sessions</Table.Head>
      <Table.Head class="w-px"><span class="sr-only">Actions</span></Table.Head>
    {/snippet}
    {#snippet row(entry)}
      {#if entry.kind === "group"}
        {@const open = filtersOn || openGroups.has(entry.pool.engine)}
        <AccountGroupRow pool={entry.pool} columns={6} {open} forced={filtersOn} onToggle={() => toggle(entry.pool.engine)} />
        {#if open}
          {#each entry.rows as account (account.id)}{@render accountRow(account, true)}{/each}
        {/if}
      {:else}
        {@render accountRow(entry.account, false)}
      {/if}
    {/snippet}
  </DataTable>

  <!-- What needs a hand first (stopped sessions), then how the pool fares, where it runs, and the lever last. -->
  <QuotaStops />

  <PacePanel engines={scope === "all" ? $fleet.enabled : [scope]} {policyEngine} />

  {#if policyEngine === "claude"}
    <AccountScopes engine="claude" accounts={accounts} {canManage} />
  {/if}
  {#if policyEngine}
    {#key policyEngine}<AccountPolicy engine={policyEngine} {canManage} />{/key}
  {/if}
</PageShell>

{#snippet accountRow(account: ProviderAccount, nested: boolean)}
  <AccountRow
    {account}
    {nested}
    engineOn={$fleet.isEnabled(account.engine)}
    {canManage}
    {hostNames}
    busy={busyFor(account)}
    busyAction={pending[account.id] ?? null}
    poolCovered={covered.has(account.id)}
    onQuota={() => (dialog = { kind: "quota", account })}
    onRename={() => (dialog = { kind: "rename", account })}
    onReplace={() => (dialog = { kind: "replace", account })}
    onVerify={() => run(account, "verify")}
    onToggle={() => toggleState(account)}
    onRemove={() => (dialog = { kind: "remove", account })}
    onDrain={() => openDialog({ kind: "drain", account })}
    onStopDrain={() => openDialog({ kind: "stopDrain", account })}
    onRenew={() => (dialog = { kind: "renew", account })}
    login={renewals.get(account.id) ?? null}
    {canLogin}
    onCancelLogin={(attemptId) => $cancelLogin.mutate(attemptId)}
  />
{/snippet}

<AccountDialogs
  {dialog}
  {scope}
  busy={(dialog !== null && "account" in dialog && busyFor(dialog.account)) || $drain.isPending}
  {drainError}
  {accounts}
  onDrain={(account, input) => $drain.mutate({ account, stop: false, ...input })}
  onStopDrain={(account) => $drain.mutate({ account, stop: true })}
  onClose={() => (dialog = null)}
  onRename={(account, label) => $change.mutate({ account, action: "rename", label })}
  onRemove={(account) => $change.mutate({ account, action: "remove" })}
  onPause={(account) => $change.mutate({ account, action: "pause" })}
  onStored={() => { dialog = null; void qc.invalidateQueries({ queryKey: accountsKeys.all() }); }}
/>
