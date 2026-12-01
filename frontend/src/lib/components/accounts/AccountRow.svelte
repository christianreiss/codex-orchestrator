<script lang="ts">
  /**
   * One glanceable account row: Account | Status | 5-hour | Weekly | Actions, plus an optional
   * detail row (plan, login times, hosts, drain, pace). The status has two parts: the login badge
   * ("OK", or the problem in words) and what the account is doing ("Active", "Cooldown",
   * "Draining"; nothing when idle). Each part's explanation sits in its tooltip and, in full, in the
   * detail row; session count and hosts are in the usage tooltip and the detail row. Below 640 px the
   * row is a block: name and actions on one line, the status, then the two windows side by side.
   */
  import { base } from "$app/paths";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import * as Table from "$lib/components/ui/table";
  import RowActions, { type RowAction } from "$lib/components/data-table/RowActions.svelte";
  import { Button } from "$lib/components/ui/button";
  import { Badge } from "$lib/components/ui/badge";
  import { InfoTip } from "$lib/components/ui/tooltip";
  import { ENGINE_META } from "$lib/constants/engines";
  import { fleetDisabledTitle } from "$lib/engines/fleet-engines";
  import type { ProviderAccount } from "$lib/api/accounts";
  import { paceQuery } from "$lib/api/accounts";
  import Timestamp from "$lib/components/page/Timestamp.svelte";
  import { cn } from "$lib/utils/cn";
  import UsageCell from "./UsageCell.svelte";
  import {
    displayName, proofLine, drainEndedNote, drainUnavailable, isDraining, liveDrain, rowStatus, serverReadNote, sessionsText, usageCells, type StatusTime,
    bankedBadge, bankedSummary, earlyResetBadge, kindCount, kindDetail, stateWords,
  } from "./account-state";
  import { accountMark } from "./pace";
  import type { LoginAttemptSummary } from "$lib/api/logins";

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
    /** Listed under its engine's group header: indented, and the engine is not repeated. */
    nested?: boolean;
    onQuota: () => void;
    onRename: () => void;
    onReplace: () => void;
    onVerify: () => void;
    onToggle: () => void;
    onRemove: () => void;
    /** Start or change a drain; absent on a server without drains. */
    onDrain?: () => void;
    onStopDrain?: () => void;
    /** Opens the sign-in dialog, which resumes this operator's running sign-in. */
    onRenew?: () => void;
    /** A running console sign-in for this account. */
    login?: LoginAttemptSummary | null;
    /** May sign in from the console (`auth.login`): cancel another admin's sign-in. */
    canLogin?: boolean;
    onCancelLogin?: (attemptId: string) => void;
  };
  let {
    account, engineOn, canManage, hostNames, busy, busyAction = null, poolCovered = false, nested = false, onQuota, onRename, onReplace, onVerify, onToggle, onRemove,
    onDrain, onStopDrain, onRenew, login = null, canLogin = false, onCancelLogin,
  }: Props = $props();

  const pace = paceQuery();
  let expanded = $state(false);

  const meta = $derived(ENGINE_META[account.engine]);
  const name = $derived(displayName(account));
  const email = $derived(account.provider_email ?? account.email ?? null);
  const row = $derived(rowStatus(account, engineOn, hostNames, poolCovered));
  const status = $derived(row.login);
  const usageNow = $derived(row.usage);
  const ended = $derived(drainEndedNote(account));
  const cells = $derived(usageCells(account));
  const where = $derived(sessionsText(account, hostNames));
  const mark = $derived(accountMark($pace.data, account.engine, account.id));
  const stale = $derived(account.usage.stale && account.engine !== "grok");
  const emulatedNote = $derived(
    account.quota_snapshot?.emulation.enabled && !account.quota_policy?.unlimited && account.quota_snapshot.short?.source !== "emulated" && typeof account.usage.short_used_percent !== "number"
      ? "Emulated quota unavailable: waiting for reliable weekly observations."
      : account.quota_snapshot?.short?.source === "emulated" && account.quota_snapshot.short.status === "stale" ? "Emulated quota stale: work allowed." : null,
  );
  const readNote = $derived(serverReadNote(account));
  const banked = $derived(account.banked_resets ?? null);
  const bankedTag = $derived(bankedBadge(account));
  const earlyTag = $derived(earlyResetBadge(account));
  // Spent and expired grants stay listed as history; a grant the provider no longer lists is left out.
  const bankedGrants = $derived((banked?.grants ?? []).filter((grant) => grant.state !== "gone"));
  const otherWindows = $derived(
    account.engine === "kimi" ? (account.usage.windows ?? []).filter((window) => window.kind === "month_total" || window.kind === "month_code") : [],
  );
  const badgeVariant = { success: "success", warning: "warning", danger: "danger", neutral: "secondary" } as const;
  const offReason = $derived(engineOn ? undefined : fleetDisabledTitle(meta.label));
  const draining = $derived(isDraining(account));
  const drainLive = $derived(liveDrain(account) !== null);
  const drainBlocked = $derived(offReason ?? drainUnavailable(account) ?? undefined);
  const BUSY_WORDS = { pause: "Pausing", resume: "Resuming", rename: "Renaming", remove: "Removing", verify: "Checking the login" } as const;
  const busyReason = $derived(busy ? `${busyAction ? BUSY_WORDS[busyAction] : "A change"} of this account is still running` : undefined);
  const proof = $derived(proofLine(account));
  const showSignIn = $derived(status.signIn && canManage && engineOn && !!onRenew && !login && account.state !== "removing");
  const actions = $derived<RowAction[]>([
    { label: "Quota policy", onClick: onQuota },
    ...(onDrain && account.drain_max_percent !== undefined
      ? [{ label: draining ? "Change drain…" : "Drain…", onClick: onDrain, disabled: busy || !!drainBlocked, reason: drainBlocked ?? busyReason }]
      : []),
    ...(onStopDrain && drainLive ? [{ label: "Stop drain", onClick: onStopDrain, disabled: busy, reason: busyReason }] : []),
    { label: "Rename", onClick: onRename },
    ...(onRenew ? [{ label: "Renew login…", onClick: onRenew, disabled: !engineOn, reason: offReason }] : []),
    { label: "Replace credentials", onClick: onReplace, disabled: !engineOn, reason: offReason },
    { label: busyAction === "verify" ? "Verifying…" : "Verify", onClick: onVerify, disabled: busy || !engineOn, reason: offReason ?? busyReason },
    { label: account.state === "enabled" ? "Pause…" : "Resume", onClick: onToggle, disabled: busy, reason: busyReason },
    { label: "Remove account", onClick: onRemove, destructive: true, disabled: busy, reason: busyReason },
  ]);
  const detailId = $derived(`account-detail-${account.id}`);
  // Live sessions (a runner task counts as one) hold this account right now.
  const inUse = $derived(row.sessions > 0);
  const hostIds = $derived([...new Set(account.sessions.map((s) => s.host_id))].filter((id) => id !== 0));
  const usageTone = { active: "text-foreground", cooldown: "text-warning", draining: "text-info" } as const;
  // Detail list: a label column of fixed width per pair; two pairs per line from 1024 px, stacked below 640 px.
  const pair = "grid min-w-0 gap-0.5 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-x-3";
  const wide = `${pair} lg:col-span-2`;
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
    <div class={cn("flex items-start gap-1", nested && "sm:pl-5")}>
      <div class="min-w-0">
        <div class="truncate font-medium" title={name === account.label ? account.label : `Stored name: ${account.label}`}>{name}</div>
        {#if email && email !== name}<div class="truncate text-caption text-muted-foreground" title={email}>{email}</div>{/if}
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
        class="order-first -ml-1 mt-px inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-expanded={expanded}
        aria-controls={expanded ? detailId : undefined}
        aria-label={`Details for ${name}`}
        onclick={() => (expanded = !expanded)}
      >
        <ChevronRight class={cn("h-4 w-4 transition-transform", expanded && "rotate-90")} aria-hidden="true" />
      </button>
    </div>
  </Table.Cell>
  <Table.Cell class="whitespace-nowrap max-sm:order-2 max-sm:basis-full max-sm:!pt-0 max-sm:pl-9">
    <div class="flex flex-wrap items-center gap-1" data-testid="account-status">
      <InfoTip label={`${status.label === "OK" ? "Login OK" : status.label}: ${name}`}>
        <Badge variant={badgeVariant[status.tone]}>{status.label}</Badge>
        {#snippet content()}
          <div class="grid gap-1 whitespace-normal"><p>{status.detail}</p>{@render times(status.times)}</div>
        {/snippet}
      </InfoTip>
      {#if bankedTag}
        <InfoTip label={`Banked resets: ${name}`}>
          <Badge variant={bankedTag.tone} data-testid="account-banked">{bankedTag.label}</Badge>
          {#snippet content()}
            <div class="grid gap-1 whitespace-normal"><p>{bankedTag.detail}</p>{#if bankedTag.expiresAt}<p class="text-muted-foreground">Expires <Timestamp value={bankedTag.expiresAt} absolute /></p>{/if}</div>
          {/snippet}
        </InfoTip>
      {/if}
      {#if earlyTag}
        <InfoTip label={`Reset early: ${name}`}>
          <Badge variant="info" data-testid="account-early-reset">Reset early</Badge>
          {#snippet content()}
            <div class="grid gap-1 whitespace-normal">
              {#each earlyTag.lines as line (line)}<p>{line}</p>{/each}
              <p class="text-muted-foreground">Seen <Timestamp value={earlyTag.detectedAt} absolute /></p>
            </div>
          {/snippet}
        </InfoTip>
      {/if}
      {#if usageNow}
        <span class="text-body-sm text-muted-foreground" aria-hidden="true">·</span>
        <InfoTip label={`${usageNow.label}: ${name}`}>
          <span class={cn("text-body-sm font-medium", usageTone[usageNow.kind])} data-testid="account-usage-state">{usageNow.label}</span>
          {#snippet content()}
            <div class="grid gap-1 whitespace-normal"><p>{usageNow.detail}</p>{@render times(usageNow.times)}{#if usageNow.kind !== "active" && where}<p class="text-muted-foreground">In use: {where}.</p>{/if}</div>
          {/snippet}
        </InfoTip>
      {/if}
    </div>
  </Table.Cell>
  <Table.Cell class="max-sm:order-4 max-sm:basis-[calc(50%-0.375rem)]">
    {#if cells.short || !cells.note}
      <UsageCell cell={cells.short} column="5-hour" short="5h" accountName={name} {stale} staleSince={account.usage.fetched_at} notes={[emulatedNote, readNote].filter((note): note is string => !!note)} />
    {:else}
      <span class="text-caption text-muted-foreground">{cells.note}</span>
    {/if}
  </Table.Cell>
  <Table.Cell class="max-sm:order-5 max-sm:basis-[calc(50%-0.375rem)]">
    {#if cells.long || !cells.note}
      <UsageCell cell={cells.long} column="Weekly" short="Wk" accountName={name} {stale} staleSince={account.usage.fetched_at} notes={[mark, readNote].filter((note): note is string => !!note)} />
    {:else if cells.short}
      <span class="text-caption text-muted-foreground">{cells.note}</span>
    {/if}
  </Table.Cell>
  <Table.Cell class="w-px whitespace-nowrap text-right max-sm:absolute max-sm:right-1 max-sm:top-1 max-sm:w-auto">
    <div class="flex items-center justify-end gap-1">
      {#if showSignIn}
        <Button size="sm" class="h-8 whitespace-nowrap" aria-label={`Sign in for ${name}`} onclick={onRenew}>Sign in…</Button>
      {/if}
      {#if canManage && account.state !== "removing"}<RowActions {actions} label={`Actions for ${name}`} />{/if}
    </div>
  </Table.Cell>
</Table.Row>
{#if expanded}
  <Table.Row id={detailId} class="bg-muted/20 hover:bg-muted/20" data-testid="account-detail">
    <Table.Cell colspan={5} class="py-3">
      <!-- One row per pair, fixed label column: wide pairs never shift the ones after them. -->
      <dl class={cn("grid gap-x-8 gap-y-2 whitespace-normal text-body-sm lg:grid-cols-2", nested && "sm:pl-11")}>
        <div class={wide}>
          <dt class="text-muted-foreground">Status</dt>
          <dd>{status.label === "OK" ? "Login OK" : status.label}. {status.detail}</dd>
        </div>
        {#if usageNow}
          <div class={wide}>
            <dt class="text-muted-foreground">Usage</dt>
            <dd data-testid="account-usage-detail">{usageNow.label}. {usageNow.detail}{#each usageNow.times as time (time.label)}{" "}{time.label} <Timestamp value={time.at} />.{/each}</dd>
          </div>
        {/if}
        <div class={pair}>
          <dt class="text-muted-foreground">Login checked</dt>
          <dd><Timestamp value={account.login_checked_at ?? account.verification_checked_at} fallback="Never" /></dd>
        </div>
        {#if proof}
          <div class={pair}>
            <dt class="text-muted-foreground">Switch target</dt>
            <dd data-testid="account-proof">{#if proof.proven}{proof.text}{" "}<Timestamp value={proof.at} fallback="recently" />; running sessions may move here.{:else}{proof.text}{/if}</dd>
          </div>
        {/if}
        <div class={pair}>
          <dt class="text-muted-foreground">Access token</dt>
          <dd>
            {#if account.access_expires_at}{Date.parse(account.access_expires_at) <= Date.now() ? "Expired" : "Expires"} <Timestamp value={account.access_expires_at} />{:else}No expiry reported{/if}
          </dd>
        </div>
        {#if account.refresh_expires_at}
          <div class={pair}>
            <dt class="text-muted-foreground">Refresh token</dt>
            <dd>{Date.parse(account.refresh_expires_at) <= Date.now() ? "Expired" : "Expires"} <Timestamp value={account.refresh_expires_at} /></dd>
          </div>
        {/if}
        <div class={pair}>
          <dt class="text-muted-foreground">Last refresh</dt>
          <dd><Timestamp value={account.last_refresh} fallback="Unknown" /></dd>
        </div>
        <div class={pair}>
          <dt class="text-muted-foreground">Provider e-mail</dt>
          <dd class="break-words">{email ?? "Not known yet; recorded at the next login upload"}</dd>
        </div>
        <div class={pair}>
          <dt class="text-muted-foreground">Plan</dt>
          <dd>{meta.label}{#if account.plan?.name}{" · "}{account.plan.name}{/if}{#if account.quota_policy?.unlimited}{" · "}PayG / unlimited{/if}</dd>
        </div>
        {#if ended}
          <div class={pair}>
            <dt class="text-muted-foreground">Drain</dt>
            <dd>{ended.text}{#if ended.at}{" "}<Timestamp value={ended.at} />{/if}</dd>
          </div>
        {/if}
        {#if mark}
          <div class={pair}>
            <dt class="text-muted-foreground">Pace</dt>
            <dd data-testid="pace-mark">{mark}</dd>
          </div>
        {/if}
        {#if stale}
          <div class={pair}>
            <dt class="text-muted-foreground">Usage reading</dt>
            <dd>Last known, taken <Timestamp value={account.usage.fetched_at} fallback="at an unknown time" /></dd>
          </div>
        {/if}
        {#each otherWindows as window (window.kind)}
          <div class={pair}>
            <dt class="text-muted-foreground">{window.kind === "month_total" ? "Monthly total" : "Monthly code"}</dt>
            <dd>{window.used_percent}%</dd>
          </div>
        {/each}
        {#if account.identity_known === false}
          <div class={wide}>
            <dt class="text-muted-foreground">Identity</dt>
            <dd>Unknown: a later login cannot be matched to this account automatically. Use Replace credentials to record it.</dd>
          </div>
        {/if}
        <div class={wide}>
          <dt class="text-muted-foreground">Sessions</dt>
          <dd data-testid="account-sessions">
            {#if inUse}
              <span class="tabular-nums">{row.sessions}</span>{row.sessions === 1 ? " session" : " sessions"}{#if hostIds.length || account.sessions.some((s) => s.host_id === 0)}:{" "}{/if}<span class="inline-flex flex-wrap gap-x-2">{#each hostIds as id (id)}<a class="text-primary underline-offset-2 hover:underline" href={`${base}/hosts/${id}`}>{hostNames.get(id) ?? "Unknown host"}</a>{/each}{#if account.sessions.some((s) => s.host_id === 0)}<span class="text-muted-foreground">Runner task</span>{/if}</span>
            {:else}
              None running
            {/if}
          </dd>
        </div>
        {#if readNote}
          <div class={wide}>
            <dt class="text-muted-foreground">Server read</dt>
            <dd data-testid="server-read">{readNote}</dd>
          </div>
        {/if}
        {#if emulatedNote}
          <div class={wide}>
            <dt class="text-muted-foreground">Emulated quota</dt>
            <dd>{emulatedNote}</dd>
          </div>
        {/if}
        {#if account.engine === "claude"}
          <div class={wide}>
            <dt class="text-muted-foreground">Banked resets</dt>
            <dd data-testid="account-banked-detail">
              <p>{bankedSummary(account)}{#if banked?.checked_at}{" "}Checked <Timestamp value={banked.checked_at} />{banked.source === "server_read" ? " by the server" : ""}.{/if}</p>
              {#if banked?.likely_new_grant}
                <p class="text-muted-foreground">Another account received “{banked.likely_new_grant.label}” after this one was last checked; it likely has it too.</p>
              {/if}
              {#if bankedGrants.length}
                <ul class="mt-1 grid gap-1">
                  {#each bankedGrants as grant (grant.grant_key)}
                    <li data-testid="banked-grant" data-state={grant.state}>
                      <span class={grant.state === "usable" || grant.state === "held" || grant.state === "pending" ? "font-medium" : "text-muted-foreground"}>{kindCount(grant.kind, grant.resets_total)}</span>
                      <span class="text-muted-foreground">({kindDetail(grant.kind)})</span>:
                      {stateWords(grant.state)}{#if grant.resets_total > 1}, {grant.resets_left} of {grant.resets_total} left{/if}{#if grant.state === "pending" && grant.starts_at}, starts <Timestamp value={grant.starts_at} />{/if}{#if grant.ends_at && grant.state !== "used_up"}{grant.state === "expired" ? ", expired " : ", expires "}<Timestamp value={grant.ends_at} />{/if}.
                      {#if grant.advice?.text}<span data-testid="banked-advice" data-advice={grant.advice.state}> {grant.advice.text}{#if grant.advice.from && grant.advice.until}{" "}(<Timestamp value={grant.advice.from} absolute /> to <Timestamp value={grant.advice.until} absolute />){/if}</span>{/if}
                      <span class="block text-caption text-muted-foreground">{grant.label}</span>
                    </li>
                  {/each}
                </ul>
              {/if}
            </dd>
          </div>
        {/if}
      </dl>
    </Table.Cell>
  </Table.Row>
{/if}
