<script lang="ts">
  /**
   * One account in full, opened from its row: what is wrong and what repairs it first, then its quota
   * with the exact times, what runs on it, how its sign-in stands and, for Claude, its banked resets.
   */
  import { resolve } from "$app/paths";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import RowActions, { type RowAction } from "#lib/components/data-table/RowActions.svelte";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { Fact, Facts, MoreOptions, ReadOnly, RowFailure, Timestamp } from "#lib/components/page/index.ts";
  import { DangerIcon, WarningIcon } from "#lib/verdict/tone-icons.ts";
  import type { ProviderAccount } from "#lib/api/accounts.ts";
  import { cn } from "#lib/utils/cn.ts";
  import type { AccountFacts } from "./account-facts";
  import { configuredReserve, drainEndedNote, drainFacts, earlyResetFacts, proofLine, reservePercent, reserveReleasing, type DetailFact } from "./account-state";
  import BankedResets from "./BankedResets.svelte";
  import UsageCell from "./UsageCell.svelte";

  type Props = {
    open: boolean;
    account: ProviderAccount;
    facts: AccountFacts;
    hostNames: ReadonlyMap<number, string>;
    /** The server's pace mark for the account ("On linear pace"), or null. */
    mark: string | null;
    calm: boolean;
    canManage: boolean;
    busy: boolean;
    /** Why the last Resume or Verify did not happen. */
    failure?: { text: string; onRetry: () => void } | null;
    actions: RowAction[];
    onClose: () => void;
    onRenew: () => void;
    onVerify: () => void;
  };
  let { open, account, facts, hostNames, mark, calm, canManage, busy, failure = null, actions, onClose, onRenew, onVerify }: Props = $props();

  const { name } = $derived(facts);
  const usage = $derived(facts.row.usage);
  const proof = $derived(proofLine(account));
  const drain = $derived(drainFacts(account));
  const ended = $derived(drainEndedNote(account));
  const early = $derived(earlyResetFacts(account));
  const reserve = $derived(account.quota_policy?.unlimited ? 0 : reservePercent(account));
  // The access token has its own place below; the sign-in keeps when it was checked, rejected or renews.
  const signInTimes = $derived(facts.status.times.filter((time) => !time.label.startsWith("Access token")));
  /** What somebody has to do about the sign-in, above everything else. */
  const alert = $derived.by(() => {
    if (facts.problem) return { danger: facts.status.tone === "danger", title: facts.status.label, text: facts.status.detail, times: signInTimes };
    if (!facts.ends) return null;
    const over = facts.ends.tone === "danger";
    return { danger: over, title: facts.ends.text, text: "Sign in again, or the server can no longer renew it.", times: facts.ends.at ? [{ label: over ? "Ended" : "Ends", at: facts.ends.at }] : [] };
  });
  const refreshing = $derived(account.refresh_state && !["idle", "login_required"].includes(account.refresh_state) ? account.refresh_state.replaceAll("_", " ") : "");
  const hostIds = $derived([...new Set(account.sessions.map((session) => session.host_id))].filter((id) => id !== 0));
  const runner = $derived(account.sessions.some((session) => session.host_id === 0));
  const monthly = $derived(account.engine === "kimi" ? (account.usage.windows ?? []).filter((window) => window.kind === "month_total" || window.kind === "month_code") : []);
  /** The one sentence a state needs that is not the normal one; where the sessions run has its own line. */
  const usageNote = $derived.by(() => {
    if (drain) return drain.note;
    if (usage && usage.kind !== "active") return facts.where ? usage.detail.replace(` ${facts.where}.`, "") : usage.detail;
    return null;
  });
  const notes = $derived([
    facts.stale ? "The last known reading; it may be out of date." : "", facts.nearQuotaNote, facts.emulatedNote ?? "", facts.readNote ?? "",
  ].filter(Boolean));
  const manageable = $derived(canManage && account.state !== "removing");
  const past = (iso: string) => Date.parse(iso) <= Date.now();
  const windows = $derived((["short", "long"] as const).filter((window) => facts.cells[window]));
</script>

{#snippet part(item: DetailFact)}
  <span>{#if item.label}<span class="text-muted-foreground">{item.label}</span>{" "}{/if}{#if item.at}<Timestamp value={item.at} compact />{:else}<span class="tabular-nums">{item.value}</span>{/if}</span>
{/snippet}

<Sheet.Root bind:open={() => open, (next) => { if (!next) onClose(); }}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-6 max-sm:max-w-none sm:max-w-md" data-testid="account-detail">
    <Sheet.Header class="pr-20">
      <Sheet.Title class="flex items-start gap-2.5 [overflow-wrap:anywhere]"><EngineMark engine={account.engine} class="mt-0.5 h-5 w-5" /><span>{name}</span></Sheet.Title>
      <Sheet.Description class="pl-[1.875rem] [overflow-wrap:anywhere]">{[facts.email && facts.email !== name ? facts.email : "", account.plan?.name ?? "", account.quota_policy?.unlimited ? "PayG / unlimited" : ""].filter(Boolean).join(" · ") || "E-mail not known yet; recorded at the next sign-in upload."}</Sheet.Description>
    </Sheet.Header>
    {#if manageable}<div class="absolute right-12 top-4"><RowActions {actions} label={`Actions for ${name}`} /></div>{/if}

    {#if failure}<RowFailure {...failure} disabled={busy} />{/if}
    {#if alert}
      <section class={cn("space-y-2 rounded-lg px-4 py-3 text-body-sm", alert.danger ? "bg-destructive-muted text-destructive-muted-foreground" : "bg-warning-muted text-warning-muted-foreground")} data-testid="account-problem">
        <p class="flex items-center gap-2 text-body font-semibold">{#if alert.danger}<DangerIcon class="h-4 w-4 shrink-0" aria-hidden="true" />{:else}<WarningIcon class="h-4 w-4 shrink-0" aria-hidden="true" />{/if}{alert.title}</p>
        <p>{alert.text}</p>
        {#if alert.times.length}<p class="flex flex-wrap gap-x-4 opacity-90">{#each alert.times as time (time.label)}<span>{time.label} <Timestamp value={time.at} absolute={!facts.problem} compact /></span>{/each}</p>{/if}
        {#if manageable && facts.remedy === "sign-in"}<Button variant="outline" size="sm" class="text-foreground" onclick={onRenew}>Sign in…</Button>
        {:else if manageable && facts.remedy === "verify"}<Button variant="outline" size="sm" class="text-foreground" disabled={busy} onclick={onVerify}>Verify</Button>
        {:else if !canManage && facts.remedy}<ReadOnly needs="auth.manage" />{/if}
      </section>
    {/if}

    <section class="space-y-4" aria-label="Usage">
      {#each windows as window (window)}
        <UsageCell {account} {facts} {window} {calm} labelled="always" />
      {:else}
        <p class="text-body-sm text-muted-foreground">{facts.cells.note ?? "No reading"}</p>
      {/each}
      {#if notes.length}<div class="space-y-1 text-body-sm text-muted-foreground">{#each notes as note (note)}<p data-testid={note === facts.readNote ? "server-read" : undefined}>{note}</p>{/each}</div>{/if}
    </section>

    <Facts label={`Facts about ${name}`} class="border-y">
      <Fact label="Now" testId="account-usage-detail">
        <span>{usage?.label ?? "Idle"}</span>
        {#if hostIds.length || runner}
          <span class="block text-body-sm" data-testid="account-sessions">
            {#if hostIds.length && usage?.kind !== "active"}<span class="text-muted-foreground">{facts.row.sessions} {facts.row.sessions === 1 ? "session" : "sessions"} on</span>{" "}{/if}{#each hostIds as id, i (id)}{i ? ", " : ""}<a class="link" href={resolve(`hosts/${id}`)}>{hostNames.get(id) ?? "Unknown host"}</a>{/each}{#if runner}{hostIds.length ? ", " : ""}Runner task{/if}
          </span>
        {/if}
        {#if drain}<span class="flex flex-wrap gap-x-4 text-body-sm">{#each drain.facts as item (item.key)}{@render part(item)}{/each}</span>
        {:else if usage}<span class="flex flex-wrap gap-x-4 text-body-sm">{#each usage.times as time (time.label)}{@render part({ key: time.label, label: time.label, at: time.at })}{/each}</span>{/if}
        {#if usageNote}<p class="text-body-sm text-muted-foreground">{usageNote}</p>{/if}
      </Fact>
      {#if mark || (facts.stale && account.usage.fetched_at)}
        <Fact label={mark ? "Pace" : "Reading"} testId="pace-mark">{#if mark}{mark}{:else}<Timestamp value={account.usage.fetched_at} compact />{/if}</Fact>
      {/if}
      {#if monthly.length}<Fact label="Monthly">{#each monthly as window, i (window.kind)}{i ? " · " : ""}{window.kind === "month_total" ? "Total" : "Code"} <span class="tabular-nums">{window.used_percent}%</span>{/each}</Fact>{/if}
      {#if early}
        <Fact label="Reset early" testId="account-early-reset">
          {#each early.windows as window (window.window)}<span class="block">{window.window} <span class="tabular-nums">{window.change}</span>{#if window.early}<span class="text-muted-foreground">, {window.early}</span>{/if}</span>{/each}
          <span class="text-body-sm text-muted-foreground">Seen <Timestamp value={early.detectedAt} compact /></span>
        </Fact>
      {/if}
      {#if ended}<Fact label="Last drain">{ended.text.replace(/^Drain ended: /, "Ended: ")}{#if ended.at}<span class="text-body-sm text-muted-foreground">{" "}<Timestamp value={ended.at} compact /></span>{/if}</Fact>{/if}
      {#if reserve}<Fact label="Reserve">{reserve}% for your own use{#if reserveReleasing(account)}<span class="block text-body-sm text-muted-foreground">Of {configuredReserve(account)}%, released step by step before the weekly reset</span>{/if}</Fact>{/if}
      {#if !facts.problem}
        <Fact label="Sign-in" testId="account-login-detail">
          <span>{facts.status.label}</span>
          {#if signInTimes.length || refreshing}
            <span class="flex flex-wrap gap-x-4 text-body-sm">
              {#each signInTimes as time (time.label)}{@render part({ key: time.label, label: time.label, at: time.at })}{/each}
              {#if refreshing}{@render part({ key: "refresh", label: "Credential refresh", value: refreshing })}{/if}
            </span>
          {/if}
          {#if facts.status.label !== "OK"}<p class="text-body-sm text-muted-foreground">{facts.status.detail}</p>{/if}
        </Fact>
      {/if}
      {#if proof && !facts.status.signIn}
        <Fact label="Switch target" testId="account-proof">{#if proof.proven}Yes, proven{:else}Not now<p class="text-body-sm text-muted-foreground">{proof.text}</p>{/if}</Fact>
      {/if}
      {#if account.identity_known === false}<Fact label="Identity">Unknown<p class="text-body-sm text-muted-foreground">Replace credentials once, so later sign-ins are matched to this account.</p></Fact>{/if}
      {#if account.engine === "claude"}
        <Fact label="Mythos access" testId="account-cvp">
          {account.cvp_verified ? "Yes, CVP-verified" : "No"}
          {#if account.cvp_detection}<span class="block text-body-sm text-muted-foreground">From Anthropic's model list, <Timestamp value={account.cvp_detection.checked_at} compact /></span>
          {:else if account.cvp_verified}<span class="block text-body-sm text-muted-foreground">Set by an operator</span>{/if}
        </Fact>
      {/if}
    </Facts>

    {#if account.engine === "claude"}
      <section class="space-y-2">
        <h3 class="text-h3">Banked resets</h3>
        <BankedResets {account} accountName={name} />
      </section>
    {/if}

    <MoreOptions label="Tokens" summary={account.access_expires_at ? undefined : "Access expiry not reported"} testId="account-tokens">
      <Facts class="!mt-0">
        <Fact label="Access token">{#if account.access_expires_at}{past(account.access_expires_at) ? "Expired" : "Expires"} <Timestamp value={account.access_expires_at} compact />{:else}Expiry not reported{/if}</Fact>
        {#if account.refresh_expires_at}<Fact label="Refresh token">{past(account.refresh_expires_at) ? "Expired" : "Expires"} <Timestamp value={account.refresh_expires_at} compact /></Fact>{/if}
        {#if account.last_refresh}<Fact label="Refreshed"><Timestamp value={account.last_refresh} compact /></Fact>{/if}
      </Facts>
    </MoreOptions>
  </Sheet.Content>
</Sheet.Root>
