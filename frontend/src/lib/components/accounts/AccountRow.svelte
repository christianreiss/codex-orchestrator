<script lang="ts">
  /**
   * One glanceable account row: Account | Login | Now | 5-hour | Weekly | (Banked, Claude) | Actions,
   * plus an optional detail row (plan, login times, hosts, drain, pace, banked grants). At most one
   * badge per row: Login is plain "OK" text when the login is proven and a badge only for a problem;
   * Now is one plain word ("Active", "Cooldown", "Draining"; empty when idle); Banked is plain text,
   * warning-toned only within 10 days of a lapse. Each value's explanation sits in its tooltip and, in
   * full, in the detail row. Below 640 px the row is a block: name and actions on one line, login and
   * now, then the two windows side by side.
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
    bankedCell, bankedSummary, earlyResetBadge, earlyResetWindows, kindCount, kindDetail, stateWords,
    isNearQuota,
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
    /** Listed on its engine's tab: the engine is not repeated under the name. */
    nested?: boolean;
    /** Another account of the engine has room: high readings are not coloured as a warning. */
    calm?: boolean;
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
    /** Opens the sign-in dialog, which resumes this operator's running sign-in. */
    onRenew?: () => void;
    /** A running console sign-in for this account. */
    login?: LoginAttemptSummary | null;
    /** May sign in from the console (`auth.login`): cancel another admin's sign-in. */
    canLogin?: boolean;
    onCancelLogin?: (attemptId: string) => void;
  };
  let {
    account, engineOn, canManage, hostNames, busy, busyAction = null, poolCovered = false, nested = false, calm = false, bankedColumn = false, onQuota, onRename, onReplace, onVerify, onToggle, onRemove,
    onDrain, onStopDrain, onRenew, login = null, canLogin = false, onCancelLogin,
  }: Props = $props();

  const pace = paceQuery();
  const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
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
  const bankedTag = $derived(bankedCell(account));
  const earlyTag = $derived(earlyResetBadge(account));
  const earlyWindows = $derived(earlyResetWindows(account));
  // Only grants that can still do something; spent and expired ones are a count in the summary line.
  const bankedGrants = $derived((banked?.grants ?? []).filter((grant) => grant.state === "usable" || grant.state === "held" || grant.state === "pending"));
  const nearQuotaNote = $derived(isNearQuota(account) ? (poolCovered ? "Near quota; other accounts of this engine have headroom." : "Near quota.") : "");
  // The login's times without the access token: that sits in the Tokens line.
  const loginTimes = $derived(status.times.filter((time) => !time.label.startsWith("Access token")));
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
  const showProof = $derived(!!proof && !proof.proven && !status.signIn);
  const showSignIn = $derived(status.signIn && canManage && engineOn && !!onRenew && !login && account.state !== "removing");
  const actions = $derived<RowAction[]>([
    { label: "Quota policy", onClick: onQuota },
    ...(onDrain && account.drain_max_percent !== undefined
      ? [{ label: draining ? "Change drain…" : "Drain…", onClick: onDrain, disabled: busy || !!drainBlocked, reason: drainBlocked ?? busyReason }]
      : []),
    ...(onStopDrain && drainLive ? [{ label: "Stop drain", onClick: onStopDrain, disabled: busy, reason: busyReason }] : []),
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
  const hostIds = $derived([...new Set(account.sessions.map((s) => s.host_id))].filter((id) => id !== 0));
  const columns = $derived(bankedColumn ? 7 : 6);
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
    <div class="flex items-start gap-1">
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
  <Table.Cell class="whitespace-nowrap max-sm:order-2 max-sm:!pt-0 max-sm:pl-9" data-testid="account-status">
    <InfoTip label={`${status.label === "OK" ? "Login OK" : status.label}: ${name}`}>
      {#if status.label === "OK"}
        <span class="text-body-sm" data-testid="account-login-ok"><span class="sm:hidden">Login </span>OK</span>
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
        <span class={cn("text-body-sm", usageNow.kind === "active" ? "font-medium text-foreground" : "text-muted-foreground")} data-testid="account-usage-state">{usageNow.label}{#if usageNow.kind === "active" && account.sessions.length > 1}<span class="font-normal text-muted-foreground">{" · "}{account.sessions.length}</span>{/if}</span>
        {#snippet content()}
          <div class="grid gap-1 whitespace-normal"><p>{usageNow.detail}</p>{@render times(usageNow.times)}{#if usageNow.kind !== "active" && where}<p class="text-muted-foreground">In use: {where}.</p>{/if}</div>
        {/snippet}
      </InfoTip>
    {/if}
  </Table.Cell>
  <Table.Cell class="max-sm:order-4 max-sm:basis-[calc(50%-0.375rem)]">
    {#if cells.short || !cells.note}
      <UsageCell cell={cells.short} column="5-hour" short="5h" accountName={name} {stale} {calm} early={earlyWindows.has("short")} staleSince={account.usage.fetched_at} notes={[emulatedNote, readNote, ...(earlyWindows.has("short") ? earlyTag?.lines ?? [] : [])].filter((note): note is string => !!note)} />
    {:else}
      <span class="text-caption text-muted-foreground">{cells.note}</span>
    {/if}
  </Table.Cell>
  <Table.Cell class="max-sm:order-5 max-sm:basis-[calc(50%-0.375rem)]">
    {#if cells.long || !cells.note}
      <UsageCell cell={cells.long} column="Weekly" short="Wk" accountName={name} {stale} {calm} early={earlyWindows.has("long")} staleSince={account.usage.fetched_at} notes={[mark, readNote, ...(earlyWindows.has("long") ? earlyTag?.lines ?? [] : [])].filter((note): note is string => !!note)} />
    {:else if cells.short}
      <span class="text-caption text-muted-foreground">{cells.note}</span>
    {/if}
  </Table.Cell>
  {#if bankedColumn}
    <Table.Cell class="whitespace-nowrap max-sm:order-6 max-sm:basis-full max-sm:pl-9">
      {#if bankedTag}
        <InfoTip label={`Banked resets: ${name}`}>
          <span class="grid text-left" data-testid="account-banked">
            <span class={cn("text-body-sm", bankedTag.tone === "muted" && "text-muted-foreground", bankedTag.tone === "warning" && "text-warning")}><span class="sm:hidden">Banked:</span> {bankedTag.text}</span>
            {#if bankedTag.caption}<span class={cn("text-caption", bankedTag.tone === "warning" ? "text-warning" : "text-muted-foreground")}>{bankedTag.caption}</span>{/if}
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
      {#if canManage && account.state !== "removing"}<RowActions {actions} label={`Actions for ${name}`} />{/if}
    </div>
  </Table.Cell>
</Table.Row>
{#if expanded}
  <Table.Row id={detailId} class="bg-muted/20 hover:bg-muted/20" data-testid="account-detail">
    <Table.Cell colspan={columns} class="py-3">
      <!-- One row per pair, fixed label column: wide pairs never shift the ones after them. -->
      <!-- What is wrong and what to do first (Login, Now), then exceptions, banked resets, and the plain facts last. -->
      <dl class="grid gap-x-8 gap-y-2 whitespace-normal text-body-sm sm:pl-6 lg:grid-cols-2">
        <div class={wide}>
          <dt class="text-muted-foreground">Login</dt>
          <dd data-testid="account-login-detail">{status.label === "OK" ? "Login OK" : status.label}. {status.detail}{#each loginTimes as time (time.label)}{" "}{time.label} <Timestamp value={time.at} compact />.{/each}</dd>
        </div>
        {#if showProof && proof}
          <div class={wide}>
            <dt class="text-muted-foreground">Switch target</dt>
            <dd data-testid="account-proof">{proof.text}</dd>
          </div>
        {/if}
        <div class={wide}>
          <dt class="text-muted-foreground">Now</dt>
          <dd data-testid="account-usage-detail">
            <!-- Active: the host links below say where; the other states explain themselves. -->
            {#if usageNow}{usageNow.label}.{#if usageNow.kind !== "active"}{" "}{usageNow.detail}{/if}{#each usageNow.times as time (time.label)}{" "}{time.label} <Timestamp value={time.at} compact />.{/each}{:else}Idle.{/if}
            {#if nearQuotaNote && !usageNow}{" "}{nearQuotaNote}{/if}
            {#if mark}{" "}<span data-testid="pace-mark">{mark}</span>.{:else if stale}{" "}Reading taken <Timestamp value={account.usage.fetched_at} compact fallback="at an unknown time" />.{/if}
            {#if inUse && (hostIds.length || account.sessions.some((s) => s.host_id === 0))}
              <span class="mt-0.5 flex flex-wrap gap-x-2" data-testid="account-sessions">
                <span class="text-muted-foreground"><span class="tabular-nums">{row.sessions}</span>{row.sessions === 1 ? " session" : " sessions"} on</span>
                {#each hostIds as id (id)}<a class="text-primary underline-offset-2 hover:underline" href={`${base}/hosts/${id}`}>{hostNames.get(id) ?? "Unknown host"}</a>{/each}
                {#if account.sessions.some((s) => s.host_id === 0)}<span class="text-muted-foreground">Runner task</span>{/if}
              </span>
            {/if}
          </dd>
        </div>
        {#if earlyTag}
          <div class={wide}>
            <dt class="text-muted-foreground">Reset early</dt>
            <dd data-testid="account-early-reset">{earlyTag.lines.join(" ")} Seen <Timestamp value={earlyTag.detectedAt} compact />.</dd>
          </div>
        {/if}
        {#if ended}
          <div class={wide}>
            <dt class="text-muted-foreground">Drain</dt>
            <dd>{ended.text}{#if ended.at}{" "}<Timestamp value={ended.at} compact />{/if}</dd>
          </div>
        {/if}
        {#if account.identity_known === false || !email}
          <div class={wide}>
            <dt class="text-muted-foreground">Identity</dt>
            <dd>{#if account.identity_known === false}Unknown: a later login cannot be matched to this account automatically. Use Replace credentials to record it.{:else}E-mail not known yet; recorded at the next login upload.{/if}</dd>
          </div>
        {/if}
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
        {#each otherWindows as window (window.kind)}
          <div class={pair}>
            <dt class="text-muted-foreground">{window.kind === "month_total" ? "Monthly total" : "Monthly code"}</dt>
            <dd>{window.used_percent}%</dd>
          </div>
        {/each}
        {#if account.engine === "claude"}
          <div class={wide}>
            <dt class="text-muted-foreground">Banked resets</dt>
            <dd data-testid="account-banked-detail">
              {#if bankedGrants.length !== 1}<p>{bankedSummary(account)}{#if banked?.checked_at}{" "}Checked <Timestamp value={banked.checked_at} compact />{banked.source === "server_read" ? " by the server" : ""}.{/if}</p>{/if}
              {#if banked?.likely_new_grant}
                <p class="text-muted-foreground">Another account received “{banked.likely_new_grant.label}” after this one was last checked; it likely has it too.</p>
              {/if}
              {#if bankedGrants.length}
                <ul class="grid gap-1">
                  {#each bankedGrants as grant (grant.grant_key)}
                    <li data-testid="banked-grant" data-state={grant.state}>
                      <span class="font-medium">{kindCount(grant.kind, grant.resets_left)}</span>
                      ({kindDetail(grant.kind)}): {lowerFirst(stateWords(grant.state))}{#if grant.resets_total > 1}, {grant.resets_left} of {grant.resets_total} left{/if}{#if grant.state === "pending" && grant.starts_at}, starts <Timestamp value={grant.starts_at} compact />{/if}{#if grant.ends_at}, expires <Timestamp value={grant.ends_at} compact />{/if}.
                      {#if grant.advice?.text}<span data-testid="banked-advice" data-advice={grant.advice.state}> {grant.advice.text}{#if grant.advice.from && grant.advice.until}{" "}(<Timestamp value={grant.advice.from} absolute /> to <Timestamp value={grant.advice.until} absolute />){/if}</span>{/if}
                      <span class="text-muted-foreground">“{grant.label}”</span>{#if bankedGrants.length === 1 && banked?.checked_at}<span class="text-muted-foreground">{" · "}{banked.used ? `${banked.used} used · ` : ""}checked <Timestamp value={banked.checked_at} compact />.</span>{/if}
                    </li>
                  {/each}
                </ul>
                <p class="mt-1 text-muted-foreground">Spend one on claude.ai (Settings → Usage) or with /limit-reset in Claude Code.</p>
              {/if}
            </dd>
          </div>
        {/if}
        {#if account.plan?.name || account.quota_policy?.unlimited}
          <div class={pair}>
            <dt class="text-muted-foreground">Plan</dt>
            <dd class="text-muted-foreground">{[account.plan?.name, account.quota_policy?.unlimited ? "PayG / unlimited" : ""].filter(Boolean).join(" · ")}</dd>
          </div>
        {/if}
        <div class={pair}>
          <dt class="text-muted-foreground">Tokens</dt>
          <dd class="text-muted-foreground" data-testid="account-tokens">
            {#if account.access_expires_at}Access {Date.parse(account.access_expires_at) <= Date.now() ? "expired" : "expires"} <Timestamp value={account.access_expires_at} compact />{:else}Access expiry not reported{/if}{#if account.refresh_expires_at}{" · "}refresh {Date.parse(account.refresh_expires_at) <= Date.now() ? "expired" : "expires"} <Timestamp value={account.refresh_expires_at} compact />{/if}{#if account.last_refresh}{" · "}refreshed <Timestamp value={account.last_refresh} compact />{/if}
          </dd>
        </div>
      </dl>
    </Table.Cell>
  </Table.Row>
{/if}
