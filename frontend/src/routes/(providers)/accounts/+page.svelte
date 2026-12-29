<script lang="ts">
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { beforeNavigate, goto } from "$app/navigation";
  import { page } from "$app/state";
  import { toast } from "svelte-sonner";
  import Plus from "@lucide/svelte/icons/plus";
  import { PageShell, ReadGate, Toolbar, DataTable, StateBlock, StatusDot } from "#lib/components/page/index.ts";
  import * as Tabs from "#lib/components/ui/tabs/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { api } from "#lib/api/client.ts";
  import { hostsListQuery } from "#lib/api/hosts.ts";
  import { runnerKeys, type RunnerStateResponse } from "#lib/api/runner.ts";
  import { accountsApi, accountsKeys, accountsQuery, paceQuery, type AccountScope, type ProviderAccount } from "#lib/api/accounts.ts";
  import { accessDenied, loadFailure } from "#lib/api/access-denied.ts";
  import { accountMark, paceEngines } from "#lib/components/accounts/pace.ts";
  import { accountsVerdict, engineTabState, type PoolFacts } from "#lib/components/accounts/accounts-verdict.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { ENGINES, ENGINE_META, isEngine, type Engine } from "#lib/constants/engines.ts";
  import { fleetDisabledTitle, useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import type { RowAction } from "#lib/components/data-table/RowActions.svelte";
  import AccountRow from "#lib/components/accounts/AccountRow.svelte";
  import AccountSheet from "#lib/components/accounts/AccountSheet.svelte";
  import EngineTabs from "#lib/components/accounts/EngineTabs.svelte";
  import PoolHeading from "#lib/components/accounts/PoolHeading.svelte";
  import { accountFacts } from "#lib/components/accounts/account-facts.ts";
  import { accountExpiry, signInExpiry } from "#lib/components/accounts/credential-check.ts";
  import AccountDialogs, { type AccountDialog } from "#lib/components/accounts/AccountDialogs.svelte";
  import AccountPolicy from "#lib/components/accounts/AccountPolicy.svelte";
  import AccountScopes from "#lib/components/accounts/AccountScopes.svelte";
  import { stuckScopeCount } from "#lib/components/accounts/account-policy.ts";
  import PacePanel from "#lib/components/accounts/PacePanel.svelte";
  import QuotaStops from "#lib/components/accounts/QuotaStops.svelte";
  import { isOpenStop } from "#lib/components/accounts/quota-stops.ts";
  import { quotaStopsQuery } from "#lib/api/quota-stops.ts";
  import { resetsSignal } from "#lib/components/dashboard/needs-you-signals.ts";
  import { engineNextReset, engineWindows } from "#lib/components/dashboard/overview.ts";
  import { runnerEngineStatus } from "#lib/components/dashboard/runner-state.ts";
  import {
    displayName, drainUnavailable, enginePools, isDraining, matchesSearch, needsAttention, poolAtLimit, poolCoveredIds, signInName, sortAccounts, switchesLive, unprovenMoveMessage, drainRefusedMessage, usageCells, verifyOutcome,
  } from "#lib/components/accounts/account-state.ts";
  import { holdNavigation } from "#lib/utils/discard.svelte.ts";
  import { periodElapsedPercent } from "#lib/utils/format.ts";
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
  // else the first engine with accounts, else the first engine switched on. Claude is open while they
  // load as well, so the tab does not jump when they arrive.
  const defaultTab = $derived<Engine | null>(
    ($fleet.isEnabled("claude") && (!query.data || accounts.some((a) => a.engine === "claude")) ? "claude" : null)
      ?? $fleet.enabled.find((engine) => accounts.some((a) => a.engine === engine))
      ?? $fleet.enabled[0]
      ?? null,
  );
  // A switched-off engine is not part of the fleet: no tab, no rows; its URL falls back to the default.
  const tabOf = (engine: string): Engine | null => (isEngine(engine) && $fleet.isEnabled(engine) ? engine : defaultTab);
  const tab = $derived(tabOf(filterState.values.engine));
  // A tab holds its engine's policy editors: leaving one with unsaved changes asks first.
  let policyDirty = $state(false);
  let leaveFor = $state<Engine | null>(null);
  const showTab = (engine: Engine) => { policyDirty = false; leaveFor = null; filterState.values.engine = engine; };
  const selectTab = (next: string) => {
    if (!isEngine(next) || next === tab) return;
    if (policyDirty) leaveFor = next;
    else showTab(next);
  };
  // An address of this page that opens another tab (the sidebar, Back) would take the draft along: it asks too.
  beforeNavigate((navigation) => {
    const to = navigation.to?.url;
    if (policyDirty && to && !navigation.willUnload && to.pathname === navigation.from?.url.pathname && tabOf(to.searchParams.get("engine") ?? "") !== tab) holdNavigation(navigation);
  });
  const engineAccounts = (engine: Engine) => accounts.filter((a) => a.engine === engine);
  const tabAccounts = $derived(tab ? engineAccounts(tab) : []);
  // The tab's engine judged as one pool: the list's heading, and whether another account has room.
  const pool = $derived(enginePools(tabAccounts)[0] ?? null);
  // A search only pays off on a long list; below that it is one more control to read past.
  const SEARCH_FROM = 9;
  const searchable = $derived(tabAccounts.length >= SEARCH_FROM);
  const filtersOn = $derived(searchable && search.trim() !== "");
  const sorted = $derived(sortAccounts(tabAccounts));
  const shown = $derived(sorted.filter((a) => !filtersOn || matchesSearch(a, search)));
  const clearFilters = () => { filterState.values.q = ""; };
  // What the marks on the bars mean, said once under the list as on the Overview.
  const legend = $derived.by(() => {
    const cells = shown.map((account) => usageCells(account)).flatMap(({ short, long }) => [short, long]);
    return { passed: cells.some((cell) => typeof cell?.used === "number" && !!cell.reset), kept: cells.some((cell) => (cell?.reserve ?? 0) > 0) };
  });
  // A failed refresh keeps the last accounts and says so once, above the list; a refusal (403) takes them away.
  const denied = $derived(accessDenied(query.error) !== null);
  const outdated = $derived(query.isError && !!query.data && !denied);
  const covered = $derived(poolCoveredIds(accounts));
  // A full account is the pool working while another account of the engine still has room.
  const calmFor = (account: ProviderAccount) => (pool?.headroom ?? []).some((other) => other.id !== account.id);

  // Each tab says what needs you, whether quota runs out or the pace word, and the next reset, so the
  // engine in trouble shows before a tab is chosen.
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
  // The same read as the list of stopped sessions below the tabs.
  const stops = quotaStopsQuery(() => $authStore.can("agent_messaging.read"));
  // Scopes stuck for want of a proven account count with their engine's sign-ins: the operator has to act on them too.
  const scopeReads = Object.fromEntries(ENGINES.map((engine) => [engine, createQuery(() => ({
    queryKey: accountsKeys.scopes(engine), queryFn: () => accountsApi.scopes(engine), enabled: liveEngines.includes(engine),
  }))])) as Partial<Record<Engine, { data?: AccountScope[] }>>;
  const stuckScopes = (engine: Engine): number => {
    if (!liveEngines.includes(engine)) return 0;
    return stuckScopeCount(scopeReads[engine]?.data, (id) => { const account = accounts.find((a) => a.id === id); return !account || needsAttention(account); });
  };
  const poolFacts = (engine: Engine): PoolFacts => {
    const entry = poolsByEngine.get(engine);
    // The Overview's "Next reset": the same engine never names two different ones.
    const next = entry ? engineNextReset(entry, engineWindows(entry, periodElapsedPercent, now), now) : null;
    const listed = engineAccounts(engine);
    const { useNow, inWindow } = resetsSignal(listed, () => true);
    // A sign-in about to end counts once: not beside the same account's failed one.
    const ends = expiryOf(engine);
    return {
      engine, label: ENGINE_META[engine].label, accounts: listed.length, usable: entry?.usable.length ?? 0,
      attention: listed.filter((account) => needsAttention(account) || ends?.account?.id === account.id || accountExpiry(account, now)).length + stuckScopes(engine) + (ends && !ends.account ? 1 : 0),
      resets: useNow + inWindow, nearQuota: entry?.nearQuota ?? false, atLimit: entry ? poolAtLimit(entry) : false, pooled: entry?.pooled ?? false,
      pace: paced.get(engine) ?? null, nextReset: next ? Date.parse(next.at) : null,
    };
  };
  const verdict = $derived(
    query.data !== undefined
      ? accountsVerdict({ status: "ok", pools: $fleet.enabled.map(poolFacts), stops: (stops.data?.stops ?? []).filter(isOpenStop).length })
      // A list that did not load says so itself, right below.
      : query.isError ? null : accountsVerdict({ status: "pending" }),
  );
  const addDisabled = $derived($fleet.enabled.length === 0);
  const countLabel = $derived(query.data && filtersOn ? `${shown.length} of ${tabAccounts.length}` : "");

  // Changes run per account: a slow live check (Verify) of one account must not grey out the
  // actions of every other row. `pending` holds the accounts with a change in flight.
  type ChangeAction = "pause" | "resume" | "rename" | "remove" | "verify";
  let pending = $state<Record<number, ChangeAction>>({});
  // Why the last change did not happen: in the question that asked for it, else in the account's row.
  let failed = $state.raw<{ account: ProviderAccount; action: ChangeAction; message: string } | null>(null);
  const dialogError = $derived(failed && dialog && "account" in dialog && dialog.kind === failed.action && dialog.account.id === failed.account.id ? failed.message : null);
  const failureOf = (account: ProviderAccount) => {
    if (failed?.account.id !== account.id || (failed.action !== "resume" && failed.action !== "verify")) return null;
    const { action, message } = failed;
    return { text: `${action === "resume" ? "Could not resume the account" : "Could not check the sign-in"}: ${message}`, onRetry: () => run(account, action) };
  };
  const change = createMutation(() => ({
    meta: { inlineError: true },
    mutationFn: async (input: { account: ProviderAccount; action: ChangeAction; label?: string }) => {
      const { account, action } = input;
      if (action === "remove") return accountsApi.remove(account.id);
      if (action === "verify") return accountsApi.verify(account.id);
      return accountsApi.update(account.id, action === "rename" ? { label: input.label } : { state: action === "pause" ? "paused" : "enabled" });
    },
    onMutate: (input) => { failed = null; pending = { ...pending, [input.account.id]: input.action }; },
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
    onError: (error, input) => { failed = { account: input.account, action: input.action, message: error.message }; },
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
    if (account.state === "enabled") openDialog({ kind: "pause", account });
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
  // The open dialog waits for the answer to its own request, so a refusal always has a place.
  const sending = $derived(drain.isPending || (dialog !== null && "account" in dialog && pending[dialog.account.id] === dialog.kind));
  const openDialog = (next: AccountDialog) => {
    drainError = failed = null;
    // A sign-in is a sheet of its own: the account's sheet makes room for it.
    if (next.kind === "renew" || next.kind === "replace") sheetOpen = false;
    dialog = next;
  };

  // The account whose sheet is open. It follows the live data; the content stays while the sheet closes.
  let sheetId = $state<number | null>(null);
  let sheetOpen = $state(false);
  const sheetAccount = $derived(accounts.find((account) => account.id === sheetId) ?? null);
  const openSheet = (account: ProviderAccount) => { sheetId = account.id; sheetOpen = true; };

  // What the credential check service last said: when it checked, and which sign-in is about to end.
  const runner = createQuery<RunnerStateResponse>(() => ({
    queryKey: runnerKeys.state(), queryFn: () => api.get<RunnerStateResponse>("/admin/runner"), enabled: $authStore.can("admin.read"), retry: false,
  }));
  const checks = $derived(runner.data?.runner ?? null);
  const expiryOf = (engine: Engine) => (engine === "claude" ? signInExpiry(runnerEngineStatus(checks, engine)?.login_expiry, engineAccounts(engine)) : null);
  const expiry = $derived(tab ? expiryOf(tab) : null);

  const factsOf = (account: ProviderAccount) =>
    accountFacts(account, { engineOn: $fleet.isEnabled(account.engine), hostNames, poolCovered: covered.has(account.id), peers: tabAccounts, expiry }, now);

  const BUSY_WORDS: Record<ChangeAction, string> = { pause: "Pausing", resume: "Resuming", rename: "Renaming", remove: "Removing", verify: "Checking the sign-in" };
  /** The account's menu, in its row and in its sheet. An action that cannot run now says why. */
  function actionsOf(account: ProviderAccount, signInShown: boolean): RowAction[] {
    const busy = busyFor(account);
    const running = busy ? `${BUSY_WORDS[pending[account.id]!]} of this account is still running` : undefined;
    const off = $fleet.isEnabled(account.engine) ? undefined : fleetDisabledTitle(ENGINE_META[account.engine].label);
    const draining = isDraining(account);
    const noDrain = off ?? drainUnavailable(account, now) ?? undefined;
    return [
      { label: "Quota policy", onClick: () => openDialog({ kind: "quota", account }) },
      ...(account.drain_max_percent !== undefined
        ? [{ label: draining ? "Change drain…" : "Drain…", onClick: () => openDialog({ kind: "drain", account }), disabled: busy || !!noDrain, reason: noDrain ?? running }]
        : []),
      // Only the one running drain of the engine can be stopped; a finished one hands back by itself.
      ...(draining ? [{ label: "Stop drain", onClick: () => openDialog({ kind: "stopDrain", account }), disabled: busy, reason: running }] : []),
      ...(account.engine === "claude" ? [{ label: "Mythos access…", onClick: () => openDialog({ kind: "cvp", account }) }] : []),
      { label: "Rename", onClick: () => openDialog({ kind: "rename", account }) },
      // The row's button carries it while the sign-in needs one; one action, one name.
      ...(signInShown ? [] : [{ label: "Sign in…", onClick: () => openDialog({ kind: "renew", account }), disabled: !!off, reason: off }]),
      { label: "Replace credentials", onClick: () => openDialog({ kind: "replace", account }), disabled: !!off, reason: off },
      { label: pending[account.id] === "verify" ? "Verifying…" : "Verify", onClick: () => run(account, "verify"), disabled: busy || !!off, reason: off ?? running },
      { label: account.state === "enabled" ? "Pause…" : "Resume", onClick: () => toggleState(account), disabled: busy, reason: running },
      { label: "Remove account", onClick: () => openDialog({ kind: "remove", account }), destructive: true, disabled: busy, reason: running },
    ];
  }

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

<PageShell title="Accounts" {verdict} phoneVerdict="lead" inlineActions>
  {#snippet actions()}
    {#if canManage}<Button disabled={addDisabled} title={addDisabled ? "Turn an engine on under Engines before adding an account." : undefined} onclick={() => openDialog({ kind: "add" })}><Plus class="h-4 w-4" aria-hidden="true" />Add account</Button>{/if}
  {/snippet}

  {#if adds.length > 0}
    <ul class="space-y-1 text-body-sm text-muted-foreground" aria-label="Sign-ins adding an account">
      {#each adds as attempt (attempt.attempt_id)}
        {@const label = ENGINE_META[attempt.engine].label}
        <li class="flex flex-wrap items-center gap-x-1.5">
          <StatusDot state="working" class="mr-0.5" />{label} sign-in in progress{attempt.mine ? "" : " by another admin"}
          {#if attempt.mine && canManage}{" · "}<Button variant="link" size="sm" class="h-auto min-h-6 p-0" aria-label={`Continue ${label} sign-in`} onclick={() => openDialog({ kind: "add", signIn: true, engine: attempt.engine })}>Continue</Button>{/if}
          {#if attempt.mine || canLogin}{" · "}<Button variant="link" size="sm" class="h-auto min-h-6 p-0" disabled={cancelLogin.isPending} aria-label={`Cancel ${label} sign-in`} onclick={() => cancelLogin.mutate(attempt.attempt_id)}>Cancel</Button>{/if}
        </li>
      {/each}
    </ul>
  {/if}

  <ReadGate what="accounts" reads={[query, pace]}>
    {#if tab && $fleet.enabled.length === 1}
      <!-- One engine: nothing to choose between, so no tab row; its logo stands at the list's heading. -->
      <div class="space-y-6" data-engine={tab}><QuotaStops />{@render panel(tab)}</div>
    {:else if tab}
      <!-- With an unsaved draft a tab opens on a click or Enter only: "Keep editing" gives the focus back to the tab, which must not ask again. -->
      <Tabs.Root bind:value={() => tab, selectTab} activationMode={policyDirty ? "manual" : "automatic"} class="flex flex-col gap-6">
        <EngineTabs tabs={$fleet.enabled.map((engine) => ({ engine, count: engineAccounts(engine).length, state: query.data ? engineTabState(poolFacts(engine), now) : null }))} />
        <!-- Stopped sessions a resume can continue, whatever the engine; nothing when none waits. -->
        <QuotaStops />
        {#each $fleet.enabled as engine (engine)}
          <Tabs.Content value={engine} class="mt-0">{#if engine === tab}{@render panel(engine)}{/if}</Tabs.Content>
        {/each}
      </Tabs.Root>
    {:else if query.data}
      <StateBlock state="disabled" message="All engines are off" description="Turn an engine on to manage its accounts. Stored accounts are kept.">
        {#snippet action()}<Button variant="outline" href={resolve("engines")}>Configure engines</Button>{/snippet}
      </StateBlock>
    {/if}
  </ReadGate>

  {#if hidden > 0}
    <p class="text-body-sm text-muted-foreground" role="status" title="Stored accounts are kept; they return when their engine is switched back on.">
      {hidden} {hidden === 1 ? "account" : "accounts"} of switched-off engines hidden · <a class="link" href={resolve("engines")}>Engines</a>
    </p>
  {/if}
</PageShell>

{#snippet panel(engine: Engine)}
  <div class="space-y-10">
    <div id={`accounts-${engine}`} class="scroll-mt-20 space-y-3">
      {#if pool && query.data && !denied}<PoolHeading {engine} {pool} status={checks} {expiry} logo={$fleet.enabled.length === 1} />
      {:else if query.isPending}<h2 class="mb-8 flex min-h-8 items-center text-h2">{ENGINE_META[engine].label} accounts</h2>{/if}
      {#if outdated}<StateBlock state="stale" message={`Could not refresh accounts: ${query.error?.message}.`} onRetry={() => void query.refetch()} retryLabel="Retry accounts" />{/if}
      {#if searchable}
        <Toolbar bind:search={filterState.values.q} searchPlaceholder="Search accounts" count={countLabel} filtersActive={filtersOn} onClearFilters={clearFilters} />
      {/if}
      <DataTable
        reflow
        sticky={false}
        items={shown}
        loading={query.isPending}
        error={outdated ? null : loadFailure(query.error, "Could not load accounts")}
        onRetry={() => query.refetch()}
        key={(account) => account.id}
        filtered={filtersOn && tabAccounts.length > 0}
        onClearFilters={clearFilters}
        emptyTitle={`No ${ENGINE_META[engine].label} accounts`}
        emptyDescription={`Add credentials here, or sign in through ${ENGINE_META[engine].command} on a registered host.`}
        caption={`${ENGINE_META[engine].label} accounts`}
      >
        {#snippet emptyAction()}
          {#if canManage}<Button variant="outline" size="sm" disabled={addDisabled} onclick={() => openDialog({ kind: "add", engine })}>Add account</Button>{/if}
        {/snippet}
        {#snippet head()}
          <Table.Head>Account</Table.Head>
          {#each ["5-hour", "Weekly"] as column (column)}
            <Table.Head class="w-[27%] sm:px-4"><span class="flex justify-between gap-3">{column}<span class="font-normal" aria-hidden="true">resets</span></span></Table.Head>
          {/each}
          <Table.Head class="w-9 pl-0 pr-1"><span class="sr-only">Actions</span></Table.Head>
        {/snippet}
        {#snippet row(account)}
          {@const facts = factsOf(account)}
          {@const login = renewals.get(account.id) ?? null}
          <AccountRow
            {account}
            {facts}
            {canManage}
            {canLogin}
            {login}
            calm={calmFor(account)}
            busy={busyFor(account)}
            busyAction={pending[account.id] ?? null}
            failure={failureOf(account)}
            actions={actionsOf(account, facts.remedy === "sign-in" && !login)}
            onOpen={() => openSheet(account)}
            onVerify={() => run(account, "verify")}
            onRenew={() => openDialog({ kind: "renew", account })}
            onCancelLogin={(attemptId) => cancelLogin.mutate(attemptId)}
          />
        {/snippet}
      </DataTable>
      {#if legend.passed || legend.kept}
        <p class="flex flex-wrap items-center gap-x-5 gap-y-1 text-caption text-muted-foreground" data-testid="usage-legend">
          {#if legend.passed}<span class="flex items-center gap-1.5"><span class="h-3 w-0.5 rounded-full bg-foreground" aria-hidden="true"></span>Time passed in the period</span>{/if}
          {#if legend.kept}<span class="flex items-center gap-1.5"><span class="h-1.5 w-4 rounded-full bg-muted-foreground/35" aria-hidden="true"></span>Reserved for you</span>{/if}
        </p>
      {/if}
    </div>

    <PacePanel {engine} order={sorted.map((account) => account.id)} />
    {#key engine}<AccountPolicy {engine} {canManage} bind:dirty={policyDirty} />{/key}
    {#if liveEngines.includes(engine)}
      <AccountScopes {engine} accounts={accounts} {canManage} {canLogin} onSignIn={(account) => openDialog({ kind: "renew", account })} />
    {/if}
  </div>
{/snippet}

{#if sheetAccount}
  {@const account = sheetAccount}
  {@const facts = factsOf(account)}
  <AccountSheet
    open={sheetOpen}
    {account}
    {facts}
    {hostNames}
    {canManage}
    mark={accountMark(pace.data, account.engine, account.id)}
    calm={calmFor(account)}
    busy={busyFor(account)}
    failure={failureOf(account)}
    actions={actionsOf(account, facts.remedy === "sign-in")}
    onClose={() => (sheetOpen = false)}
    onRenew={() => openDialog({ kind: "renew", account })}
    onVerify={() => run(account, "verify")}
  />
{/if}

<ConfirmDialog
  bind:open={() => leaveFor !== null, (open) => { if (!open) leaveFor = null; }}
  title="Discard policy changes?"
  description={tab ? `Your changes to how ${ENGINE_META[tab].label} work is shared are not saved.` : undefined}
  confirmLabel="Discard changes"
  cancelLabel="Keep editing"
  destructive
  onConfirm={() => { if (leaveFor) showTab(leaveFor); }}
/>

<AccountDialogs
  {dialog}
  defaultEngine={tab ?? undefined}
  busy={(dialog !== null && "account" in dialog && busyFor(dialog.account)) || drain.isPending}
  {sending}
  {drainError}
  error={dialogError}
  {accounts}
  onDrain={(account, input) => drain.mutate({ account, stop: false, ...input })}
  onStopDrain={(account) => drain.mutate({ account, stop: true })}
  onClose={() => (dialog = null)}
  onRename={(account, label) => change.mutate({ account, action: "rename", label })}
  onRemove={(account) => change.mutate({ account, action: "remove" })}
  onPause={(account) => change.mutate({ account, action: "pause" })}
  onStored={(outcome) => {
    // Refused or not confirmed yet: the sheet stays with what was pasted and says why.
    if (outcome === "verified") dialog = null;
    void qc.invalidateQueries({ queryKey: accountsKeys.all() });
  }}
/>
