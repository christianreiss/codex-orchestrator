<script lang="ts">
  /**
   * One account of the list: its name and what it is doing in words, its two quota windows, its actions.
   * A sign-in that works says nothing; one that needs somebody is the loudest thing in the row and
   * brings the one button that repairs it. The row opens the account's sheet, where the finer print is.
   * On a phone the columns become lines: name and state, then one full-width bar per window.
   */
  import ShieldCheck from "@lucide/svelte/icons/shield-check";
  import * as Table from "#lib/components/ui/table/index.ts";
  import RowActions, { type RowAction } from "#lib/components/data-table/RowActions.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { RowFailure, StatusDot } from "#lib/components/page/index.ts";
  import { DangerIcon, WarningIcon } from "#lib/verdict/tone-icons.ts";
  import type { ProviderAccount } from "#lib/api/accounts.ts";
  import type { LoginAttemptSummary } from "#lib/api/logins.ts";
  import { formatDateTime, formatRange, formatTime } from "#lib/utils/format.ts";
  import { cn } from "#lib/utils/cn.ts";
  import type { AccountFacts } from "./account-facts";
  import UsageCell from "./UsageCell.svelte";

  type Props = {
    account: ProviderAccount;
    facts: AccountFacts;
    canManage: boolean;
    /** Another account of the engine has room: a high reading is the pool working, not a warning. */
    calm: boolean;
    /** The change in flight; the account's other actions wait for it. */
    busyAction?: string | null;
    busy: boolean;
    /** Why the last Resume or Verify did not happen. */
    failure?: { text: string; onRetry: () => void } | null;
    actions: RowAction[];
    onOpen: () => void;
    onVerify: () => void;
    onRenew: () => void;
    /** A running console sign-in for this account. */
    login?: LoginAttemptSummary | null;
    /** May cancel another admin's sign-in. */
    canLogin: boolean;
    onCancelLogin: (attemptId: string) => void;
  };
  let { account, facts, canManage, calm, busyAction = null, busy, failure = null, actions, onOpen, onVerify, onRenew, login = null, canLogin, onCancelLogin }: Props = $props();

  const name = $derived(facts.name);
  const manageable = $derived(canManage && account.state !== "removing");
  const act = $derived(facts.banked?.action ?? null);
  const INK = { danger: "font-medium text-destructive", warning: "font-medium text-warning", muted: "" } as const;
</script>

<Table.Row class="relative cursor-pointer max-sm:!grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-y-1 max-sm:!py-3" data-testid="account-row" data-in-use={facts.row.sessions > 0 ? "true" : undefined}>
  <Table.Cell class="max-sm:min-w-0 max-sm:!py-0 sm:max-w-0">
    <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
      <div class="min-w-0 flex-1 basis-40">
        <div class="flex min-w-0 items-center gap-1.5">
          <!-- The name covers the row (after:inset-0): one target, one tab stop; every other control lies above it. -->
          <button type="button" class="min-w-0 text-left font-medium outline-hidden max-sm:[overflow-wrap:anywhere] sm:truncate after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring" title={name === account.label ? undefined : `Stored name: ${account.label}`} aria-haspopup="dialog" onclick={onOpen}>{name}</button>
          {#if account.cvp_verified}
            <InfoTip label={`Mythos access: ${name}`} class="relative z-10 shrink-0 text-muted-foreground"><span data-testid="account-mythos"><ShieldCheck class="h-3.5 w-3.5" aria-hidden="true" /></span>{#snippet content()}CVP-verified: this account may serve the Mythos models.{/snippet}</InfoTip>
          {/if}
        </div>
        <!-- Every part brings the dot before it; at the start of a line that dot lies outside the clipped edge. -->
        <div class="overflow-x-clip"><p class="-ml-4 flex flex-wrap items-center text-body-sm text-muted-foreground" data-testid="account-status">
          {#each facts.parts as part (part.key)}
            <span class={cn("relative inline-flex items-center gap-1.5 pl-4 before:absolute before:left-1.5 before:font-normal before:text-muted-foreground before:content-['·']", INK[part.tone])} data-part={part.key} data-tone={part.tone}>
              {#if part.live}<StatusDot state="on" />{:else if part.tone === "danger"}<DangerIcon class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{:else if part.tone === "warning"}<WarningIcon class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{/if}
              <span title={part.at ? formatDateTime(part.at) : undefined}>{part.text}{#if part.key === "banked" && act}{#if act.until}{" until "}<time datetime={act.until} title={formatDateTime(act.until)}>{Date.parse(act.until) - Date.now() < 86_400_000 ? formatTime(act.until, { zone: false }) : formatDateTime(act.until)}</time>{:else if act.corridor}{" "}<span title={`${formatDateTime(act.corridor.from)} to ${formatDateTime(act.corridor.until)}`}>{formatRange(act.corridor.from, act.corridor.until)}</span>{/if}{/if}</span>
            </span>{" "}
          {/each}
        </p></div>
        {#if facts.silence}<p class={cn("text-caption", facts.silence.warns ? "font-medium text-warning" : "text-muted-foreground")} data-testid="account-usage-silence" data-tone={facts.silence.warns ? "warning" : "neutral"}>{facts.silence.text}</p>{/if}
        {#if failure}<RowFailure class="relative z-10 mt-1.5" {...failure} disabled={busy} />{/if}
        {#if login}
          <p class="flex flex-wrap items-center gap-x-1.5 text-body-sm text-muted-foreground" data-testid="account-login">
            <StatusDot state="working" />{login.mine ? "Sign-in in progress" : "Sign-in in progress by another admin"}
            {#if login.mine && canManage}{" · "}<Button variant="link" size="sm" class="relative z-10 h-auto min-h-6 p-0" aria-label={`Continue sign-in for ${name}`} onclick={onRenew}>Continue</Button>{/if}
            {#if login.mine || canLogin}{" · "}<Button variant="link" size="sm" class="relative z-10 h-auto min-h-6 p-0" disabled={busy} aria-label={`Cancel sign-in for ${name}`} onclick={() => onCancelLogin(login.attempt_id)}>Cancel</Button>{/if}
          </p>
        {/if}
      </div>
      {#if manageable && facts.remedy === "sign-in" && !login}
        <Button size="sm" variant="outline" class="relative z-10 whitespace-nowrap" aria-label={`Sign in for ${name}`} onclick={onRenew}>Sign in…</Button>
      {:else if manageable && facts.remedy === "verify"}
        <Button size="sm" variant="outline" class="relative z-10 whitespace-nowrap" aria-label={`Verify the sign-in of ${name}`} disabled={busy} onclick={onVerify}>{busyAction === "verify" ? "Verifying…" : "Verify"}</Button>
      {/if}
    </div>
  </Table.Cell>
  {#if facts.cells.short || facts.cells.long || !facts.cells.note}
    <Table.Cell class="max-sm:col-span-2 sm:px-4"><UsageCell {account} {facts} window="short" {calm} /></Table.Cell>
    <Table.Cell class="max-sm:col-span-2 sm:px-4"><UsageCell {account} {facts} window="long" {calm} /></Table.Cell>
  {:else}
    <Table.Cell colspan={2} class="text-body-sm text-muted-foreground max-sm:col-span-2 sm:px-4">{facts.cells.note}</Table.Cell>
  {/if}
  <Table.Cell class="py-0 pl-0 pr-1 max-sm:col-start-2 max-sm:row-start-1 max-sm:!py-0">
    {#if manageable}<span class="row-actions relative z-10"><RowActions {actions} label={`Actions for ${name}`} /></span>{/if}
  </Table.Cell>
</Table.Row>
