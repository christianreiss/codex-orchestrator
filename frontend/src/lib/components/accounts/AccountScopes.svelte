<script lang="ts">
  /**
   * Live scopes of one engine: one row per host + user + native credential directory. Every
   * session of that user on that host shares the scope's account, so a switch moves them all.
   * Shown for every engine that switches live (D-18): Claude always, Codex, Grok and Kimi while
   * their live switching is on. There a scope whose wrapper cannot switch says so on its row.
   */
  import { resolve } from "$app/paths";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { accountsApi, accountsKeys, type AccountScope, type ProviderAccount } from "#lib/api/accounts.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Section, DataTable, Timestamp } from "#lib/components/page/index.ts";
  import { MYTHOS_TARGET_REASON, boundReasonText, scopePauseStatus, switchReasonText, switchTargets, withdrawalText } from "./account-policy";
  import { displayName, proofGapText, unprovenMoveMessage } from "./account-state";

  type Props = {
    engine: Engine;
    accounts: readonly ProviderAccount[];
    canManage: boolean;
    /** Opens the bound account's sign-in, the same dialog as the row's own button. */
    onSignIn?: (account: ProviderAccount) => void;
    /** The sign-in needs `auth.login`; without it the action is not offered. */
    canLogin?: boolean;
  };
  let { engine, accounts, canManage, onSignIn, canLogin = false }: Props = $props();

  const qc = useQueryClient();
  const query = createQuery(() => {
    const e = engine;
    return { queryKey: accountsKeys.scopes(e), queryFn: () => accountsApi.scopes(e) };
  });
  const label = $derived(ENGINE_META[engine].label);
  // Claude scopes always switch live; on the other engines it depends on what every lease of the scope
  // can do (`switch_modes`): live in place, a backend restart, or nothing until the next launch.
  const always = $derived(engine === "claude");
  const switchWay = (scope: AccountScope): "live" | "restart" | "launch" =>
    always || !Array.isArray(scope.switch_modes) || scope.switch_modes.includes("live") ? "live" : scope.switch_modes.includes("restart") ? "restart" : "launch";
  // A scope that cannot switch at all is refused by the server (`account_switch_unsupported`): no button, it says why.
  const WAY_NOTE = { restart: "Switches with a restart", launch: "Changes account at its next launch" } as const;

  let target = $state<AccountScope | null>(null);
  let choice = $state("");
  const options = $derived(target ? switchTargets(accounts, engine, target.account_id, target.requires_mythos === true) : []);
  let switchError = $state<string | null>(null);
  $effect(() => { if (target) { choice = ""; switchError = null; } });
  const nameOf = (id: number) => {
    const account = accounts.find((a) => a.id === id);
    return account ? displayName(account) : `#${id}`;
  };

  const accountOf = (id: number) => accounts.find((a) => a.id === id);
  const toAccounts = (): void => document.getElementById(`accounts-${engine}`)?.scrollIntoView({ block: "start" });

  const rowKey = (scope: AccountScope) => `${scope.host_id}:${scope.scope_id}`;
  const change = createMutation(() => ({
    mutationFn: (input: { scope: AccountScope; account_id: number }) => accountsApi.switchScope({ engine, host_id: input.scope.host_id, scope_id: input.scope.scope_id, account_id: input.account_id }),
    onMutate: () => { switchError = null; },
    onSuccess: (_data, input) => {
      target = null;
      toast.success(always
        ? "Switch requested. Sessions take the new sign-in with their next model request, also mid-turn; older wrappers wait for a gap between turns or a pause."
        : switchWay(input.scope) === "restart"
          ? "Switch requested. The wrapper restarts its backend with the new sign-in; sessions continue after it."
          : "Switch requested. Sessions take the new sign-in while they run, at the next gap between turns.");
    },
    // Beside the form (INT-5); a target whose login could not be proven gets its own message.
    onError: (error, input) => { switchError = unprovenMoveMessage(error, nameOf(input.account_id)) ?? error.message; toast.error(switchError); },
    onSettled: () => { void qc.invalidateQueries({ queryKey: accountsKeys.scopes(engine) }); void qc.invalidateQueries({ queryKey: accountsKeys.all() }); },
  }));
</script>

<Section title={`Where ${label} sessions run`} description={query.data && query.data.length === 0 ? undefined : "Which account each host and user runs on now. A switch moves all sessions of that user on that host, because they share one credential file."}>
  {#if query.data && query.data.length === 0}
    <!-- Nothing to switch: one line, not an empty table. -->
    <p class="text-body-sm text-muted-foreground" data-testid="scopes-empty">No {label} session holds an account right now.</p>
  {:else}
  <DataTable
    reflow
    items={query.data}
    loading={query.isPending}
    error={query.error ?? null}
    onRetry={() => query.refetch()}
    key={rowKey}
    emptyTitle="No active scopes"
    emptyDescription={`A scope appears while a ${label} session holds an account on a host.`}
    caption={`Where ${label} sessions run`}
  >
    {#snippet head()}
      <Table.Head>Host</Table.Head>
      <Table.Head>Account</Table.Head>
      <Table.Head class="text-right">Sessions</Table.Head>
      <Table.Head>Pending switch</Table.Head>
      <Table.Head class="w-10"><span class="sr-only">Actions</span></Table.Head>
    {/snippet}
    {#snippet row(scope)}
      <Table.Row>
        <Table.Cell class="min-w-40"><a class="text-primary underline-offset-2 hover:underline" href={resolve(`hosts/${scope.host_id}`)}>{scope.host_fqdn}</a></Table.Cell>
        <Table.Cell class="whitespace-nowrap">
          <span class="font-medium">{scope.account_label}</span>{#if scope.bound_at}<span class="text-caption text-muted-foreground">{" · since "}<Timestamp value={scope.bound_at} /></span>{/if}
          {@const bound = boundReasonText(scope.bound_reason)}
          {#if scope.requires_mythos}
            <!-- An attribute of the scope, not a fault: neutral, and said in words (VIS-4). -->
            <div class="whitespace-normal text-caption text-muted-foreground" data-testid="scope-mythos">Runs Mythos: it can only move to a CVP-verified account.</div>
          {/if}
          {#if bound && (scope.bound_reason === "rollback" || scope.bound_reason === "unusable")}
            <div class="whitespace-normal text-caption text-muted-foreground" data-testid="scope-bound-reason">{bound}{#if scope.previous_account_id}{" "}Before: {nameOf(scope.previous_account_id)}.{/if}</div>
          {/if}
        </Table.Cell>
        <Table.Cell class="whitespace-nowrap text-body-sm tabular-nums sm:text-right"><span class="text-muted-foreground sm:hidden">Sessions:{" "}</span>{scope.sessions}{@const way = switchWay(scope)}{#if way !== "live"}<div class="whitespace-normal text-caption text-muted-foreground" data-testid="scope-switch-way">{WAY_NOTE[way]}</div>{/if}</Table.Cell>
        <Table.Cell class="text-body-sm">
          {@const pausing = scopePauseStatus({ pending: scope.account_switch !== null, sessions: scope.sessions, pause: scope.pause })}
          {@const withdrawal = !scope.account_switch && scope.last_withdrawal ? withdrawalText(scope.last_withdrawal, nameOf, proofGapText) : null}
          <!-- The reflowed row has no column header: name the value the way "Sessions:" does. -->
          <span class="text-muted-foreground sm:hidden" data-testid="scope-switch-label">Pending switch:{" "}</span>
          {#if scope.attention?.kind === "no_proven_target"}
            <!-- Stated in words; the danger tone only supports it (VIS-4). -->
            <div class="mb-1 grid gap-0.5" data-testid="scope-attention" role="status">
              <span><Badge variant="danger">Stuck: no proven account</Badge></span>
              <span class="text-caption text-foreground">
                {scope.account_label} cannot carry on{scope.attention.bound_proof_gap ? ` (${proofGapText(scope.attention.bound_proof_gap)})` : ""}, and no other account's sign-in is proven, so the sessions stay where they are. Sign in again, or verify another account.
                Raised <Timestamp value={scope.attention.at} />.
              </span>
              <!-- Both remedies the sentence names, on the row that raises it. -->
              <span class="flex flex-wrap gap-2">
                {#if canManage && canLogin && onSignIn && accountOf(scope.account_id)}
                  <Button size="sm" variant="outline" onclick={() => onSignIn(accountOf(scope.account_id)!)}>Sign in…</Button>
                {/if}
                <Button size="sm" variant="outline" onclick={toAccounts}>Verify another account</Button>
              </span>
            </div>
          {:else if scope.attention?.kind === "mythos_target_unavailable"}
            <!-- Stated in words; the danger tone only supports it (VIS-4). -->
            <div class="mb-1 grid gap-0.5" data-testid="scope-attention" role="status">
              <span><Badge variant="danger">Stuck: no CVP-verified account</Badge></span>
              <span class="text-caption text-foreground">
                {scope.account_label} cannot carry on, and the scope runs Mythos, which only a CVP-verified account can take, so its sessions stay where they are. Resume the account, or mark another verified account "Mythos access".
                Raised <Timestamp value={scope.attention.at} />.
              </span>
              <span class="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onclick={toAccounts}>Show accounts</Button>
              </span>
            </div>
          {/if}
          {#if scope.account_switch}
            <!-- A pending switch applies itself; nothing waits on the operator, so it is plain words (C1). -->
            <span class="font-medium" data-testid="scope-switch">To {scope.account_switch.account_label}</span>{#if scope.account_switch.account_email && scope.account_switch.account_email !== scope.account_switch.account_label}<span class="text-caption text-muted-foreground">{" "}{scope.account_switch.account_email}</span>{/if}
            <div class="text-caption text-muted-foreground">
              Requested by {switchReasonText(scope.account_switch.reason)}{#if scope.account_switch.requested_at}{" "}<Timestamp value={scope.account_switch.requested_at} />{/if}{#if !scope.pause?.round}, not applied yet{/if}
            </div>
          {:else if withdrawal}
            <div class={withdrawal.notable ? "text-caption text-foreground" : "text-caption text-muted-foreground"} data-testid="scope-withdrawal">
              {withdrawal.text}{" "}<Timestamp value={scope.last_withdrawal?.at ?? null} />
            </div>
          {:else if !pausing && !scope.attention}
            <span class="text-muted-foreground">None</span>
          {/if}
          {#if pausing}
            <!-- Said in words; the tone only adds emphasis (VIS-4). -->
            <div class={pausing.tone === "blocked" ? "text-caption text-foreground" : "text-caption text-muted-foreground"} data-testid="scope-pause-status">
              {pausing.text}{#if pausing.retryAt}{" "}Next attempt <Timestamp value={pausing.retryAt} />.{/if}
            </div>
          {/if}
        </Table.Cell>
        <Table.Cell class="whitespace-nowrap text-right max-sm:text-left">
          {#if canManage && switchWay(scope) !== "launch"}<Button variant="outline" size="sm" class="whitespace-nowrap" onclick={() => (target = scope)}>Switch to…</Button>{/if}
        </Table.Cell>
      </Table.Row>
    {/snippet}
  </DataTable>
  {/if}
</Section>

<Dialog.Root open={target !== null} onOpenChange={(open) => { if (!open) target = null; }}>
  <Dialog.Content size="md">
    <form onsubmit={(event) => { event.preventDefault(); if (target && choice) change.mutate({ scope: target, account_id: Number(choice) }); }}>
      <Dialog.Header>
        <Dialog.Title>Switch {target?.host_fqdn ?? "scope"} to another account</Dialog.Title>
        <Dialog.Description>
          Now on {target?.account_label}. With cxx 0.9.222 the switch applies at once, also in the middle of a turn: each session's next model request uses the new sign-in, and a request already in flight finishes on the old one. Older wrappers wait for a gap between turns, or for a pause. It moves all {target?.sessions ?? 0} {target?.sessions === 1 ? "session" : "sessions"} of this user on this host. Each session rebuilds its prompt cache once.
        </Dialog.Description>
      </Dialog.Header>
      <div class="my-4 grid gap-1.5">
        <Label for="scope-switch-target">New account</Label>
        <SimpleSelect id="scope-switch-target" class="w-full" bind:value={choice} placeholder={options.length ? "Choose an account" : "No other verified account"} options={options} disabled={options.length === 0} />
        <p class="text-body-sm text-muted-foreground">Only enabled, verified {label} accounts are offered. One whose sign-in is not proven right now is checked first; if that check fails, nothing moves.</p>
        {#if target?.requires_mythos}<p class="text-body-sm text-muted-foreground" data-testid="scope-switch-mythos">A session of this scope runs a Mythos model. {MYTHOS_TARGET_REASON}, so other accounts are listed but cannot be chosen.</p>{/if}
        {#if switchError}<p class="text-body-sm text-destructive" role="alert" data-testid="scope-switch-error">{switchError}</p>{/if}
      </div>
      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => (target = null)}>Cancel</Button>
        <Button type="submit" disabled={change.isPending || !choice}>Request switch</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
