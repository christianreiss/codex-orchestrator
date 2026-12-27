<script lang="ts">
  /**
   * Starts a drain of one account or changes the running one: how far it goes, and what that means for the
   * sessions already running. Mounted per opening, so the draft starts from the account as it stands.
   */
  import { untrack } from "svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import Info from "@lucide/svelte/icons/info";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { MoreOptions, Timestamp } from "#lib/components/page/index.ts";
  import { accountsApi, accountsKeys, type ProviderAccount } from "#lib/api/accounts.ts";
  import { ENGINE_META } from "#lib/constants/engines.ts";
  import { backTime, displayName, drainMovesRunning, isDraining, quotaExhausted, readingAge, runningDrainElsewhere, usedNow } from "./account-state";

  type Props = {
    account: ProviderAccount;
    /** Every listed account: one drain per engine runs, so a new one names the drain it ends. */
    accounts: readonly ProviderAccount[];
    busy: boolean;
    error: string | null;
    onDrain: (input: { target_percent: number; overdrive: boolean }) => void;
    onCancel: () => void;
  };
  let { account, accounts, busy, error, onDrain, onCancel }: Props = $props();

  const MIN = 50;
  const engine = $derived(ENGINE_META[account.engine].label);
  const running = $derived(isDraining(account) ? account.drain! : null);
  // The maximum keeps the account's reserve; overdrive may go past it (null: no reserve to run into).
  const reserveMax = $derived(account.drain_max_percent ?? 100);
  const overdriveMax = $derived(account.drain_overdrive_max_percent ?? null);
  const handover = $derived(account.drain_ceiling_percent ?? reserveMax);
  let overdrive = $state(untrack(() => running?.overdrive === true));
  const max = $derived(overdrive && overdriveMax !== null ? overdriveMax : reserveMax);
  let target = $state(untrack(() => (running ? Math.min(running.target_percent, max) : Math.min(95, handover, reserveMax))));

  const issue = $derived(!Number.isInteger(target) || target < MIN || target > max ? `A whole number from ${MIN} to ${max}.` : "");
  const inReserve = $derived(overdrive && target > reserveMax);
  // A drain started under another policy may have a target above what the engine allows now.
  const aboveMax = $derived(running && running.target_percent > max ? running.target_percent : null);
  const replaces = $derived(runningDrainElsewhere(account, accounts));
  // A refusal of the 5-hour window (or of an unknown one) does not block a start: the drain waits for it.
  const refused = $derived(quotaExhausted(account));
  // Grok's weekly window is its billing period.
  const resetsAt = $derived(account.usage.weekly_resets_at ?? account.usage.current_window?.resets_at ?? null);

  const liveSwitch = createQuery(() => ({
    queryKey: accountsKeys.liveSwitch(account.engine), queryFn: () => accountsApi.liveSwitch(account.engine), enabled: account.engine !== "claude",
  }));
  const live = $derived(drainMovesRunning(account.engine, liveSwitch.data?.live_switch));

  const usage = $derived.by(() => {
    const percent = (value: number | null | undefined) => (typeof value === "number" ? `${Math.round(value)}%` : "no reading");
    const weekly = percent(usedNow(account, "long", account.pool?.weekly ?? account.usage.weekly_used_percent ?? account.usage.current_window?.used_percent));
    if (account.engine === "grok") return `Now ${weekly} weekly`;
    // An old reading says its age: nobody takes a two-day-old figure for the present one.
    const age = account.usage.stale && account.usage.fetched_at ? `, read ${readingAge(account.usage.fetched_at)}` : "";
    return `Now ${weekly} weekly, ${percent(usedNow(account, "short", account.pool?.short ?? account.usage.short_used_percent))} in the 5-hour window${age}`;
  });
</script>

<form class="space-y-5" novalidate onsubmit={(event) => { event.preventDefault(); if (!issue && !busy) onDrain({ target_percent: target, overdrive: overdrive && overdriveMax !== null }); }}>
  <Dialog.Header>
    <Dialog.Title>{running ? "Change the drain of" : "Drain"} {displayName(account)}</Dialog.Title>
    <Dialog.Description>{usage}{#if resetsAt}; the week resets <Timestamp value={resetsAt} />{/if}.</Dialog.Description>
  </Dialog.Header>

  <div class="space-y-1.5">
    <div class="flex items-center gap-1">
      <Label for="drain-target">Stop at weekly usage (%)</Label>
      <InfoTip label="About draining" class="min-h-7 min-w-7 justify-center text-muted-foreground hover:text-foreground"><Info class="h-3.5 w-3.5" aria-hidden="true" />{#snippet content()}
        <div class="space-y-1.5 text-body-sm">
          <p>New sessions prefer this account until its weekly usage reaches this mark. Then, or when you stop the drain, or at the weekly reset, its sessions go back to the pool.</p>
          <p>Readings lag, so a few more points can be used. Every move rebuilds a session's prompt cache; a session moved by hand since the drain began stays where it is.</p>
        </div>
      {/snippet}</InfoTip>
    </div>
    <Input id="drain-target" class="w-24" type="number" min={MIN} {max} step={1} required value={target} oninput={(event) => (target = event.currentTarget.valueAsNumber)} aria-invalid={issue ? true : undefined} aria-describedby="drain-target-note" />
    <p id="drain-target-note" class={issue ? "text-body-sm text-destructive" : "text-body-sm text-muted-foreground"}>{issue || `From ${MIN} to ${max}.`}</p>
  </div>

  <div class="space-y-2 text-body-sm text-muted-foreground">
    {#if live}
      <p data-testid="drain-moves-running">Running sessions move here too while it has room, and back when the drain ends.{#if account.engine !== "claude"}{" "}Where a session can only restart (Codex, or Kimi between devices), it does so at an idle point.{/if}</p>
    {:else}
      <p>Only new sessions come here: running {engine} sessions keep their account while live switching is off.</p>
    {/if}
    {#if replaces}<p class="text-foreground" data-testid="drain-replaces">One drain per engine: this one ends the drain of {displayName(replaces)}.</p>{/if}
    {#if refused && refused.window !== "long"}<p data-testid="drain-waits">The provider refused a turn at its {refused.window === "short" ? "5-hour" : "usage"} limit: the drain takes work once the account is back at {backTime(refused.until)}.</p>{/if}
    {#if aboveMax !== null}<p>Its present mark, {aboveMax}%, is above the {max}% allowed now. The drain ends at {max}%.</p>{/if}
    {#if target > handover && target <= max}<p aria-live="polite" data-testid="drain-past-handover">Above {handover}%, the pool's hand-over limit, it can run into the provider's limit. A managed session refused there continues on another account by itself, once; others stop with the provider's message.</p>{/if}
  </div>

  {#if overdriveMax !== null}
    <MoreOptions open={overdrive} summary={overdrive ? "Overdrive on" : undefined}>
      <div class="flex items-start gap-2">
        <Checkbox id="drain-overdrive" checked={overdrive} onCheckedChange={(value) => (overdrive = value === true)} aria-describedby="drain-overdrive-note" />
        <div>
          <Label for="drain-overdrive">Overdrive: drain into the reserve</Label>
          <p id="drain-overdrive-note" class="text-body-sm text-muted-foreground">You keep {account.reserve_percent ?? 0}% for yourself, so a drain stops at {reserveMax}%. This one may go up to {overdriveMax}%.</p>
        </div>
      </div>
    </MoreOptions>
    {#if inReserve}<p class="rounded-lg bg-destructive-muted px-4 py-3 text-body-sm text-destructive-muted-foreground" role="status" data-testid="drain-overdrive-zone">From {reserveMax + 1}% to {target}% sessions use the reserve you keep for yourself. It counts again when the drain ends.</p>{/if}
  {/if}

  {#if error}<p class="text-body-sm text-destructive" role="alert">{error}</p>{/if}
  <Dialog.Footer>
    <Button type="button" variant="outline" disabled={busy} onclick={onCancel}>Cancel</Button>
    <Button type="submit" variant={inReserve ? "destructive" : "default"} disabled={busy || !!issue}>{running ? "Save" : "Start"} {inReserve ? "overdrive drain" : "drain"}</Button>
  </Dialog.Footer>
</form>
