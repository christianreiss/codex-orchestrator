<script lang="ts">
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toStore } from "svelte/store";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { toast } from "svelte-sonner";
  import { PageShell, StatStrip, Toolbar, DataTable, StateBlock } from "$lib/components/page";
  import * as Tabs from "$lib/components/ui/tabs";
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
  import QuotaStops from "$lib/components/accounts/QuotaStops.svelte";
  import {
    accountEntries, displayName, entryKey, matchesSearch, nearQuotaCounted, needsAttention, poolCoveredIds, signInName,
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

  // One tab per engine switched on fleet-wide; `engine` in the URL keeps the tab across reloads and links.
  const filterState = new UrlFilters({ q: "", engine: "" });
  const search = $derived(filterState.values.q);
  let dialog = $state<AccountDialog | null>(null);

  const stored = $derived($query.data?.accounts ?? []);
  const accounts = $derived(stored.filter((a) => $fleet.isEnabled(a.engine)));
  // Kept server-side for a re-enable; counted so nobody thinks they were lost.
  const hidden = $derived(stored.length - accounts.length);
  // The tab without a choice in the URL: Claude (the engine that switches live) when it has accounts,
  // else the first engine with accounts, else the first engine switched on.
  const defaultTab = $derived<Engine | null>(
    ($fleet.isEnabled("claude") && accounts.some((a) => a.engine === "claude") ? "claude" : null)
      ?? $fleet.enabled.find((engine) => accounts.some((a) => a.engine === engine))
      ?? $fleet.enabled[0]
      ?? null,
  );
  // A switched-off engine is not part of the fleet: no tab, no rows; its URL falls back to the default.
  const tab = $derived<Engine | null>(isEngine(filterState.values.engine) && $fleet.isEnabled(filterState.values.engine) ? filterState.values.engine : defaultTab);
  const selectTab = (next: string) => { if (isEngine(next)) filterState.values.engine = next; };
  const engineAccounts = (engine: Engine) => accounts.filter((a) => a.engine === engine);
  const tabAccounts = $derived(tab ? engineAccounts(tab) : []);
  // An engine with several accounts is one group: the header judges the whole engine, its rows follow the search.
  const entries = $derived(accountEntries(tabAccounts));
  const shown = $derived(
    entries
      .map((entry): AccountEntry => (entry.kind === "group" ? { ...entry, rows: entry.rows.filter((a) => matchesSearch(a, search)) } : entry))
      .filter((entry) => (entry.kind === "group" ? entry.rows.length > 0 : matchesSearch(entry.account, search))),
  );
  const visibleCount = $derived(shown.reduce((sum, entry) => sum + (entry.kind === "group" ? entry.rows.length : 1), 0));
  const filtersOn = $derived(search.trim() !== "");
  const clearFilters = () => { filterState.values.q = ""; };
  const attention = $derived(accounts.filter(needsAttention).length);
  // An engine with several usable accounts counts as near quota only when none of them has headroom.
  const nearQuota = $derived(nearQuotaCounted(accounts).length);
  const covered = $derived(poolCoveredIds(accounts));
  const stats = $derived([
    { label: accounts.length === 1 ? "account" : "accounts", value: accounts.length },
    { label: "need attention", value: attention, tone: attention ? ("danger" as const) : ("default" as const), hint: "Sign-in needed or the login failed" },
    { label: "near quota", value: nearQuota, tone: nearQuota ? ("warning" as const) : ("default" as const), hint: `Either usage window at ${NEAR_QUOTA_PERCENT}% or more. With several usable accounts of an engine, counted only when none has headroom.` },
  ]);


  const addDisabled = $derived($fleet.enabled.length === 0);
  const countLabel = $derived($query.data && filtersOn ? `${visibleCount} of ${tabAccounts.length}` : "");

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
    mutationFn: (input: { account: ProviderAccount; stop: boolean; target_percent?: number }) =>
      input.stop ? accountsApi.stopDrain(input.account.id) : accountsApi.startDrain(input.account.id, { target_percent: input.target_percent }),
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

  <!-- Stopped sessions need a hand first, whatever the engine. -->
  <QuotaStops />

  {#if tab}
    <Tabs.Root value={tab} onValueChange={selectTab} class="flex flex-col gap-4">
      <!-- At 320 px the tabs scroll inside this strip, never the page. -->
      <div class="-m-1 max-w-full overflow-x-auto p-1">
        <Tabs.List class="w-max justify-start" aria-label="Engines">
          {#each $fleet.enabled as engine (engine)}
            {@const mine = engineAccounts(engine)}
            {@const broken = mine.filter(needsAttention).length}
            <Tabs.Trigger value={engine} class="shrink-0 gap-1.5">
              {ENGINE_META[engine].label}
              <span class="tabular-nums text-muted-foreground">{mine.length}</span>
              {#if broken}<span class="h-1.5 w-1.5 rounded-full bg-destructive" aria-hidden="true"></span><span class="sr-only">, {broken} {broken === 1 ? "needs" : "need"} attention</span>{/if}
            </Tabs.Trigger>
          {/each}
        </Tabs.List>
      </div>
      {#each $fleet.enabled as engine (engine)}
        <Tabs.Content value={engine} class="flex flex-col gap-6">{#if engine === tab}{@render panel(engine)}{/if}</Tabs.Content>
      {/each}
    </Tabs.Root>
  {:else if $query.data}
    <StateBlock state="empty" message="All engines are disabled fleet-wide" description="Enable an engine under Engines to manage its accounts. Stored accounts are kept.">
      {#snippet action()}<Button variant="outline" href={`${base}/engines`}>Configure engines</Button>{/snippet}
    </StateBlock>
  {/if}
</PageShell>

{#snippet panel(engine: Engine)}
  <Toolbar bind:search={filterState.values.q} searchPlaceholder="Search accounts" count={countLabel} filtersActive={filtersOn} onClearFilters={clearFilters} />

  <DataTable
    reflow
    items={shown}
    loading={$query.isPending}
    error={$query.error ?? null}
    onRetry={() => $query.refetch()}
    key={entryKey}
    filtered={filtersOn && entries.length > 0}
    onClearFilters={clearFilters}
    emptyTitle={`No ${ENGINE_META[engine].label} accounts`}
    emptyDescription={`Add credentials here, or log in through ${ENGINE_META[engine].command} on a registered host.`}
    caption={`${ENGINE_META[engine].label} accounts`}
  >
    {#snippet emptyAction()}
      {#if canManage}<Button variant="outline" size="sm" disabled={addDisabled} onclick={() => (dialog = { kind: "add", engine })}>Add account</Button>{/if}
    {/snippet}
    {#snippet head()}
      <Table.Head>Account</Table.Head>
      <Table.Head>Status</Table.Head>
      <Table.Head>5-hour</Table.Head>
      <Table.Head>Weekly</Table.Head>
      <Table.Head class="w-px"><span class="sr-only">Actions</span></Table.Head>
    {/snippet}
    {#snippet row(entry)}
      {#if entry.kind === "group"}
        <!-- The tab already narrows to one engine: its group is always open. -->
        <AccountGroupRow pool={entry.pool} columns={5} open forced onToggle={() => {}} />
        {#each entry.rows as account (account.id)}{@render accountRow(account, true)}{/each}
      {:else}
        {@render accountRow(entry.account, false)}
      {/if}
    {/snippet}
  </DataTable>

  <PacePanel engines={[engine]} policyEngine={engine} />

  {#if engine === "claude"}
    <AccountScopes engine="claude" accounts={accounts} {canManage} />
  {/if}
  {#key engine}<AccountPolicy {engine} {canManage} />{/key}
{/snippet}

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
  scope="all"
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
