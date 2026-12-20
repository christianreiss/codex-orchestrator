<script lang="ts" module>
  import type { ProviderAccount } from "#lib/api/accounts.ts";
  import type { Engine } from "#lib/constants/engines.ts";
  export type AccountDialog =
    | { kind: "add"; signIn?: boolean; engine?: Engine }
    | { kind: "replace" | "renew" | "rename" | "remove" | "pause" | "quota" | "drain" | "stopDrain" | "cvp"; account: ProviderAccount };
</script>

<script lang="ts">
  /** Every account dialog in one place: rename, add / replace credentials and renew a login (SeedAuthPanel), remove. */
  import QuotaPolicyEditor from "#lib/components/settings/QuotaPolicyEditor.svelte";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import SeedAuthPanel from "#lib/components/setup/SeedAuthPanel.svelte";
  import { ENGINE_META } from "#lib/constants/engines.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { untrack } from "svelte";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { accountsApi, accountsKeys } from "#lib/api/accounts.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { backTime, configuredReserve, displayName, drainMovesRunning, isDraining, quotaExhausted, readingAge, runningDrainElsewhere, signInName, usedNow } from "./account-state";

  type Props = {
    dialog: AccountDialog | null;
    /** Engine the list is scoped to, or "all". Narrows what an added account may be. */
    scope: Engine | "all";
    busy: boolean;
    onClose: () => void;
    onRename: (account: ProviderAccount, label: string) => void;
    onRemove: (account: ProviderAccount) => void;
    /** Pause the account (after this dialog's confirmation). */
    onPause?: (account: ProviderAccount) => void;
    onStored: () => void;
    onDrain?: (account: ProviderAccount, input: { target_percent: number; overdrive: boolean }) => void;
    onStopDrain?: (account: ProviderAccount) => void;
    /** The last drain request's failure, shown beside the form. */
    drainError?: string | null;
    /** Every listed account: one drain per engine runs, so a new drain names the one it ends. */
    accounts?: readonly ProviderAccount[];
  };
  let { dialog, scope, busy, onClose, onRename, onRemove, onPause, onStored, onDrain, onStopDrain, drainError = null, accounts = [] }: Props = $props();

  // Every drain moves running sessions onto its account where the engine switches live:
  // Claude always, another engine once its live switching is on.
  const DRAIN_MIN = 50;
  let drainTarget = $state(95);
  let drainOverdrive = $state(false);
  const drainAccount = $derived(dialog?.kind === "drain" ? dialog.account : null);
  // Without the reserve: the maximum an overdrive drain may have (null: no reserve to run into).
  const drainOverdriveMax = $derived(drainAccount?.drain_overdrive_max_percent ?? null);
  // The maximum within the reserve, the limit without overdrive.
  const drainReserveMax = $derived(drainAccount?.drain_max_percent ?? 100);
  const drainMax = $derived(drainOverdrive && drainOverdriveMax !== null ? drainOverdriveMax : drainReserveMax);
  const drainInReserve = $derived(drainOverdrive && drainTarget > drainReserveMax);
  const drainHandover = $derived(drainAccount?.drain_ceiling_percent ?? drainMax);
  const drainEngine = $derived(drainAccount?.engine ?? null);
  // Grok's weekly window is its billing period.
  const drainResetsAt = $derived(drainAccount?.usage.weekly_resets_at ?? drainAccount?.usage.current_window?.resets_at ?? null);
  // Starting a drain ends the running drain of another account of the engine.
  const drainReplaces = $derived(drainAccount ? runningDrainElsewhere(drainAccount, accounts) : null);
  // A drain started under another policy may have a target above what the engine allows now.
  const drainAboveMax = $derived(!!drainAccount?.drain && isDraining(drainAccount) && drainAccount.drain.target_percent > drainMax ? drainAccount.drain.target_percent : null);
  const drainLiveQuery = createQuery(() => {
    const engine = drainEngine;
    return {
      queryKey: accountsKeys.liveSwitch(engine ?? "claude"),
      queryFn: () => accountsApi.liveSwitch(engine ?? "claude"),
      enabled: !!engine && engine !== "claude",
    };
  });
  const drainLive = $derived(!!drainAccount && drainMovesRunning(drainAccount.engine, drainLiveQuery.data?.live_switch));
  const drainIssue = $derived(
    !Number.isInteger(drainTarget) || drainTarget < DRAIN_MIN || drainTarget > drainMax ? `A whole number from ${DRAIN_MIN} to ${drainMax}.` : "",
  );
  $effect(() => {
    if (dialog?.kind !== "drain") return;
    const current = dialog.account.drain;
    const handover = dialog.account.drain_ceiling_percent ?? dialog.account.drain_max_percent ?? 100;
    const max = dialog.account.drain_max_percent ?? 100;
    // The maximum carries the account's quota reserve, which can put it below the hand-over ceiling.
    const running = !!current && isDraining(dialog.account);
    drainOverdrive = running && current!.overdrive === true;
    const reach = drainOverdrive ? (dialog.account.drain_overdrive_max_percent ?? max) : max;
    drainTarget = running ? Math.min(current!.target_percent, reach) : Math.min(95, handover, max);
  });

  // Quota reserve: points of the subscription the fleet leaves for the operator's own use (web chat).
  // Saved on its own through PATCH /admin/accounts/:id, with the capability that guards it.
  const RESERVE_MAX = 50;
  const qc = useQueryClient();
  const canManage = $derived($authStore.can("auth.manage"));
  const quotaAccount = $derived(dialog?.kind === "quota" ? dialog.account : null);
  let reserveDraft = $state(0);
  let reserveSaved = $state<number | null>(null);
  $effect(() => {
    if (!quotaAccount) return;
    reserveDraft = configuredReserve(quotaAccount);
    reserveSaved = null;
  });
  const reserveCurrent = $derived(reserveSaved ?? (quotaAccount ? configuredReserve(quotaAccount) : 0));
  const reserveIssue = $derived(!Number.isInteger(reserveDraft) || reserveDraft < 0 || reserveDraft > RESERVE_MAX ? `A whole number from 0 to ${RESERVE_MAX}.` : "");
  const reserveSave = createMutation(() => ({
    mutationFn: (input: { id: number; reserve_percent: number }) => accountsApi.update(input.id, { reserve_percent: input.reserve_percent }),
    onSuccess: async (_result: unknown, input: { id: number; reserve_percent: number }) => {
      reserveSaved = input.reserve_percent;
      await qc.invalidateQueries({ queryKey: accountsKeys.all() });
    },
  }));
  // CVP verification (Claude): marks the account as able to serve Mythos. Saved on its own, with its own button.
  const cvpAccount = $derived(dialog?.kind === "cvp" ? dialog.account : null);
  let cvpDraft = $state(false);
  let cvpSaved = $state<boolean | null>(null);
  // Reset when a dialog opens for an account, not when its row refetches after a save.
  const cvpAccountId = $derived(cvpAccount?.id ?? null);
  $effect(() => {
    if (cvpAccountId === null) return;
    untrack(() => {
      cvpDraft = cvpAccount?.cvp_verified === true;
      cvpSaved = null;
      // Another account's failed save is not this dialog's error.
      cvpSave.reset();
    });
  });
  const cvpCurrent = $derived(cvpSaved ?? cvpAccount?.cvp_verified === true);
  // Anthropic's model list decided for the current login: the flag follows it and the switch is read-only.
  // A reading the flag does not follow yet (its write failed) leaves the switch to the operator.
  const cvpDetected = $derived(cvpAccount?.cvp_detection && cvpAccount.cvp_detection.served === (cvpAccount.cvp_verified === true) ? cvpAccount.cvp_detection : null);
  const mythosLabel = (id: string) => id.replace(/^claude-mythos-/, "Mythos ").replace(/-/g, ".");
  const cvpSave = createMutation(() => ({
    mutationFn: (input: { id: number; cvp_verified: boolean }) => accountsApi.update(input.id, { cvp_verified: input.cvp_verified }),
    onSuccess: async (_result: unknown, input: { id: number; cvp_verified: boolean }) => {
      cvpSaved = input.cvp_verified;
      await qc.invalidateQueries({ queryKey: accountsKeys.all() });
      // Opening or closing the Mythos gate changes what the model pickers offer.
      await qc.invalidateQueries({ queryKey: ["settings"] });
    },
  }));
  const usageLine = (account: ProviderAccount) => {
    const pct = (value: number | null | undefined) => (typeof value === "number" ? `${Math.round(value)}%` : "no reading");
    if (account.engine === "grok") return `Now ${pct(usedNow(account, "long", account.pool?.weekly ?? account.usage.current_window?.used_percent))} weekly`;
    const weekly = usedNow(account, "long", account.pool?.weekly ?? account.usage.weekly_used_percent);
    const short = usedNow(account, "short", account.pool?.short ?? account.usage.short_used_percent);
    // An old reading says its age (C1): the operator read a two-day-old 95 % as current on 2026-12-15.
    const age = account.usage.stale && account.usage.fetched_at ? readingAge(account.usage.fetched_at) : "";
    return `Now ${pct(weekly)} weekly, ${pct(short)} in the 5-hour window${age ? `, read ${age}` : ""}`;
  };
  // A refusal of the 5-hour window (or of an unknown one) does not block a start: the drain waits until it is back.
  const drainRefused = $derived(drainAccount ? quotaExhausted(drainAccount) : null);

  let label = $state("");
  let renameValue = $state("");
  // Reset the draft whenever a different dialog opens.
  $effect(() => {
    if (dialog?.kind === "rename") renameValue = dialog.account.label;
    if (dialog?.kind === "add") label = "";
  });

  const credentials = $derived(dialog && (dialog.kind === "add" || dialog.kind === "replace" || dialog.kind === "renew") ? dialog : null);
  const target = $derived(dialog && dialog.kind !== "add" ? dialog.account : null);
  // An add continued from a running sign-in is for that sign-in's engine.
  const addEngine = $derived<Engine | null>(dialog?.kind === "add" && dialog.engine ? dialog.engine : scope !== "all" ? scope : null);
  const title = $derived(
    target && dialog?.kind === "replace" ? `Replace ${target.label} credentials`
      : target && dialog?.kind === "renew" ? `Sign in as ${signInName(target)}`
      : addEngine ? `Add ${ENGINE_META[addEngine].label} account` : "Add account",
  );
  const removeOpen = $derived(dialog?.kind === "remove");
</script>

<Dialog.Root open={credentials !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
  <Dialog.Content size="xl" class="max-h-[90vh] overflow-y-auto">
    <Dialog.Header>
      <Dialog.Title>{title}</Dialog.Title>
      <Dialog.Description>
        {#if dialog?.kind === "renew" && target}Use the provider sign-in of {signInName(target)}{target.provider_email && displayName(target) !== target.provider_email ? ` (account “${displayName(target)}”)` : ""}. Sign in here, or upload new credentials.{" "}{/if}Credentials are verified before they can be assigned to clients.
      </Dialog.Description>
    </Dialog.Header>
    {#if credentials && credentials.kind === "add"}
      <div class="space-y-2"><Label for="account-label">Account name</Label><Input id="account-label" bind:value={label} maxlength={191} placeholder="Account name (optional)" /></div>
    {/if}
    {#key credentials}
      {#if credentials}
        <SeedAuthPanel
          allowedEngines={target ? [target.engine] : addEngine ? [addEngine] : undefined}
          defaultEngine={target?.engine ?? addEngine ?? "codex"}
          accountId={target?.id}
          accountLabel={target ? undefined : label.trim() || undefined}
          accountManagement
          preferSignIn={credentials.kind === "renew" || (credentials.kind === "add" && credentials.signIn === true)}
          accountName={target ? displayName(target) : undefined}
          accountEmail={target?.provider_email ?? target?.email ?? null}
          {onStored}
        />
      {/if}
    {/key}
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root open={dialog?.kind === "rename"} onOpenChange={(open) => { if (!open) onClose(); }}>
  <Dialog.Content size="sm">
    <form onsubmit={(event) => { event.preventDefault(); if (dialog?.kind === "rename" && renameValue.trim()) onRename(dialog.account, renameValue.trim()); }}>
      <Dialog.Header><Dialog.Title>Rename account</Dialog.Title><Dialog.Description>Only the display name changes; credentials and sessions are untouched.</Dialog.Description></Dialog.Header>
      <div class="my-4"><Input aria-label="Account name" bind:value={renameValue} maxlength={191} required /></div>
      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={onClose}>Cancel</Button>
        <Button type="submit" disabled={busy || !renameValue.trim()}>Save name</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>

<ConfirmDialog
  open={removeOpen}
  title={target ? `Remove “${target.label}”?` : "Remove account?"}
  description="New assignments stop immediately. Stored credentials are retired after active sessions finish."
  confirmLabel="Remove account"
  destructive
  {busy}
  onConfirm={() => { if (dialog?.kind === "remove") onRemove(dialog.account); }}
  onClose={onClose}
/>

<ConfirmDialog
  open={dialog?.kind === "pause"}
  title={target ? `Pause ${displayName(target)}?` : "Pause account?"}
  description={target
    ? `New sessions stop using this account. ${target.sessions.length ? `Its ${target.sessions.length === 1 ? "running session moves" : `${target.sessions.length} running sessions move`} to another account whose sign-in is proven as soon as their wrapper can switch (Claude: with the next model request); with no proven account they stay and the scope is flagged.` : "No session is using it right now."} Resume it at any time.`
    : "New sessions stop using this account."}
  confirmLabel="Pause account"
  {busy}
  onConfirm={() => { if (dialog?.kind === "pause") onPause?.(dialog.account); }}
  onClose={onClose}
/>

<Dialog.Root open={dialog?.kind === "quota"} onOpenChange={(open) => { if (!open) onClose(); }}>
  <Dialog.Content size="lg" class="max-h-[90vh] overflow-y-auto">
    <Dialog.Header><Dialog.Title>{target?.label} quota policy</Dialog.Title><Dialog.Description>Account overrides for warnings, reset recovery and PayG, and the share of its quota kept for your own use.</Dialog.Description></Dialog.Header>
    {#if dialog?.kind === "quota"}
      {#key dialog.account.id}<QuotaPolicyEditor engine={dialog.account.engine} accountId={dialog.account.id} />{/key}
      <form
        class="grid gap-3 border-t pt-4"
        data-testid="account-reserve-form"
        onsubmit={(event) => { event.preventDefault(); if (quotaAccount && !reserveIssue && canManage) reserveSave.mutate({ id: quotaAccount.id, reserve_percent: reserveDraft }); }}
      >
        <FormField
          id="account-reserve"
          label="Reserve (% of quota)"
          hint={`From 0 to ${RESERVE_MAX}. Kept for your own use, such as the provider's web chat, which shares this quota: sessions hand over to other accounts and new ones start elsewhere that many points earlier. 0 keeps no reserve.`}
          error={reserveIssue || undefined}
        >
          {#snippet children(f)}
            <Input id="account-reserve" class="sm:max-w-32" type="number" min={0} max={RESERVE_MAX} step={1} required disabled={!canManage || reserveSave.isPending} value={reserveDraft} oninput={(e) => (reserveDraft = e.currentTarget.valueAsNumber)} aria-describedby={f.describedBy} aria-invalid={f.invalid} />
          {/snippet}
        </FormField>
        <div class="flex flex-wrap items-center gap-3">
          <Button type="submit" size="sm" disabled={!canManage || !!reserveIssue || reserveSave.isPending || reserveDraft === reserveCurrent}>Save reserve</Button>
          {#if !canManage}<p class="text-body-sm text-muted-foreground">Changing the reserve needs the auth.manage permission.</p>{/if}
          {#if reserveSave.isPending}<p role="status" class="text-body-sm">Saving…</p>{:else if reserveSaved !== null && reserveDraft === reserveSaved}<p role="status" class="text-body-sm">Reserve saved: {reserveSaved}%.</p>{/if}
          {#if reserveSave.isError}<p role="alert" class="text-body-sm text-destructive">{reserveSave.error.message}</p>{/if}
        </div>
      </form>
    {/if}
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root open={dialog?.kind === "cvp"} onOpenChange={(open) => { if (!open) onClose(); }}>
  <Dialog.Content size="md">
    {#if cvpAccount}
      <form
        data-testid="account-cvp-form"
        onsubmit={(event) => { event.preventDefault(); if (canManage && !cvpDetected && cvpDraft !== cvpCurrent) cvpSave.mutate({ id: cvpAccount.id, cvp_verified: cvpDraft }); }}
      >
        <Dialog.Header>
          <Dialog.Title>{displayName(cvpAccount)} Mythos access</Dialog.Title>
          <Dialog.Description>
            Anthropic verifies organizations in its Cyber Verification Program (CVP) and grants Mythos access per organization; on a Team plan it covers every member. The server reads the account's model list from Anthropic once per sign-in or new token and sets this flag itself; the switch is for an account it could not check. A verified account makes the fleet offer the Mythos models and route Mythos sessions to verified accounts.
          </Dialog.Description>
        </Dialog.Header>
        <div class="my-4 grid gap-3">
          <div class="flex items-center justify-between gap-3">
            <Label for="account-cvp">CVP-verified (Mythos access)</Label>
            <Switch id="account-cvp" bind:checked={cvpDraft} disabled={!canManage || cvpSave.isPending || !!cvpDetected} aria-describedby="account-cvp-hint" />
          </div>
          {#if cvpDetected}
            <p id="account-cvp-hint" class="text-body-sm text-muted-foreground" data-testid="account-cvp-detected">
              Detected from Anthropic's model list <Timestamp value={cvpDetected.checked_at} />: {cvpDetected.served ? `it serves ${cvpDetected.mythos_models.map(mythosLabel).join(" and ")}.` : "it serves no Mythos model."} The flag follows that reading until the account signs in again or gets a new token; Verify reads it again.
            </p>
          {:else}
            <p id="account-cvp-hint" class="text-body-sm text-muted-foreground">
              No reading of Anthropic's model list for the current sign-in yet, so the switch decides. Needs Save. A running Mythos session stays on a verified account: it cannot move to one that is not. Turning this off while the account is the only verified one hides Mythos from the model pickers, and a stored Mythos default is rendered as Fable 5.2 until another account is marked.
            </p>
          {/if}
          {#if !canManage && !cvpDetected}<p class="text-body-sm text-muted-foreground">Changing it needs the auth.manage permission.</p>{/if}
          {#if cvpSave.isPending}<p role="status" class="text-body-sm">Saving…</p>{:else if cvpSaved !== null && cvpDraft === cvpSaved}<p role="status" class="text-body-sm">{cvpSaved ? "Marked CVP-verified." : "No longer marked CVP-verified."}</p>{/if}
          {#if cvpSave.isError}<p role="alert" class="text-body-sm text-destructive">{cvpSave.error.message}</p>{/if}
        </div>
        <Dialog.Footer>
          <Button type="button" variant="outline" onclick={onClose}>Close</Button>
          {#if !cvpDetected}<Button type="submit" disabled={!canManage || cvpSave.isPending || cvpDraft === cvpCurrent}>Save</Button>{/if}
        </Dialog.Footer>
      </form>
    {/if}
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root open={dialog?.kind === "drain"} onOpenChange={(open) => { if (!open) onClose(); }}>
  <Dialog.Content size="md">
    {#if drainAccount}
      <form onsubmit={(event) => { event.preventDefault(); if (!drainIssue) onDrain?.(drainAccount, { target_percent: drainTarget, overdrive: drainOverdrive && drainOverdriveMax !== null }); }}>
        <Dialog.Header>
          <Dialog.Title>{isDraining(drainAccount) ? "Change drain of" : "Drain"} {displayName(drainAccount)}</Dialog.Title>
          <Dialog.Description>New sessions prefer this account until its weekly usage reaches the target, and running sessions move here while it has room. When the target is reached or you stop the drain, its sessions go back to the pool. The drain ends at the weekly reset at the latest.</Dialog.Description>
        </Dialog.Header>
        <div class="my-4 grid gap-4">
          <p class="text-body-sm text-muted-foreground">
            {usageLine(drainAccount)}{#if drainResetsAt}; the weekly window resets <Timestamp value={drainResetsAt} />{/if}.
          </p>
          {#if drainRefused && drainRefused.window !== "long"}
            <p class="text-body-sm text-muted-foreground" data-testid="drain-waits">The provider refused a turn at its {drainRefused.window === "short" ? "5-hour" : "usage"} limit; the drain starts now and takes work once the account is back at {backTime(drainRefused.until)}.</p>
          {/if}
          {#if drainReplaces}
            <p class="text-body-sm text-foreground" data-testid="drain-replaces">Only one drain per engine runs at a time. Starting this one ends the running drain of {displayName(drainReplaces)}; its running sessions move here like all others while this account has room.</p>
          {/if}
          {#if drainAboveMax !== null}
            <p class="text-body-sm text-muted-foreground">The running target of {drainAboveMax}% is above what the current policy allows ({drainMax}%). Saving sets it to {drainMax}% or less; until then the drain ends at {drainMax}%.</p>
          {/if}
          <FormField id="drain-target" label="Stop at (weekly usage, %)" hint={`From ${DRAIN_MIN} to ${drainMax}. The account stops being preferred there; readings lag, so a few more points can be used.`} error={drainIssue || undefined}>
            {#snippet children(f)}
              <Input id="drain-target" class="sm:max-w-32" type="number" min={DRAIN_MIN} max={drainMax} step={1} required value={drainTarget} oninput={(e) => (drainTarget = e.currentTarget.valueAsNumber)} aria-describedby={f.describedBy} aria-invalid={f.invalid} />
            {/snippet}
          </FormField>
          {#if drainOverdriveMax !== null}
            <div class="flex items-start gap-2">
              <Checkbox id="drain-overdrive" checked={drainOverdrive} onCheckedChange={(value) => (drainOverdrive = value === true)} aria-describedby="drain-overdrive-hint" />
              <div class="grid gap-0.5">
                <Label for="drain-overdrive">Overdrive: drain into the reserve</Label>
                <p id="drain-overdrive-hint" class="text-body-sm text-muted-foreground">This account keeps {drainAccount.reserve_percent ?? 0}% for your own use, so a drain normally stops at {drainReserveMax}%. Overdrive lets it go up to {drainOverdriveMax}% for an emergency. The reserve applies again as soon as the drain ends.</p>
              </div>
            </div>
            {#if drainInReserve}
              <p class="rounded-md border border-destructive/40 bg-destructive-muted p-3 text-body-sm text-destructive" role="status" data-testid="drain-overdrive-zone">Overdrive zone: {drainReserveMax + 1}–{drainTarget}% is the reserve you keep for yourself. Fleet sessions will use it until the drain reaches {drainTarget}% or you stop it.</p>
            {/if}
          {/if}
          {#if drainTarget > drainHandover && drainTarget <= drainMax}
            <p class="text-body-sm text-muted-foreground" aria-live="polite">Above {drainHandover}%, the pool's hand-over ceiling, this account keeps taking work up to the target and can reach the provider's limit. A managed session whose turn is refused switches to another account and continues by itself, once. Peer deliveries and sessions outside the agent bus stop with the provider's limit message and use another account at their next launch.</p>
          {/if}
          {#if drainLive}
            <p class="text-body-sm text-muted-foreground" data-testid="drain-moves-running">Running sessions of other accounts switch here while it has room (Claude at once, with the next model request), and back to the other accounts at the target or when you stop the drain. Each switch rebuilds the prompt cache. Scopes an operator, host or agent moved since the drain began stay where they are.{#if drainAccount.engine !== "claude"} A scope whose sessions can only restart (Codex, or Kimi between devices) restarts at an idle point for each move.{/if}</p>
          {:else}
            <p class="text-body-sm text-muted-foreground">Running {ENGINE_META[drainAccount.engine].label} sessions keep their account while live switching is off; only new sessions come here.</p>
          {/if}
          {#if drainError}<p class="text-body-sm text-destructive" role="alert">{drainError}</p>{/if}
        </div>
        <Dialog.Footer>
          <Button type="button" variant="outline" onclick={onClose}>Cancel</Button>
          <Button type="submit" variant={drainInReserve ? "destructive" : "default"} disabled={busy || !!drainIssue}>{isDraining(drainAccount) ? (drainInReserve ? "Save overdrive drain" : "Save drain") : drainInReserve ? "Start overdrive drain" : "Start drain"}</Button>
        </Dialog.Footer>
      </form>
    {/if}
  </Dialog.Content>
</Dialog.Root>

<ConfirmDialog
  open={dialog?.kind === "stopDrain"}
  title={target ? `Stop the drain of ${displayName(target)}?` : "Stop drain?"}
  description="New sessions stop preferring this account. Its running sessions go back to the other accounts as soon as they can switch, without waiting for the minimum dwell, and none are moved here again for at least 15 minutes."
  confirmLabel="Stop drain"
  {busy}
  error={drainError}
  onConfirm={() => { if (dialog?.kind === "stopDrain") onStopDrain?.(dialog.account); }}
  onClose={onClose}
/>
