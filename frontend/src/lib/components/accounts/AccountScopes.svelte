<script lang="ts">
  /**
   * Which account the sessions of each host run on: one row per host, user and credential directory,
   * whose sessions share one account and so move together. Shown for every engine that switches live;
   * a row that waits for the operator comes first and carries its remedies.
   */
  import { resolve } from "$app/paths";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import ArrowLeftRight from "@lucide/svelte/icons/arrow-left-right";
  import Info from "@lucide/svelte/icons/info";
  import { accountsApi, accountsKeys, type AccountScope, type ProviderAccount } from "#lib/api/accounts.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { IconAction, ListRow, RowList, Section, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import { MYTHOS_TARGET_REASON, boundReasonText, scopePauseStatus, switchReasonText, switchTargets, withdrawalText } from "./account-policy";
  import { displayName, proofGapText, unprovenMoveMessage } from "./account-state";

  type Props = {
    engine: Engine;
    accounts: readonly ProviderAccount[];
    canManage: boolean;
    /** Opens the bound account's sign-in, the same sheet as the account row's own button. */
    onSignIn?: (account: ProviderAccount) => void;
    /** The sign-in needs `auth.login`; without it the action is not offered. */
    canLogin?: boolean;
  };
  let { engine, accounts, canManage, onSignIn, canLogin = false }: Props = $props();

  const qc = useQueryClient();
  const query = createQuery(() => ({ queryKey: accountsKeys.scopes(engine), queryFn: () => accountsApi.scopes(engine) }));
  const label = $derived(ENGINE_META[engine].label);
  // Claude always switches live; elsewhere it depends on what every lease of the scope can do.
  const always = $derived(engine === "claude");
  const switchWay = (scope: AccountScope): "live" | "restart" | "launch" =>
    always || !Array.isArray(scope.switch_modes) || scope.switch_modes.includes("live") ? "live" : scope.switch_modes.includes("restart") ? "restart" : "launch";
  // The server refuses a switch of a scope that cannot (`account_switch_unsupported`): no button, it says why.
  const WAY_NOTE = { restart: "switches with a restart", launch: "changes account at its next launch" } as const;

  const scopes = $derived(Array.isArray(query.data) ? query.data : null);
  const rank = (scope: AccountScope) => (scope.attention ? 0 : scope.account_switch ? 1 : 2);
  const sorted = $derived([...(scopes ?? [])].sort((a, b) => rank(a) - rank(b)));
  const FEW = 8;
  let all = $state(false);
  const shown = $derived(all || sorted.length <= FEW + 1 ? sorted : sorted.slice(0, FEW));
  const rowKey = (scope: AccountScope) => `${scope.host_id}:${scope.scope_id}`;

  const accountOf = (id: number) => accounts.find((account) => account.id === id);
  const nameOf = (id: number) => { const account = accountOf(id); return account ? displayName(account) : `#${id}`; };
  const toAccounts = (): void => document.getElementById(`accounts-${engine}`)?.scrollIntoView({ block: "start" });

  let target = $state<AccountScope | null>(null);
  let choice = $state("");
  let switchError = $state<string | null>(null);
  const options = $derived(target ? switchTargets(accounts, engine, target.account_id, target.requires_mythos === true) : []);
  $effect(() => { if (target) { choice = ""; switchError = null; } });
  const change = createMutation(() => ({
    mutationFn: (input: { scope: AccountScope; account_id: number }) => accountsApi.switchScope({ engine, host_id: input.scope.host_id, scope_id: input.scope.scope_id, account_id: input.account_id }),
    onMutate: () => { switchError = null; },
    onSuccess: (_data, input) => {
      target = null;
      toast.success(always
        ? "Switch requested. Sessions change with their next model request; older wrappers at the next gap between turns."
        : switchWay(input.scope) === "restart"
          ? "Switch requested. The wrapper restarts its backend, then the sessions go on."
          : "Switch requested. Sessions change at the next gap between turns.");
    },
    // Beside the form (INT-5); a target whose sign-in could not be proven gets its own message.
    onError: (error, input) => { switchError = unprovenMoveMessage(error, nameOf(input.account_id)) ?? error.message; toast.error(switchError); },
    onSettled: () => { void qc.invalidateQueries({ queryKey: accountsKeys.scopes(engine) }); void qc.invalidateQueries({ queryKey: accountsKeys.all() }); },
  }));
</script>

{#snippet attention(scope: AccountScope)}
  {@const mythos = scope.attention?.kind === "mythos_target_unavailable"}
  <div class="relative z-10 mt-1 space-y-2" data-testid="scope-attention" role="status">
    <p class="flex items-start gap-1.5">
      <WarningIcon class="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
      <span class="min-w-0"><span class="font-medium text-warning">Stuck: no {mythos ? "CVP-verified" : "proven"} account</span>{" · "}{scope.account_label} cannot carry on{!mythos && scope.attention?.bound_proof_gap ? ` (${proofGapText(scope.attention.bound_proof_gap)})` : ""}{mythos ? ", and only a CVP-verified account can take a Mythos session. Resume it, or give another one Mythos access." : ", and no other account's sign-in is proven."}{" · "}<Timestamp value={scope.attention?.at ?? null} compact /></span>
    </p>
    <div class="flex flex-wrap gap-2">
      {#if !mythos && canManage && canLogin && onSignIn && accountOf(scope.account_id)}<Button size="sm" variant="outline" onclick={() => onSignIn(accountOf(scope.account_id)!)}>Sign in…</Button>{/if}
      <Button size="sm" variant="outline" onclick={toAccounts}>{mythos ? "Show accounts" : "Verify another account"}</Button>
    </div>
  </div>
{/snippet}

{#if scopes || query.isPending || query.isError}
  <Section title={`Where ${label} sessions run`}>
    {#if query.isPending}
      <StateBlock state="loading" rows={3} />
    {:else if !scopes}
      <StateBlock state="error" cause={query.error} message={`Could not load where ${label} sessions run: ${query.error?.message ?? "no answer"}`} onRetry={() => void query.refetch()} />
    {:else if !scopes.length}
      <p class="text-body-sm text-muted-foreground" data-testid="scopes-empty">No {label} session holds an account right now.</p>
    {:else}
      <RowList label={`Where ${label} sessions run`}>
        {#each shown as scope (rowKey(scope))}
          {@const way = switchWay(scope)}
          {@const bound = scope.bound_reason === "rollback" || scope.bound_reason === "unusable" ? boundReasonText(scope.bound_reason) : null}
          {@const pausing = scopePauseStatus({ pending: scope.account_switch !== null, sessions: scope.sessions, pause: scope.pause })}
          {@const withdrawal = !scope.account_switch && scope.last_withdrawal ? withdrawalText(scope.last_withdrawal, nameOf, proofGapText) : null}
          {@const host = scope.host_fqdn ?? `Host ${scope.host_id}`}
          <ListRow title={host} href={resolve(`hosts/${scope.host_id}`)} testId="scope">
            {#snippet metaContent()}
              <p><span class="text-foreground">{scope.account_label}</span>{" · "}<span class="tabular-nums">{scope.sessions}</span> {scope.sessions === 1 ? "session" : "sessions"}{#if way !== "live"}{" · "}<span data-testid="scope-switch-way">{WAY_NOTE[way]}</span>{/if}{#if scope.requires_mythos}{" · "}<span data-testid="scope-mythos">runs Mythos, needs a CVP-verified account</span>{/if}{#if scope.bound_at}{" · since "}<Timestamp value={scope.bound_at} compact />{/if}</p>
              {#if bound}<p data-testid="scope-bound-reason">{bound}{#if scope.previous_account_id}{" "}Before: {nameOf(scope.previous_account_id)}.{/if}</p>{/if}
              <!-- A pending switch applies itself; nothing waits for the operator, so it is plain words. -->
              {#if scope.account_switch}<p><span class="text-foreground" title={scope.account_switch.account_email ?? undefined} data-testid="scope-switch">To {scope.account_switch.account_label}</span>, requested by {switchReasonText(scope.account_switch.reason)}{#if scope.account_switch.requested_at}{" "}<Timestamp value={scope.account_switch.requested_at} compact />{/if}{#if !scope.pause?.round}, not applied yet{/if}</p>
              {:else if withdrawal}<p class:text-foreground={withdrawal.notable} data-testid="scope-withdrawal">{withdrawal.text}{" "}<Timestamp value={scope.last_withdrawal?.at ?? null} compact /></p>{/if}
              {#if pausing}<p class:text-foreground={pausing.tone === "blocked"} data-testid="scope-pause-status">{pausing.text}{#if pausing.retryAt}{" "}Next attempt <Timestamp value={pausing.retryAt} compact />.{/if}</p>{/if}
              {#if scope.attention}{@render attention(scope)}{/if}
            {/snippet}
            {#snippet actions()}
              {#if canManage && way !== "launch"}<IconAction size="sm" label={`Switch ${host} to another account`} onclick={() => (target = scope)}><ArrowLeftRight aria-hidden="true" /></IconAction>{/if}
            {/snippet}
          </ListRow>
        {/each}
      </RowList>
      {#if shown.length < sorted.length}<Button variant="ghost" size="sm" class="-ml-3 mt-1" onclick={() => (all = true)}>Show all {sorted.length}</Button>{/if}
    {/if}
  </Section>
{/if}

<Dialog.Root open={target !== null} onOpenChange={(open) => { if (!open) target = null; }}>
  <Dialog.Content size="sm">
    <form onsubmit={(event) => { event.preventDefault(); if (target && choice) change.mutate({ scope: target, account_id: Number(choice) }); }}>
      <Dialog.Header>
        <Dialog.Title>Switch {target?.host_fqdn ?? "sessions"} to another account</Dialog.Title>
        <Dialog.Description>{target?.sessions === 1 ? "1 session" : `All ${target?.sessions ?? 0} sessions`} of this user on this host, now on {target?.account_label}.</Dialog.Description>
      </Dialog.Header>
      <div class="my-5 grid gap-1.5">
        <div class="flex items-center gap-1">
          <Label for="scope-switch-target">New account</Label>
          <InfoTip label="About the switch" class="-my-1 min-h-7 min-w-7 justify-center text-muted-foreground hover:text-foreground">
            <Info class="h-3.5 w-3.5" aria-hidden="true" />
            {#snippet content()}
              <div class="space-y-1.5 text-body-sm">
                <p>With cxx 0.9.222 the next model request uses the new sign-in, also in the middle of a turn. Older wrappers wait for a gap between turns, or for a pause. Each session rebuilds its prompt cache once.</p>
                <p>Enabled, verified {label} accounts are offered. One whose sign-in is not proven right now is checked first; if that fails, nothing moves.</p>
              </div>
            {/snippet}
          </InfoTip>
        </div>
        <SimpleSelect id="scope-switch-target" class="w-full" bind:value={choice} placeholder={options.length ? "Choose an account" : "No other verified account"} {options} disabled={options.length === 0} />
        {#if target?.requires_mythos}<p class="text-body-sm text-muted-foreground" data-testid="scope-switch-mythos">A session here runs a Mythos model. {MYTHOS_TARGET_REASON}.</p>{/if}
        {#if switchError}<p class="text-body-sm text-destructive" role="alert" data-testid="scope-switch-error">{switchError}</p>{/if}
      </div>
      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => (target = null)}>Cancel</Button>
        <Button type="submit" disabled={change.isPending || !choice}>Request switch</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
