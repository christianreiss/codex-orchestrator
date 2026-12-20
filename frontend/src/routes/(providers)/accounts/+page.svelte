<script lang="ts">
  import { DangerIcon, WarningIcon } from "#lib/verdict/tone-icons.ts";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { toast } from "svelte-sonner";
  import { PageShell, Toolbar, DataTable, StateBlock } from "#lib/components/page/index.ts";
  import * as Tabs from "#lib/components/ui/tabs/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { hostsListQuery } from "#lib/api/hosts.ts";
  import { accountsApi, accountsKeys, accountsQuery, paceQuery, type AccountScope, type ProviderAccount } from "#lib/api/accounts.ts";
  import { accessDenied, loadFailure } from "#lib/api/access-denied.ts";
  import { paceEngines } from "#lib/components/accounts/pace.ts";
  import { accountsVerdict, engineTabState, type PoolFacts } from "#lib/components/accounts/accounts-verdict.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { ENGINES, ENGINE_META, isEngine, type Engine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import AccountRow from "#lib/components/accounts/AccountRow.svelte";
  import AccountSummary from "#lib/components/accounts/AccountSummary.svelte";
  import CredentialCheck from "#lib/components/accounts/CredentialCheck.svelte";
  import AccountDialogs, { type AccountDialog } from "#lib/components/accounts/AccountDialogs.svelte";
  import AccountPolicy from "#lib/components/accounts/AccountPolicy.svelte";
  import AccountScopes from "#lib/components/accounts/AccountScopes.svelte";
  import { stuckScopeCount } from "#lib/components/accounts/account-policy.ts";
  import PacePanel from "#lib/components/accounts/PacePanel.svelte";
  import QuotaStops from "#lib/components/accounts/QuotaStops.svelte";
  import {
    displayName, enginePools, matchesSearch, needsAttention, poolAtLimit, poolCoveredIds, poolResets, signInName, sortAccounts, switchesLive, unprovenMoveMessage, drainRefusedMessage, verifyOutcome,
  } from "#lib/components/accounts/account-state.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import { loginKeys, loginsApi } from "#lib/api/logins.ts";
  import { openAdds, openRenewals, parseLoginParam } from "#lib/components/accounts/login-flow.ts";
  import { resolve } from "$app/paths";

  const query = accountsQuery();
  const qc = useQueryClient();
  const fleet = useFleetEngines();
  const canManage = $derived($authStore.can("auth.manage"));
  const canLogin = $derived($authStore.can("auth.login"));
  // Running console sign-ins (no link or code here); accounts.login.updated keeps it current.
  // Read here too, so the dialogs open with it already known and their tabs never reorder.
  const logins = createQuery(() => ({ queryKey: loginKeys.overview(), queryFn: loginsApi.overview, enabled: $authStore.can("auth.read_metadata"), retry: false }));
  const renewals = $derived(openRenewals(logins.data));
  const adds = $derived(openAdds(logins.data));
  const hosts = hostsListQuery();
  const hostNames = $derived(new Map((hosts.data?.hosts ?? []).map((host) => [host.id, host.fqdn])));

  // One tab per engine switched on fleet-wide; `engine` in the URL keeps the tab across reloads and links.
  const filterState = new UrlFilters({ q: "", engine: "" });
  const search = $derived(filterState.values.q);
  let dialog = $state<AccountDialog | null>(null);

  const stored = $derived(query.data?.accounts ?? []);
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
  // The tab's engine judged as one pool: the summary above the table, and whether another account has room.
  const pool = $derived(enginePools(tabAccounts)[0] ?? null);
  // A search only pays off on a long list; below that it is one more control to read past.
  const SEARCH_FROM = 9;
  const searchable = $derived(tabAccounts.length >= SEARCH_FROM);
  const filtersOn = $derived(searchable && search.trim() !== "");
  const shown = $derived(sortAccounts(tabAccounts.filter((a) => !filtersOn || matchesSearch(a, search))));
  const clearFilters = () => { filterState.values.q = ""; };
  const covered = $derived(poolCoveredIds(accounts));
  // A full account is the pool working while another account of the engine still has room.
  const calmFor = (account: ProviderAccount) => (pool?.headroom ?? []).some((other) => other.id !== account.id);

  // The tab row is the engine strip (Direction B): each tab says what needs you, whether quota runs
  // out or the pace word, and the next reset, so the engine in trouble shows before a tab is chosen.
  const pace = paceQuery();
  const paced = $derived(new Map(paceEngines(pace.data, $fleet.enabled).map((entry) => [entry.engine, entry.verdict])));
  const poolsByEngine = $derived(new Map(enginePools(accounts).map((entry) => [entry.engine, entry])));
  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => { now = Date.now(); }, 60_000);
    return () => clearInterval(timer);
  });
  // "Where sessions run" for every engine that switches live (D-18): Claude always, the others while
  // their live switching is on. Elsewhere the account changes at the next launch, so there is nothing to show.
  // One query per engine, never a reactive query list: a list that grows from another query's
  // answer is rebuilt during a derived read, which Svelte refuses on client-side navigation.
  const liveReads = Object.fromEntries(ENGINES.filter((engine) => engine !== "claude").map((engine) => [engine, createQuery(() => ({
    queryKey: accountsKeys.liveSwitch(engine), queryFn: () => accountsApi.liveSwitch(engine), enabled: $fleet.isEnabled(engine),
  }))])) as Partial<Record<Engine, { data?: { live_switch?: boolean } }>>;
  const liveEngines = $derived($fleet.enabled.filter((engine) => switchesLive(engine, liveReads[engine]?.data?.live_switch)));
  // Scopes stuck for want of a proven account count with their engine's sign-ins: the operator has to act on them too.
  const scopeReads = Object.fromEntries(ENGINES.map((engine) => [engine, createQuery(() => ({
    queryKey: accountsKeys.scopes(engine), queryFn: () => accountsApi.scopes(engine), enabled: liveEngines.includes(engine),
  }))])) as Partial<Record<Engine, { data?: AccountScope[] }>>;
  const stuckScopes = (engine: Engine): number => {
    if (!liveEngines.includes(engine)) return 0;
    return stuckScopeCount(scopeReads[engine]?.data, (id) => { const account = accounts.find((a) => a.id === id); return !account || needsAttention(account); });
  };
  const facts = (engine: Engine): PoolFacts => {
    const entry = poolsByEngine.get(engine);
    const next = entry ? poolResets({ usable: entry.accounts.filter((account) => account.state === "enabled") }, now)[0] : undefined;
    return {
      engine, label: ENGINE_META[engine].label, accounts: engineAccounts(engine).length, usable: entry?.usable.length ?? 0,
      attention: engineAccounts(engine).filter(needsAttention).length + stuckScopes(engine), nearQuota: entry?.nearQuota ?? false, atLimit: entry ? poolAtLimit(entry) : false, pooled: entry?.pooled ?? false,
      pace: paced.get(engine) ?? null, nextReset: next ? Date.parse(next.at) : null,
    };
  };
  const verdict = $derived(
    query.data !== undefined
      ? accountsVerdict({ status: "ok", pools: $fleet.enabled.map(facts) })
      : query.isError ? accountsVerdict({ status: accessDenied(query.error) ? "denied" : "error" }) : accountsVerdict({ status: "pending" }),
  );
  const TAB_TONE = { danger: "text-destructive", warning: "text-warning", muted: "" } as const;

  const addDisabled = $derived($fleet.enabled.length === 0);
  const countLabel = $derived(query.data && filtersOn ? `${shown.length} of ${tabAccounts.length}` : "");

  // Changes run per account: a slow live check (Verify) of one account must not grey out the
  // actions of every other row. `pending` holds the accounts with a change in flight.
  type ChangeAction = "pause" | "resume" | "rename" | "remove" | "verify";
  let pending = $state<Record<number, ChangeAction>>({});
  const change = createMutation(() => ({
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
        input.action === "pause" ? `${name} paused. New sessions skip it; running sessions move to another account whose sign-in is proven.`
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
  }));
  const busyFor = (account: ProviderAccount) => pending[account.id] !== undefined;
  const run = (account: ProviderAccount, action: ChangeAction) => change.mutate({ account, action });
  // Pausing moves the account's running sessions: it asks first (INT-4); resuming does not.
  const toggleState = (account: ProviderAccount) => {
    if (account.state === "enabled") dialog = { kind: "pause", account };
    else run(account, "resume");
  };

  let drainError = $state<string | null>(null);
  const drain = createMutation(() => ({
    mutationFn: (input: { account: ProviderAccount; stop: boolean; target_percent?: number; overdrive?: boolean }) =>
      input.stop ? accountsApi.stopDrain(input.account.id) : accountsApi.startDrain(input.account.id, { target_percent: input.target_percent, overdrive: input.overdrive }),
    onMutate: () => { drainError = null; },
    onSuccess: (result, input) => {
      dialog = null;
      const ended = input.stop ? undefined : (result as Awaited<ReturnType<typeof accountsApi.startDrain>>).superseded?.[0];
      toast.success(input.stop ? "Drain stopped" : ended ? `Drain saved; the drain of ${ended.account_label ?? `#${ended.account_id}`} ended` : "Drain saved");
    },
    onError: (error, input) => { drainError = unprovenMoveMessage(error, displayName(input.account)) ?? drainRefusedMessage(error, displayName(input.account)) ?? error.message; },
    onSettled: () => { void qc.invalidateQueries({ queryKey: accountsKeys.all() }); },
  }));
  const openDialog = (next: AccountDialog) => { drainError = null; dialog = next; };

  const cancelLogin = createMutation(() => ({
    mutationFn: (attemptId: string) => loginsApi.cancel(attemptId),
    onSuccess: () => toast.success("Sign-in cancelled"),
    onError: (error) => toast.error(error.message),
    onSettled: () => { void qc.invalidateQueries({ queryKey: loginKeys.overview() }); },
  }));

  // `?login=new` (command palette) opens Add account on "Sign in here"; `?login=<id>` (palette,
  // Overview "Needs you") opens that account's renewal. The parameter is consumed once.
  let handledLogin = "";
  $effect(() => {
    const raw = page.url.searchParams.get("login");
    if (!raw) { handledLogin = ""; return; }
    if (raw === handledLogin) return;
    const param = parseLoginParam(raw);
    if (param?.kind === "renew" && !query.data && !query.isError) return;
    handledLogin = raw;
    if (param?.kind === "new") {
      if (canManage && !addDisabled) dialog = { kind: "add", signIn: true };
      else if (!canManage) toast.info(`Adding an account needs ${"auth.manage"}.`);
    } else if (param?.kind === "renew") {
      const target = accounts.find((account) => account.id === param.accountId && account.state !== "removing");
      if (target && canManage) dialog = { kind: "renew", account: target };
      else if (!target) toast.info("That account is not listed here any more.");
    }
    const url = new URL(page.url.href);
    url.searchParams.delete("login");
    void goto(url, { replace: true, reset: false });
  });
</script>

<PageShell title="Accounts" {verdict} width="wide" inlineActions>
  {#snippet actions()}
    {#if canManage}<Button disabled={addDisabled} title={addDisabled ? "Enable an engine under Engines before adding an account." : undefined} onclick={() => (dialog = { kind: "add" })}>Add account</Button>{/if}
  {/snippet}

  {#if adds.length > 0}
    <ul class="space-y-1 text-body-sm text-muted-foreground" aria-label="Sign-ins adding an account">
      {#each adds as attempt (attempt.attempt_id)}
        <li>
          {ENGINE_META[attempt.engine].label} sign-in in progress{attempt.mine ? "" : " by another admin"}
          {#if attempt.mine && canManage}{" · "}<Button variant="link" size="sm" class="h-auto min-h-6 p-0" aria-label={`Continue ${ENGINE_META[attempt.engine].label} sign-in`} onclick={() => (dialog = { kind: "add", signIn: true, engine: attempt.engine })}>Continue</Button>{/if}
          {#if attempt.mine || canLogin}{" · "}<Button variant="link" size="sm" class="h-auto min-h-6 p-0" disabled={cancelLogin.isPending} aria-label={`Cancel ${ENGINE_META[attempt.engine].label} sign-in`} onclick={() => cancelLogin.mutate(attempt.attempt_id)}>Cancel</Button>{/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if tab && $fleet.enabled.length === 1}
    <!-- One engine: nothing to choose between, so no tab row (2026-12-16); its state is the verdict and the summary. -->
    <div class="flex flex-col gap-4">
      <QuotaStops />
      <div class="flex flex-col gap-6 [container-type:inline-size]" data-engine={tab}>{@render panel(tab)}</div>
    </div>
  {:else if tab}
    <Tabs.Root value={tab} onValueChange={selectTab} class="flex flex-col gap-4">
      <!-- At 320 px the tabs scroll inside this strip, never the page. -->
      <div class="-m-1 max-w-full overflow-x-auto p-1">
        <Tabs.List class="w-max items-stretch justify-start" aria-label="Engines">
          {#each $fleet.enabled as engine (engine)}
            {@const mine = engineAccounts(engine)}
            {@const state = query.data ? engineTabState(facts(engine), now) : null}
            <Tabs.Trigger value={engine} class="min-h-11 shrink-0 flex-col items-start justify-center gap-0.5 px-3 text-left" data-engine={engine}>
              <span class="flex items-center gap-1.5">
                <!-- The dot is the engine's identity (persona colour), never its state. -->
                <span class={cn("h-2 w-2 shrink-0 rounded-full", ENGINE_META[engine].color)} aria-hidden="true"></span>
                {ENGINE_META[engine].label}
                {#if mine.length}<span class="tabular-nums text-muted-foreground">{mine.length}</span>{/if}
              </span>
              {#if state && (state.word || state.reset)}
                <span class="flex items-center gap-1 text-caption font-normal text-muted-foreground" data-testid="engine-tab-state">
                  {#if state.word}<span class={cn("inline-flex items-center gap-1", TAB_TONE[state.tone], state.tone !== "muted" && "font-medium")}>{#if state.tone === "danger"}<DangerIcon class="h-3 w-3" aria-hidden="true" />{:else if state.tone === "warning"}<WarningIcon class="h-3 w-3" aria-hidden="true" />{/if}{state.word}</span>{/if}
                  {#if state.word && state.reset}<span>·</span>{/if}
                  {#if state.reset}<span class="tabular-nums">{state.reset}</span>{/if}
                </span>
              {/if}
            </Tabs.Trigger>
          {/each}
        </Tabs.List>
      </div>
      <!-- Stopped sessions a resume can continue, whatever the engine; nothing when none waits. -->
      <QuotaStops />
      {#each $fleet.enabled as engine (engine)}
        <!-- The layout sits inside: a display class on the content itself would show the hidden tabs as empty gaps. -->
        <!-- It is also the size container an open account detail measures itself by (100cqw in AccountRow). -->
        <Tabs.Content value={engine} class="mt-0">{#if engine === tab}<div class="flex flex-col gap-6 [container-type:inline-size]">{@render panel(engine)}</div>{/if}</Tabs.Content>
      {/each}
    </Tabs.Root>
  {:else if query.data}
    <StateBlock state="disabled" message="All engines are disabled fleet-wide" description="Enable an engine under Engines to manage its accounts. Stored accounts are kept.">
      {#snippet action()}<Button variant="outline" href={resolve("engines")}>Configure engines</Button>{/snippet}
    </StateBlock>
  {/if}

  {#if hidden > 0}
    <p class="text-body-sm text-muted-foreground" role="status" title="Stored accounts are kept; they return when their engine is switched back on.">
      {hidden} {hidden === 1 ? "account" : "accounts"} of switched-off engines hidden · <a class="text-primary underline-offset-2 hover:underline" href={resolve("engines")}>Engines</a>
    </p>
  {/if}
</PageShell>

{#snippet panel(engine: Engine)}
  <div class="flex flex-col gap-4">
  {#if pool && query.data}
    <AccountSummary {pool}>
      {#snippet extra()}<CredentialCheck {engine} accounts={pool.accounts} onSignIn={canManage ? (account) => (dialog = { kind: "renew", account }) : undefined} />{/snippet}
    </AccountSummary>
  {/if}
  <!-- The policy is one line right under the figures; its form opens in a sheet (2026-12-16). -->
  {#key engine}<AccountPolicy {engine} {canManage} />{/key}
  </div>
  {#if query.isError && query.data}<StateBlock state="stale" cause={query.error} message={`Could not refresh accounts: ${query.error.message}.`} onRetry={() => void query.refetch()} retryLabel="Retry accounts" />{/if}
  {#if searchable}
    <Toolbar bind:search={filterState.values.q} searchPlaceholder="Search accounts" count={countLabel} filtersActive={filtersOn} onClearFilters={clearFilters} />
  {/if}

  <div id={`accounts-${engine}`} class="scroll-mt-20">
  <DataTable
    reflow
    sticky={false}
    items={shown}
    loading={query.isPending}
    error={loadFailure(query.error, "Could not load accounts")}
    onRetry={() => query.refetch()}
    key={(account) => account.id}
    filtered={filtersOn && tabAccounts.length > 0}
    onClearFilters={clearFilters}
    emptyTitle={`No ${ENGINE_META[engine].label} accounts`}
    emptyDescription={`Add credentials here, or sign in through ${ENGINE_META[engine].command} on a registered host.`}
    caption={`${ENGINE_META[engine].label} accounts`}
  >
    {#snippet emptyAction()}
      {#if canManage}<Button variant="outline" size="sm" disabled={addDisabled} onclick={() => (dialog = { kind: "add", engine })}>Add account</Button>{/if}
    {/snippet}
    {#snippet head()}
      <Table.Head>Account</Table.Head>
      <Table.Head>Sign-in</Table.Head>
      <Table.Head>Now</Table.Head>
      <Table.Head>5-hour</Table.Head>
      <Table.Head>Weekly</Table.Head>
      {#if engine === "claude"}<Table.Head>Banked</Table.Head>{/if}
      <Table.Head class="w-px"><span class="sr-only">Actions</span></Table.Head>
    {/snippet}
    {#snippet row(account)}{@render accountRow(account, engine === "claude")}{/snippet}
  </DataTable>
  </div>

  <PacePanel engines={[engine]} policyEngine={engine} />

  {#if liveEngines.includes(engine)}
    <AccountScopes {engine} accounts={accounts} {canManage} {canLogin} onSignIn={(account) => (dialog = { kind: "renew", account })} />
  {/if}
{/snippet}

{#snippet accountRow(account: ProviderAccount, bankedColumn: boolean)}
  <AccountRow
    {account}
    nested
    calm={calmFor(account)}
    peers={tabAccounts}
    {bankedColumn}
    engineOn={$fleet.isEnabled(account.engine)}
    {canManage}
    {hostNames}
    busy={busyFor(account)}
    busyAction={pending[account.id] ?? null}
    poolCovered={covered.has(account.id)}
    onQuota={() => (dialog = { kind: "quota", account })}
    onCvp={() => (dialog = { kind: "cvp", account })}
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
    onCancelLogin={(attemptId) => cancelLogin.mutate(attemptId)}
  />
{/snippet}

<AccountDialogs
  {dialog}
  scope="all"
  busy={(dialog !== null && "account" in dialog && busyFor(dialog.account)) || drain.isPending}
  {drainError}
  {accounts}
  onDrain={(account, input) => drain.mutate({ account, stop: false, ...input })}
  onStopDrain={(account) => drain.mutate({ account, stop: true })}
  onClose={() => (dialog = null)}
  onRename={(account, label) => change.mutate({ account, action: "rename", label })}
  onRemove={(account) => change.mutate({ account, action: "remove" })}
  onPause={(account) => change.mutate({ account, action: "pause" })}
  onStored={() => { dialog = null; void qc.invalidateQueries({ queryKey: accountsKeys.all() }); }}
/>
