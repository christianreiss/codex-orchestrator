<script lang="ts">
  /**
   * The expanded detail of an account row: one line per subject with a fixed label column, each value
   * a state word followed by short facts (a muted lead-in and a figure or time), never a paragraph.
   * A normal state needs no sentence: its explanation is the tooltip of the row's own cell. A state
   * that is not the normal one (a login problem, a cooldown, a drain that cannot pull) keeps its one
   * sentence visible under the facts, because an active problem is never tooltip-only (NAV-3, ACC-1).
   * Order: Login, Now (with where its sessions run), the exceptions, Banked resets (Claude), then the
   * plain facts Plan and Tokens.
   */
  import { resolve } from "$app/paths";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import type { ProviderAccount } from "#lib/api/accounts.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { cn } from "#lib/utils/cn.ts";
  import BankedResets from "./BankedResets.svelte";
  import { drainEndedNote, drainFacts, earlyResetFacts, proofLine, sessionsText, type DetailFact, type RowStatus } from "./account-state";

  type Props = {
    account: ProviderAccount;
    /** The name shown for the account, for accessible names. */
    name: string;
    /** The provider e-mail under the name, when known. */
    email: string | null;
    row: RowStatus;
    hostNames: ReadonlyMap<number, string>;
    /** The server's pace mark for the account ("On linear pace"), or null. */
    mark: string | null;
    /** The usage reading is not current. */
    stale: boolean;
    nearQuotaNote: string;
    readNote: string | null;
    emulatedNote: string | null;
  };
  let { account, name, email, row, hostNames, mark, stale, nearQuotaNote, readNote, emulatedNote }: Props = $props();

  const status = $derived(row.login);
  const usage = $derived(row.usage);
  const ok = $derived(status.label === "OK");
  const proof = $derived(proofLine(account));
  // The login's times without the access token: that sits in the Tokens line.
  const loginTimes = $derived(status.times.filter((time) => !time.label.startsWith("Access token")));
  const refreshing = $derived(account.refresh_state && !["idle", "login_required"].includes(account.refresh_state) ? account.refresh_state.replaceAll("_", " ") : "");
  const drain = $derived(drainFacts(account));
  const ended = $derived(drainEndedNote(account));
  const early = $derived(earlyResetFacts(account));
  const where = $derived(sessionsText(account, hostNames));
  // The one sentence of a state that is not the normal one; where the sessions run is its own line.
  const usageNote = $derived.by(() => {
    if (drain) return drain.note;
    if (usage?.kind === "cooldown" || usage?.kind === "at_limit") return where ? usage.detail.replace(` ${where}.`, "") : usage.detail;
    return !usage && nearQuotaNote ? nearQuotaNote : null;
  });
  const usageFacts = $derived<DetailFact[]>(drain ? drain.facts : usage ? usage.times.map((time) => ({ key: time.label, label: time.label, at: time.at })) : []);
  const hostIds = $derived([...new Set(account.sessions.map((s) => s.host_id))].filter((id) => id !== 0));
  const runner = $derived(account.sessions.some((s) => s.host_id === 0));
  const monthly = $derived(
    account.engine === "kimi" ? (account.usage.windows ?? []).filter((window) => window.kind === "month_total" || window.kind === "month_code") : [],
  );
  const now = Date.now();
  const past = (iso: string) => Date.parse(iso) <= now;
  const tone = { success: "", neutral: "", warning: "text-warning", danger: "text-destructive" } as const;

  const line = "grid min-w-0 gap-x-4 gap-y-0.5 sm:grid-cols-[9rem_minmax(0,1fr)]";
  const term = "text-muted-foreground";
  const facts = "flex flex-wrap items-baseline gap-x-6 gap-y-0.5";
  const state = "font-medium sm:min-w-28";
  const sentence = "mt-0.5 max-w-prose";
</script>

{#snippet fact(item: DetailFact)}
  <span>{#if item.label}<span class="text-muted-foreground">{item.label}</span>{" "}{/if}{#if item.at}<Timestamp value={item.at} compact />{:else}<span class="tabular-nums">{item.value}</span>{/if}</span>
{/snippet}

<dl class="grid gap-y-3 whitespace-normal text-body-sm sm:pl-6">
  <div class={line}>
    <dt class={term}>Sign-in</dt>
    <dd class="min-w-0" data-testid="account-login-detail">
      <div class={facts}>
        <span class={cn(state, tone[status.tone])}>{status.label}</span>
        {#if proof?.proven}
          <span><span class="text-muted-foreground">Switch target</span> Proven</span>
        {:else if proof && !status.signIn}
          <span data-testid="account-proof">
            <span class="text-muted-foreground">Switch target</span>
            <InfoTip label={`Switch target: not proven (${name})`}>
              Not proven
              {#snippet content()}<p class="whitespace-normal">{proof.text}</p>{/snippet}
            </InfoTip>
          </span>
        {/if}
        {#each loginTimes as time (time.label)}{@render fact({ key: time.label, label: time.label, at: time.at })}{/each}
        {#if refreshing}{@render fact({ key: "refresh", label: "Credential refresh", value: refreshing })}{/if}
      </div>
      {#if !ok}<p class={sentence}>{status.detail}</p>{/if}
    </dd>
  </div>
  <div class={line}>
    <dt class={term}>Now</dt>
    <dd class="min-w-0" data-testid="account-usage-detail">
      <div class={facts}>
        <span class={cn(state, !usage && "font-normal text-muted-foreground")}>{usage?.label ?? "Idle"}</span>
        {#each usageFacts as item (item.key)}{@render fact(item)}{/each}
        {#if mark}
          <span data-testid="pace-mark">{mark}</span>
        {:else if stale}
          <span><span class="text-muted-foreground">Reading taken</span> <Timestamp value={account.usage.fetched_at} compact fallback="at an unknown time" /></span>
        {/if}
        {#if row.sessions > 0 && (hostIds.length || runner)}
          <span class="inline-flex flex-wrap gap-x-3" data-testid="account-sessions">
            <span class="text-muted-foreground"><span class="tabular-nums text-foreground">{row.sessions}</span>{row.sessions === 1 ? " session" : " sessions"} on</span>
            {#each hostIds as id (id)}<a class="text-primary underline-offset-2 hover:underline" href={resolve(`hosts/${id}`)}>{hostNames.get(id) ?? "Unknown host"}</a>{/each}
            {#if runner}<span>Runner task</span>{/if}
          </span>
        {/if}
      </div>
      {#if usageNote}<p class={sentence}>{usageNote}</p>{/if}
    </dd>
  </div>
  {#if early}
    <div class={line}>
      <dt class={term}>Reset early</dt>
      <dd class={facts} data-testid="account-early-reset">
        {#each early.windows as window (window.window)}
          <span><span class="text-muted-foreground">{window.window}</span> <span class="tabular-nums">{window.change}</span>{#if window.early}<span class="text-muted-foreground">, {window.early}</span>{/if}</span>
        {/each}
        {@render fact({ key: "seen", label: "Seen", at: early.detectedAt })}
      </dd>
    </div>
  {/if}
  {#if ended}
    <div class={line}>
      <dt class={term}>Drain</dt>
      <dd class={facts}>
        <span>{ended.text.replace(/^Drain ended: /, "Ended: ")}</span>
        {#if ended.at}<Timestamp value={ended.at} compact />{/if}
      </dd>
    </div>
  {/if}
  {#if account.identity_known === false || !email}
    <div class={line}>
      <dt class={term}>Identity</dt>
      <dd class="max-w-prose">{#if account.identity_known === false}Unknown: a later sign-in cannot be matched to this account automatically. Use Replace credentials to record it.{:else}E-mail not known yet; recorded at the next sign-in upload.{/if}</dd>
    </div>
  {/if}
  {#if readNote}
    <div class={line}>
      <dt class={term}>Server read</dt>
      <dd class="max-w-prose" data-testid="server-read">{readNote}</dd>
    </div>
  {/if}
  {#if emulatedNote}
    <div class={line}>
      <dt class={term}>Emulated quota</dt>
      <dd class="max-w-prose">{emulatedNote}</dd>
    </div>
  {/if}
  {#if monthly.length}
    <div class={line}>
      <dt class={term}>Monthly</dt>
      <dd class={facts}>
        {#each monthly as window (window.kind)}{@render fact({ key: window.kind, label: window.kind === "month_total" ? "Total" : "Code", value: `${window.used_percent}%` })}{/each}
      </dd>
    </div>
  {/if}
  {#if account.engine === "claude"}
    <div class={line}>
      <dt class={term}>Banked resets</dt>
      <dd class="min-w-0"><BankedResets {account} accountName={name} /></dd>
    </div>
  {/if}
  {#if account.plan?.name || account.quota_policy?.unlimited}
    <div class={line}>
      <dt class={term}>Plan</dt>
      <dd class={facts}>
        {#if account.plan?.name}<span>{account.plan.name}</span>{/if}
        {#if account.quota_policy?.unlimited}<span>PayG / unlimited</span>{/if}
      </dd>
    </div>
  {/if}
  {#if account.engine === "claude"}
    <div class={line}>
      <dt class={term}>Mythos</dt>
      <dd class={facts} data-testid="account-cvp">
        <span>{account.cvp_verified ? "CVP-verified: serves the Mythos models" : "Not CVP-verified"}</span>
        {#if account.cvp_detection}
          <span class="text-muted-foreground">from Anthropic's model list, <Timestamp value={account.cvp_detection.checked_at} /></span>
        {:else}
          <span class="text-muted-foreground">set by an operator (no model-list reading for this sign-in yet)</span>
        {/if}
      </dd>
    </div>
  {/if}
  <div class={line}>
    <dt class={term}>Tokens</dt>
    <dd class={facts} data-testid="account-tokens">
      {#if account.access_expires_at}
        {@render fact({ key: "access", label: past(account.access_expires_at) ? "Access expired" : "Access expires", at: account.access_expires_at })}
      {:else}
        <span class="text-muted-foreground">Access expiry not reported</span>
      {/if}
      {#if account.refresh_expires_at}{@render fact({ key: "refresh", label: past(account.refresh_expires_at) ? "Refresh expired" : "Refresh expires", at: account.refresh_expires_at })}{/if}
      {#if account.last_refresh}{@render fact({ key: "refreshed", label: "Refreshed", at: account.last_refresh })}{/if}
    </dd>
  </div>
</dl>
