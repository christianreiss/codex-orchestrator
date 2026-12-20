<script lang="ts">
  /**
   * One glanceable account row: Account | Login | Now | 5-hour | Weekly | (Banked, Claude) | Actions,
   * plus an optional detail row (`AccountDetail`: login, now, exceptions, banked resets, plan, tokens). At most one
   * status badge per row (the neutral "Mythos" attribute badge under a CVP-verified account's name is not a status): Login is plain "OK" text when the login is proven and a badge only for a problem;
   * Now is plain words ("In use · 3 sessions", "At limit · back 21:00", "Cooldown", "Draining"; empty when idle),
   * muted unless no other account of the engine has room; Banked is plain text with
   * the server's "Use now"/"Use …" verdict in warning tone only when it advises spending one (D-11), the
   * expiry a muted caption. Each value's explanation sits in its tooltip; the
   * detail row gives the facts behind it, and the sentence too when the state is not the normal one.
   * Below 640 px the row is a block: name and actions on one line, login and now, then the two
   * windows side by side.
   */
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import ShieldCheck from "@lucide/svelte/icons/shield-check";
  import * as Table from "#lib/components/ui/table/index.ts";
  import RowActions, { type RowAction } from "#lib/components/data-table/RowActions.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { ENGINE_META } from "#lib/constants/engines.ts";
  import { fleetDisabledTitle } from "#lib/engines/fleet-engines.ts";
  import type { ProviderAccount } from "#lib/api/accounts.ts";
  import { paceQuery } from "#lib/api/accounts.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { cn } from "#lib/utils/cn.ts";
  import { formatDateTime, formatRange, formatTime } from "#lib/utils/format.ts";
  import UsageCell from "./UsageCell.svelte";
  import AccountDetail from "./AccountDetail.svelte";
  import {
    displayName, drainUnavailable, isDraining, isStranded, rowStatus, serverReadNote, sessionsText, usageCells, type StatusTime,
    bankedCell, earlyResetBadge, earlyResetWindows,
    isNearQuota, atLimitWarns, quotaExhausted, usageSilenceText, usageSilenceWarns,
  } from "./account-state";
  import { accountMark } from "./pace";
  import type { LoginAttemptSummary } from "#lib/api/logins.ts";

  type Props = {
    account: ProviderAccount;
    engineOn: boolean;
    canManage: boolean;
    /** Host id to FQDN, so a session links to the host by name. */
    hostNames: ReadonlyMap<number, string>;
    /** A change of this account is in flight; its other actions wait for it. */
    busy: boolean;
    /** Which change is in flight, for the disabled actions' reason. */
    busyAction?: "pause" | "resume" | "rename" | "remove" | "verify" | null;
    /** High, but another usable account of the same engine has headroom. */
    poolCovered?: boolean;
    /** Listed on its engine's tab: the engine is not repeated under the name. */
    nested?: boolean;
    /** Another account of the engine has room: high readings are not coloured as a warning. */
    calm?: boolean;
    /** The accounts of the same engine: whether a refusal or a reporting gap leaves the pool without room (C1). */
    peers?: readonly ProviderAccount[];
    /** The table has the Banked column (Claude). */
    bankedColumn?: boolean;
    onQuota: () => void;
    onRename: () => void;
    onReplace: () => void;
    onVerify: () => void;
    onToggle: () => void;
    onRemove: () => void;
    /** Start or change a drain; absent on a server without drains. */
    onDrain?: () => void;
    onStopDrain?: () => void;
    /** Opens the CVP / Mythos access dialog (Claude only). */
    onCvp?: () => void;
    /** Opens the sign-in dialog, which resumes this operator's running sign-in. */
    onRenew?: () => void;
    /** A running console sign-in for this account. */
    login?: LoginAttemptSummary | null;
    /** May sign in from the console (`auth.login`): cancel another admin's sign-in. */
    canLogin?: boolean;
    onCancelLogin?: (attemptId: string) => void;
  };
  let {
    account, engineOn, canManage, hostNames, busy, busyAction = null, poolCovered = false, nested = false, calm = false, peers = [], bankedColumn = false, onQuota, onRename, onReplace, onVerify, onToggle, onRemove,
    onDrain, onStopDrain, onCvp, onRenew, login = null, canLogin = false, onCancelLogin,
  }: Props = $props();

  const pace = paceQuery();
  let expanded = $state(false);

  const meta = $derived(ENGINE_META[account.engine]);
  const name = $derived(displayName(account));
  const email = $derived(account.provider_email ?? account.email ?? null);
  const stranded = $derived(engineOn && peers.length > 0 && account.state === "enabled" && isStranded(account, peers));
  const row = $derived(rowStatus(account, engineOn, hostNames, poolCovered, Date.now(), stranded));
  const status = $derived(row.login);
  const usageNow = $derived(row.usage);
  const cells = $derived(usageCells(account));
  const where = $derived(sessionsText(account, hostNames));
  const mark = $derived(accountMark(pace.data, account.engine, account.id));
  const stale = $derived(account.usage.stale && account.engine !== "grok");
  // The provider's refusal heads the window it names, also over a stale reading (2026-12-15).
  const refused = $derived(quotaExhausted(account));
  // At limit heals by itself: muted, a warning only when no other account of the engine has room (C1).
  const atLimitWarn = $derived(atLimitWarns(account, peers));
  // Sessions on a host that sends no usage: muted words, a warning when the pool leans on this reading.
  const silence = $derived(usageSilenceText(account, hostNames));
  const silenceWarn = $derived(usageSilenceWarns(account, peers));
  const emulatedNote = $derived(
    account.quota_snapshot?.emulation.enabled && !account.quota_policy?.unlimited && account.quota_snapshot.short?.source !== "emulated" && typeof account.usage.short_used_percent !== "number"
      ? "Emulated quota unavailable: waiting for reliable weekly observations."
      : account.quota_snapshot?.short?.source === "emulated" && account.quota_snapshot.short.status === "stale" ? "Emulated quota stale: work allowed." : null,
  );
  const readNote = $derived(serverReadNote(account));
  const bankedTag = $derived(bankedCell(account));
  const earlyTag = $derived(earlyResetBadge(account));
  const earlyWindows = $derived(earlyResetWindows(account));
  const nearQuotaNote = $derived(isNearQuota(account) ? (poolCovered ? "Near quota; other accounts of this engine have headroom." : "Near quota.") : "");
  const badgeVariant = { success: "success", warning: "warning", danger: "danger", neutral: "secondary" } as const;
  const offReason = $derived(engineOn ? undefined : fleetDisabledTitle(meta.label));
  const draining = $derived(isDraining(account));
  const drainBlocked = $derived(offReason ?? drainUnavailable(account) ?? undefined);
  const BUSY_WORDS = { pause: "Pausing", resume: "Resuming", rename: "Renaming", remove: "Removing", verify: "Checking the sign-in" } as const;
  const busyReason = $derived(busy ? `${busyAction ? BUSY_WORDS[busyAction] : "A change"} of this account is still running` : undefined);
  const showSignIn = $derived(status.signIn && canManage && engineOn && !!onRenew && !login && account.state !== "removing");
  const actions = $derived<RowAction[]>([
    { label: "Quota policy", onClick: onQuota },
    ...(onDrain && account.drain_max_percent !== undefined
      ? [{ label: draining ? "Change drain…" : "Drain…", onClick: onDrain, disabled: busy || !!drainBlocked, reason: drainBlocked ?? busyReason }]
      : []),
    // Only the one running drain of the engine can be stopped; a finished one ("Drain done") hands back by itself.
    ...(onStopDrain && draining ? [{ label: "Stop drain", onClick: onStopDrain, disabled: busy, reason: busyReason }] : []),
    ...(onCvp && account.engine === "claude" ? [{ label: "Mythos access…", onClick: onCvp }] : []),
    { label: "Rename", onClick: onRename },
    // The row's button carries it while the login needs one; one action, one name.
    ...(onRenew && !showSignIn ? [{ label: "Sign in…", onClick: onRenew, disabled: !engineOn, reason: offReason }] : []),
    { label: "Replace credentials", onClick: onReplace, disabled: !engineOn, reason: offReason },
    { label: busyAction === "verify" ? "Verifying…" : "Verify", onClick: onVerify, disabled: busy || !engineOn, reason: offReason ?? busyReason },
    { label: account.state === "enabled" ? "Pause…" : "Resume", onClick: onToggle, disabled: busy, reason: busyReason },
    { label: "Remove account", onClick: onRemove, destructive: true, disabled: busy, reason: busyReason },
  ]);
  const detailId = $derived(`account-detail-${account.id}`);
  // Live sessions (a runner task counts as one) hold this account right now.
  const inUse = $derived(row.sessions > 0);
  const columns = $derived(bankedColumn ? 7 : 6);
</script>

{#snippet times(list: StatusTime[])}
  {#each list as time (time.label)}<p class="text-muted-foreground">{time.label} <Timestamp value={time.at} /></p>{/each}
{/snippet}

<!-- In use: a faint primary tint plus the word "Active" in the status (VIS-4: never colour alone). -->
<Table.Row
  class={cn("max-sm:relative max-sm:!flex max-sm:flex-wrap max-sm:items-start max-sm:gap-x-3", inUse && "bg-primary/[0.05] hover:bg-primary/[0.09] dark:bg-primary/[0.09] dark:hover:bg-primary/[0.13]")}
  data-testid="account-row"
  data-in-use={inUse ? "true" : undefined}
>
  <Table.Cell class={cn("min-w-40 max-sm:order-1 max-sm:min-w-0 max-sm:basis-full", showSignIn ? "max-sm:pr-36" : "max-sm:pr-12")}>
    <!-- Below 640 px the truncated name must not set the table's width: zero intrinsic width, filled to the cell. -->
    <div class="flex items-start gap-1 max-sm:w-0 max-sm:min-w-full">
      <div class="min-w-0">
        <div class="truncate font-medium" title={name === account.label ? account.label : `Stored name: ${account.label}`}>{name}</div>
        {#if email && email !== name}<div class="truncate text-caption text-muted-foreground" title={email}>{email}</div>{/if}
        {#if account.cvp_verified}
          <!-- An attribute of the account (a neutral outline badge, VIS-4), not a status: it never replaces the login badge's place. -->
          <!-- The shield icon is the CVP mark (DESIGN.md: icons, never emoji glyphs); the word carries the meaning. -->
          <div class="mt-0.5"><InfoTip label={`Mythos access: ${name}`}><Badge variant="outline" class="gap-1" data-testid="account-mythos"><ShieldCheck class="size-3" aria-hidden="true" />Mythos</Badge>{#snippet content()}<p class="whitespace-normal">CVP-verified{account.cvp_detection?.served ? " (detected from Anthropic's model list)" : " (marked by an operator)"}: this account may serve the Mythos models, and Mythos sessions are routed to verified accounts.</p>{/snippet}</InfoTip></div>
        {/if}
        {#if !nested}
          <div class="text-caption text-muted-foreground">
            <span class="inline-flex items-center gap-1.5"><span class={cn("h-2 w-2 rounded-full", meta.color)} aria-hidden="true"></span>{meta.label}</span>
          </div>
        {/if}
        {#if login}
          <div class="text-caption text-muted-foreground" data-testid="account-login">
            {#if login.mine}
              Sign-in in progress{#if canManage && onRenew}{" · "}<Button variant="link" size="sm" class="h-auto min-h-6 p-0 text-caption" aria-label={`Continue sign-in for ${name}`} onclick={onRenew}>Continue</Button>{/if}{#if onCancelLogin}{" · "}<Button variant="link" size="sm" class="h-auto min-h-6 p-0 text-caption" disabled={busy} aria-label={`Cancel sign-in for ${name}`} onclick={() => onCancelLogin(login.attempt_id)}>Cancel</Button>{/if}
            {:else}
              Sign-in in progress by another admin{#if canLogin && onCancelLogin}{" · "}<Button variant="link" size="sm" class="h-auto min-h-6 p-0 text-caption" disabled={busy} aria-label={`Cancel sign-in for ${name}`} onclick={() => onCancelLogin(login.attempt_id)}>Cancel</Button>{/if}
            {/if}
          </div>
        {/if}
      </div>
      <!-- After the name in the DOM, so the row's accessible name starts with the account; shown first. -->
      <button
        type="button"
        class="order-first -ml-1 mt-px inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        aria-expanded={expanded}
        aria-controls={expanded ? detailId : undefined}
        aria-label={`Details for ${name}`}
        onclick={() => (expanded = !expanded)}
      >
        <ChevronRight class={cn("h-4 w-4 transition-transform", expanded && "rotate-90")} aria-hidden="true" />
      </button>
    </div>
  </Table.Cell>
  <Table.Cell class="whitespace-nowrap max-sm:order-2 max-sm:!pt-0 max-sm:pl-9" data-testid="account-status">
    <InfoTip label={`${status.label === "OK" ? "Sign-in OK" : status.label}: ${name}`}>
      {#if status.label === "OK"}
        <span class="text-body-sm" data-testid="account-login-ok"><span class="sm:hidden">Sign-in{" "}</span>OK</span>
      {:else}
        <Badge variant={badgeVariant[status.tone]}>{status.label}</Badge>
      {/if}
      {#snippet content()}
        <div class="grid gap-1 whitespace-normal"><p>{status.detail}</p>{@render times(status.times)}</div>
      {/snippet}
    </InfoTip>
  </Table.Cell>
  <!-- Below 640 px Now fills the rest of the login line, so both windows start the next one side by side. -->
  <Table.Cell class="whitespace-nowrap max-sm:order-3 max-sm:grow max-sm:basis-1/2 max-sm:!pt-0">
    {#if usageNow}
      <InfoTip label={`${usageNow.label}: ${name}`}>
        <span class={cn("text-body-sm", usageNow.kind === "active" ? "font-medium text-foreground" : usageNow.kind === "at_limit" && atLimitWarn ? "font-medium text-warning" : "text-muted-foreground")} data-testid="account-usage-state" data-tone={usageNow.kind === "at_limit" ? (atLimitWarn ? "warning" : "neutral") : undefined}>{usageNow.label}</span>
        {#snippet content()}
          <div class="grid gap-1 whitespace-normal"><p>{usageNow.detail}</p>{@render times(usageNow.times)}{#if usageNow.kind !== "active" && where}<p class="text-muted-foreground">In use: {where}.</p>{/if}</div>
        {/snippet}
      </InfoTip>
    {/if}
    {#if silence}
      <!-- A host that sends no usage reports: the readings lag behind what its sessions spend (2026-12-15). -->
      <p class={cn("max-w-56 whitespace-normal text-caption", silenceWarn ? "font-medium text-warning" : "text-muted-foreground")} data-testid="account-usage-silence" data-tone={silenceWarn ? "warning" : "neutral"}>{silence}</p>
    {/if}
  </Table.Cell>
  <!-- At least 9rem each: with large text (320 px at 200 %) the two windows stack instead of breaking "5-hour" (C-9). -->
  <Table.Cell class="max-sm:order-4 max-sm:min-w-[min(9rem,100%)] max-sm:basis-[calc(50%-0.375rem)]">
    {#if cells.short || !cells.note}
      <UsageCell cell={cells.short} column="5-hour" accountName={name} {stale} calm={calm && !atLimitWarn} refusedUntil={refused?.window === "short" ? refused.until : null} allowed={account.quota_snapshot?.short?.source === "emulated" && account.quota_snapshot.short.status === "stale"} early={earlyWindows.has("short")} staleSince={account.usage.fetched_at} notes={[emulatedNote, readNote, ...(earlyWindows.has("short") ? earlyTag?.lines ?? [] : [])].filter((note): note is string => !!note)} />
    {:else}
      <span class="text-caption text-muted-foreground">{cells.note}</span>
    {/if}
  </Table.Cell>
  <Table.Cell class="max-sm:order-5 max-sm:min-w-[min(9rem,100%)] max-sm:basis-[calc(50%-0.375rem)]">
    {#if cells.long || !cells.note}
      <UsageCell cell={cells.long} column="Weekly" accountName={name} {stale} calm={calm && !atLimitWarn} refusedUntil={refused?.window === "long" ? refused.until : null} early={earlyWindows.has("long")} staleSince={account.usage.fetched_at} notes={[mark, readNote, ...(earlyWindows.has("long") ? earlyTag?.lines ?? [] : [])].filter((note): note is string => !!note)} />
    {:else if cells.short}
      <span class="text-caption text-muted-foreground">{cells.note}</span>
    {/if}
  </Table.Cell>
  {#if bankedColumn}
    <Table.Cell class="whitespace-nowrap max-sm:order-6 max-sm:basis-full max-sm:pl-9">
      {#if bankedTag}
        <InfoTip label={`Banked resets: ${name}`}>
          <span class="grid text-left" data-testid="account-banked">
            <span class={cn("text-body-sm", bankedTag.tone === "muted" && "text-muted-foreground")}><span class="sm:hidden">Banked:</span> {bankedTag.text}</span>
            <!-- The one call to action (D-11): the server's verdict when it advises spending one. -->
            {#if bankedTag.action}
              {@const act = bankedTag.action}
              <span class="whitespace-normal text-caption font-medium text-warning" data-testid="account-banked-action">{act.word}{#if act.until}{" · until "}<time datetime={act.until} title={formatDateTime(act.until)}>{Date.parse(act.until) - Date.now() < 86_400_000 ? formatTime(act.until) : formatDateTime(act.until)}</time>{:else if act.corridor}{" "}<span title={`${formatDateTime(act.corridor.from)} to ${formatDateTime(act.corridor.until)}`}>{formatRange(act.corridor.from, act.corridor.until)}</span>{/if}</span>
            {/if}
            {#if bankedTag.caption}<span class="text-caption text-muted-foreground">{bankedTag.caption}</span>{/if}
          </span>
          {#snippet content()}
            <div class="grid gap-1 whitespace-normal"><p>{bankedTag.detail}</p>{#if bankedTag.expiresAt}<p class="text-muted-foreground">Expires <Timestamp value={bankedTag.expiresAt} absolute /></p>{/if}</div>
          {/snippet}
        </InfoTip>
      {/if}
    </Table.Cell>
  {/if}
  <Table.Cell class="w-px whitespace-nowrap text-right max-sm:absolute max-sm:right-1 max-sm:top-1 max-sm:w-auto">
    <div class="flex items-center justify-end gap-1">
      {#if showSignIn}
        <Button size="sm" variant="outline" class="h-8 whitespace-nowrap" aria-label={`Sign in for ${name}`} onclick={onRenew}>Sign in…</Button>
      {/if}
      {#if stranded && canManage && !showSignIn}
        <Button size="sm" variant="outline" class="h-8 whitespace-nowrap" aria-label={`Verify the sign-in of ${name}`} disabled={busy} onclick={onVerify}>{busyAction === "verify" ? "Verifying…" : "Verify"}</Button>
      {/if}
      {#if canManage && account.state !== "removing"}<RowActions {actions} label={`Actions for ${name}`} />{/if}
    </div>
  </Table.Cell>
</Table.Row>
{#if expanded}
  <Table.Row id={detailId} class="bg-muted/20 hover:bg-muted/20" data-testid="account-detail">
    <Table.Cell colspan={columns} class="py-3">
      <!-- As wide as the table's visible region (the page's size container), not as the table: when the
           columns need more room than the region has, the detail stays in view and wraps instead of
           running off to the right with them. Below 640 px the rows stack and the table fits anyway. -->
      <div class="sm:sticky sm:left-3 sm:w-[calc(100cqw-1.5rem-2px)] sm:max-w-full">
        <AccountDetail {account} {name} {email} {row} {hostNames} {mark} {stale} {nearQuotaNote} {readNote} {emulatedNote} />
      </div>
    </Table.Cell>
  </Table.Row>
{/if}
