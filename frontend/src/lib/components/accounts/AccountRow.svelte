<script lang="ts">
  import { base } from "$app/paths";
  import * as Table from "$lib/components/ui/table";
  import RowActions, { type RowAction } from "$lib/components/data-table/RowActions.svelte";
  import { Button } from "$lib/components/ui/button";
  import { ENGINE_META } from "$lib/constants/engines";
  import { fleetDisabledTitle } from "$lib/engines/fleet-engines";
  import type { ProviderAccount } from "$lib/api/accounts";
  import Timestamp from "$lib/components/page/Timestamp.svelte";
  import { cn } from "$lib/utils/cn";
  import AccountUsage from "./AccountUsage.svelte";
  import { Badge } from "$lib/components/ui/badge";
  import { accountStatus, displayName, drainEndedNote, drainUnavailable, isDraining, liveDrain, loginNeedsRenewal, sessionHosts } from "./account-state";
  import type { LoginAttemptSummary } from "$lib/api/logins";

  type Props = {
    account: ProviderAccount;
    engineOn: boolean;
    canManage: boolean;
    /** Host id to FQDN, so a session links to the host by name. */
    hostNames: ReadonlyMap<number, string>;
    busy: boolean;
    /** High, but another usable account of the same engine has headroom. */
    poolCovered?: boolean;
    /** Listed under its engine's group header: indented, so the grouping reads without lines. */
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
    /** Opens the renew dialog, which resumes this operator's running sign-in. */
    onRenew?: () => void;
    /** A running console sign-in for this account (Accounts → Renew login). */
    login?: LoginAttemptSummary | null;
    /** May sign in from the console (`auth.login`): cancel another admin's sign-in. */
    canLogin?: boolean;
    onCancelLogin?: (attemptId: string) => void;
  };
  let {
    account, engineOn, canManage, hostNames, busy, poolCovered = false, nested = false, onQuota, onRename, onReplace, onVerify, onToggle, onRemove,
    onDrain, onStopDrain, onRenew, login = null, canLogin = false, onCancelLogin,
  }: Props = $props();

  const meta = $derived(ENGINE_META[account.engine]);
  const name = $derived(displayName(account));
  const status = $derived(accountStatus(account, engineOn, meta.command, poolCovered));
  const hosts = $derived(sessionHosts(account));
  const runnerTask = $derived(account.sessions.some((session) => session.host_id === 0));
  const dot = { ok: "bg-success", warning: "bg-warning", danger: "bg-destructive", muted: "bg-muted-foreground/40" } as const;
  const textTone = { ok: "text-muted-foreground", warning: "text-warning-muted-foreground", danger: "text-destructive", muted: "text-muted-foreground" } as const;
  const offReason = $derived(engineOn ? undefined : fleetDisabledTitle(meta.label));
  const draining = $derived(isDraining(account));
  const drainLive = $derived(liveDrain(account) !== null);
  const drainBlocked = $derived(offReason ?? drainUnavailable(account) ?? undefined);
  const ended = $derived(drainEndedNote(account));
  const actions = $derived<RowAction[]>([
    { label: "Quota policy", onClick: onQuota },
    ...(onDrain && account.drain_max_percent !== undefined
      ? [{ label: draining ? "Change drain…" : "Drain…", onClick: onDrain, disabled: busy || !!drainBlocked, reason: drainBlocked }]
      : []),
    ...(onStopDrain && drainLive ? [{ label: "Stop drain", onClick: onStopDrain, disabled: busy }] : []),
    { label: "Rename", onClick: onRename },
    ...(onRenew ? [{ label: "Renew login…", onClick: onRenew, disabled: !engineOn, reason: offReason }] : []),
    { label: "Replace credentials", onClick: onReplace, disabled: !engineOn, reason: offReason },
    { label: "Verify", onClick: onVerify, disabled: busy || !engineOn, reason: offReason },
    { label: account.state === "enabled" ? "Pause" : "Resume", onClick: onToggle, disabled: busy },
    { label: "Remove account", onClick: onRemove, destructive: true, disabled: busy },
  ]);
</script>

<Table.Row>
  <Table.Cell class="min-w-56 max-sm:pr-12">
    <div class={cn("flex items-start gap-2", nested && "pl-6")}>
      <span class={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", dot[status.tone])} aria-hidden="true"></span>
      <div class="min-w-0">
        <div class="flex min-w-0 items-center gap-2">
          <span class="truncate font-medium" title={name === account.label ? account.label : `Stored name: ${account.label}`}>{name}</span>
          {#if draining}<Badge variant="info">Draining</Badge>{/if}
        </div>
        {#if account.email && account.email !== name}<div class="truncate text-caption text-muted-foreground" title={account.email}>{account.email}</div>{/if}
        <div class={cn("text-caption", textTone[status.tone])}>
          <span class={status.tone === "danger" ? "font-medium" : ""}>{status.label}</span>{#if status.detail}<span class="text-muted-foreground">{" · "}{status.detail}</span>{/if}{#if status.at}<span class="text-muted-foreground">{" · "}{status.atPrefix ? `${status.atPrefix} ` : ""}<Timestamp value={status.at} /></span>{/if}
          {#if canManage && engineOn && onRenew && !login && loginNeedsRenewal(account) && account.state !== "removing"}
            {" "}<Button variant="link" size="sm" class="h-auto min-h-6 p-0 text-caption" aria-label={`Renew login for ${name}`} onclick={onRenew}>Renew login</Button>
          {/if}
        </div>
        {#if ended}
          <div class="text-caption text-muted-foreground">{ended.text}{#if ended.at}{" "}<Timestamp value={ended.at} />{/if}</div>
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
        <div class="text-caption text-muted-foreground">
          <span class="inline-flex items-center gap-1.5"><span class={cn("h-2 w-2 rounded-full", meta.color)} aria-hidden="true"></span>{meta.label}</span>{#if account.plan?.name}{" · "}{account.plan.name}{/if}{#if account.quota_policy?.unlimited}{" · "}PayG / unlimited{/if}
        </div>
        {#if account.identity_known === false}
          <div class="text-caption text-muted-foreground" title="No provider identity is recorded for this account, so a later login cannot be matched to it automatically. Use Replace credentials to refresh it.">Identity unknown</div>
        {/if}
      </div>
    </div>
  </Table.Cell>
  <Table.Cell><AccountUsage {account} /></Table.Cell>
  <Table.Cell class="whitespace-nowrap text-body-sm">
    <span class="text-muted-foreground sm:hidden">Sessions:&nbsp;</span>{account.sessions.length}
    {#if hosts.length || runnerTask}
      <div class="flex flex-wrap gap-x-2 text-caption">
        {#if runnerTask}<span class="text-muted-foreground">Runner task</span>{/if}
        {#each hosts as hostId (hostId)}<a class="text-primary underline-offset-2 hover:underline" href={`${base}/hosts/${hostId}`}>{hostNames.get(hostId) ?? "Unknown host"}</a>{/each}
      </div>
    {/if}
  </Table.Cell>
  <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><span class="sm:hidden">Verified:&nbsp;</span><Timestamp value={account.verification_checked_at} fallback="Never" /></Table.Cell>
  <Table.Cell class="w-10 text-right max-sm:absolute max-sm:right-1 max-sm:top-1 max-sm:w-auto">
    {#if canManage && account.state !== "removing"}<RowActions {actions} label={`Actions for ${name}`} />{/if}
  </Table.Cell>
</Table.Row>
