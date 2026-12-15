<script lang="ts">
  /**
   * Quota by engine: one row per switched-on engine, the pool the way Accounts judges it. Logins
   * (a badge only for a problem), the 5-hour and the long window as the mean of the usable accounts
   * that report them (an unmeasured account is never 0 %), the next reset with the account that gets
   * its quota back first, and the server's pace verdict. Bars stay `primary` and "Near quota" stays
   * muted unless the operator has to act before the reset: no account has room left, or the forecast
   * runs out before the reset (`quotaWarns`, contract rule `quota_colour`). Each row links to its
   * engine's tab on Accounts, where every account is listed.
   *
   * Pace is its own query: its failure never blanks usage, and an engine the server does not pace
   * shows a dash. A polite region announces only a verdict change.
   */
  import { untrack } from "svelte";
  import { resolve } from "$app/paths";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { DataTable, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { ENGINE_META, engineLabel, type Engine } from "#lib/constants/engines.ts";
  import { paceQuery, type PaceVerdict, type ProviderAccount } from "#lib/api/accounts.ts";
  import { accessDenied, loadFailure } from "#lib/api/access-denied.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { periodElapsedPercent } from "#lib/utils/format.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { enginePools, poolAtLimit, type EnginePool } from "#lib/components/accounts/account-state.ts";
  import { quotaWords } from "#lib/verdict/quota.ts";
  import { InfoIcon } from "#lib/verdict/tone-icons.ts";
  import { VERDICTS, paceEngines, verdictAnnouncement } from "#lib/components/accounts/pace.ts";
  import UsageMeter from "./UsageMeter.svelte";
  import {
    coverageText, engineLogins, engineNextReset, engineReading, engineSessions, engineWindows, extraWindowsText, noUsageText, paceDetail,
    type EngineWindow,
  } from "./overview";

  type Props = {
    accounts: ProviderAccount[] | undefined;
    loading?: boolean;
    error?: string | Error | null;
    onRetry?: () => void;
  };
  let { accounts, loading = false, error = null, onRetry }: Props = $props();
  const fleet = useFleetEngines();
  const pace = paceQuery();

  type Row = { engine: Engine; pool: EnginePool | null };
  const rows = $derived.by<Row[] | undefined>(() => {
    if (!accounts) return undefined;
    const pools = enginePools(accounts.filter((account) => $fleet.isEnabled(account.engine)));
    // A switched-on engine without accounts is a row too, once the fleet's engines are known.
    const engines = $fleet.known ? $fleet.enabled : pools.map((pool) => pool.engine);
    return engines.map((engine) => ({ engine, pool: pools.find((pool) => pool.engine === engine) ?? null }));
  });

  const paced = $derived(new Map(paceEngines(pace.data, $fleet.enabled).map((p) => [p.engine, p])));
  const paceStale = $derived(pace.isError && Boolean(pace.data));
  const paceComputed = $derived([...paced.values()].map((p) => p.computed_at).filter(Boolean).sort()[0] ?? null);

  let announced: Map<string, PaceVerdict> | null = null;
  let announcement = $state("");
  $effect(() => {
    const list = [...paced.values()];
    if (!pace.data) return;
    untrack(() => {
      const text = verdictAnnouncement(announced, list, engineLabel);
      if (text) announcement = text;
      announced = new Map([...(announced ?? []), ...list.map((p) => [p.engine, p.verdict] as const)]);
    });
  });

  // Colour by consequence (C1, D-17): Too hot runs dry within 24 h or before the next weekly reset,
  // so the operator has to act; Tight (a dry span after a refill) and quota that expires unused are
  // information and read in ink.
  const VERDICT_TONE: Record<PaceVerdict, string> = {
    hot: "text-warning",
    tight: "text-foreground",
    room: "text-foreground",
    on_course: "text-foreground",
    unknown: "text-muted-foreground",
  };
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const elapsed = (window: EngineWindow) => window.elapsed;
</script>

<p class="sr-only" aria-live="polite" aria-atomic="true">{announcement}</p>

<!-- Every engine suspended is the page's own state: this table is not mounted then. -->
<DataTable
  reflow="xl"
  sticky={false}
  items={rows}
  {loading}
  {error}
  {onRetry}
  key={(row) => row.engine}
  caption="Quota by engine"
  emptyTitle="No accounts for switched-on engines"
  emptyDescription="Add an account for a switched-on engine in Accounts."
>
  {#snippet emptyAction()}<Button variant="outline" href={resolve("accounts")}>Go to Accounts</Button>{/snippet}
  {#snippet head()}
    <Table.Head>Engine</Table.Head>
    <Table.Head>Sign-in</Table.Head>
    <Table.Head class="w-52">5-hour</Table.Head>
    <Table.Head class="w-52">Weekly</Table.Head>
    <Table.Head>Next reset</Table.Head>
    <Table.Head>Pace</Table.Head>
  {/snippet}
  {#snippet row(entry)}
    {@render engineRow(entry)}
  {/snippet}
</DataTable>

{#if pace.isError && !pace.data && !(accessDenied(error) && accessDenied(pace.error))}
  <div class="mt-2">
    <StateBlock state="error" cause={pace.error} message={String(loadFailure(pace.error, "Could not load quota pace") ?? "Could not load quota pace")} onRetry={() => pace.refetch()} />
  </div>
{:else if paceStale}
  <!-- The last result stays on screen and the next refresh repairs it: polite and muted, not an alert (C1, C-8). -->
  <p class="mt-2 flex flex-wrap items-center gap-2 text-body-sm text-muted-foreground" role="status" data-testid="pace-stale">
    <InfoIcon class="h-4 w-4 shrink-0" aria-hidden="true" data-glyph="info" />
    Could not refresh quota pace, showing the last result.
    <Button size="sm" variant="outline" onclick={() => pace.refetch()} disabled={pace.isFetching}>Retry quota pace</Button>
  </p>
{/if}
{#if rows?.length}
  <p class="mt-2 text-caption text-muted-foreground" data-testid="quota-scope">
    Bars are the average of each engine's usable accounts as they last reported; the line marks how far the window has run.
    {#if paceComputed}Pace computed <Timestamp value={paceComputed} live />.{/if}
  </p>
{/if}

{#snippet bar(engine: Engine, window: EngineWindow | null, column: string, calm: boolean, extra: string, fallback: string)}
  {#if window}
    {@const word = window.short !== column ? window.short : ""}
    {@const coverage = coverageText(window)}
    <span class="whitespace-nowrap text-caption text-muted-foreground xl:hidden">{window.short}</span>
    <UsageMeter inline ariaLabel={`${engineLabel(engine)} ${window.short}`} usedPercent={window.value} valueLabel={`${Math.round(window.value)}%`} ariaValueText={`${Math.round(window.value)}% used`} elapsedPercent={elapsed(window)} tone={calm ? "calm" : "level"} valueClass="w-10" />
    {#if word || coverage}
      <!-- A window other than the column's own word (Grok's billing period) is named; on a phone the label above names it. -->
      <p class="mt-0.5 text-caption text-muted-foreground">{#if word}<span class="max-xl:hidden">{word}{#if coverage}{" · "}{/if}</span>{/if}{coverage}</p>
    {/if}
    <!-- Windows beyond the two bars (Kimi Code's two monthly ones) are one caption, so the row keeps its height. -->
    {#if extra}<p class="text-caption text-muted-foreground" data-testid="extra-windows">{extra}</p>{/if}
  {:else if fallback === "—"}
    <span class="text-body-sm text-muted-foreground max-xl:hidden" aria-label="No reading">—</span>
  {:else}
    <span class="text-body-sm text-muted-foreground">{fallback}</span>
  {/if}
{/snippet}

{#snippet engineRow(entry: Row)}
  {@const meta = ENGINE_META[entry.engine]}
  {@const pool = entry.pool}
  <!-- No account, no pace: a verdict about an empty pool says nothing (review 2, P2-7). -->
  {@const p = pool ? paced.get(entry.engine) : undefined}
  <!-- Below 1280 px six columns do not fit beside the sidebar: the row is a block of two columns
       (engine | sign-ins, the two bars, next reset | pace); on a phone only the bars share a line. -->
  <!-- A size container below 1280 px: in a row narrower than 18rem (a phone at 200 % text) the bars stack
       instead of breaking "5-hour" and "Weekly" (C-9). rem scales with the text size here. -->
  <Table.Row data-testid="engine-quota" data-engine={entry.engine} class="max-xl:!grid max-xl:@container max-xl:grid-cols-2 max-xl:gap-x-4">
    <Table.Cell class="align-top max-sm:col-span-2">
      <a href={resolve(`accounts?engine=${entry.engine}`)} class="inline-flex items-center gap-2 font-medium hover:underline">
        <span class={cn("h-2 w-2 shrink-0 rounded-full", meta.color)} aria-hidden="true"></span>{meta.label}
      </a>
      <p class="mt-0.5 text-body-sm text-muted-foreground xl:whitespace-nowrap" data-testid="engine-accounts">
        {#if pool}{plural(pool.accounts.length, "account", "accounts")}{#if engineSessions(pool) > 0}{" · "}{plural(engineSessions(pool), "session", "sessions")}{/if}{:else}No account{/if}
      </p>
    </Table.Cell>
    <Table.Cell class="align-top max-sm:col-span-2" data-testid="engine-logins">
      {#if pool}
        {@const logins = engineLogins(pool)}
        <span class="text-caption text-muted-foreground xl:hidden">Sign-in: </span>
        {#if logins.problem && logins.href}
          <a href={resolve(logins.href)} class="rounded-md focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" data-testid="engine-logins-link"><Badge variant={logins.tone === "danger" ? "danger" : "warning"} class="whitespace-nowrap hover:underline">{logins.text}</Badge></a>
        {:else if logins.problem}
          <Badge variant={logins.tone === "danger" ? "danger" : "warning"} class="whitespace-nowrap">{logins.text}</Badge>
        {:else}
          <span class="whitespace-nowrap text-body">{logins.text}</span>
        {/if}
      {:else}
        <a href={resolve(`accounts?engine=${entry.engine}`)} class="whitespace-nowrap text-body-sm text-primary underline-offset-2 hover:underline">Add an account<span class="sr-only"> for {meta.label}</span></a>
      {/if}
    </Table.Cell>
    {#if pool}
      {@const windows = engineWindows(pool, periodElapsedPercent)}
      {@const reading = engineReading(pool)}
      <!-- Colour by consequence (quotaWarns): only an engine that runs out before the reset, or has no room at all, warns. -->
      {@const quota = quotaWords({ verdict: p?.verdict ?? null, noRoom: pool.nearQuota, atLimit: poolAtLimit(pool), pooled: pool.pooled })}
      {@const calm = !quota?.warns}
      {@const none = !windows.short && !windows.long ? noUsageText(pool) : "—"}
      <!-- Phone: an engine with only a long window (Grok) starts it in the first slot instead of leaving a gap. -->
      <Table.Cell class={cn("align-top @max-[18rem]:col-span-2", !windows.short && windows.long && "max-sm:!hidden")} data-testid="engine-short">
        {@render bar(entry.engine, windows.short, "5-hour", calm, "", windows.long ? "—" : none)}
      </Table.Cell>
      <Table.Cell class="align-top @max-[18rem]:col-span-2" data-testid="engine-long">
        {@render bar(entry.engine, windows.long, "Weekly", calm, extraWindowsText(windows.extra), "—")}
        {#if quota && (windows.long || windows.short)}
          <p class={cn("text-caption", quota.warns ? "font-medium text-warning" : "text-muted-foreground")} data-testid="engine-quota-words" data-warns={quota.warns}>{quota.text}</p>
        {/if}
        {#if reading.stale && reading.oldest}
          <p class="text-caption text-muted-foreground" data-testid="engine-stale">Last known, read <Timestamp value={reading.oldest} compact /></p>
        {/if}
      </Table.Cell>
      <Table.Cell class="align-top max-sm:col-span-2" data-testid="engine-reset">
        {@const reset = engineNextReset(pool, windows)}
        {#if reset}
          <span class="text-caption text-muted-foreground xl:hidden">Next reset: </span>
          <Timestamp value={reset.at} compact class="text-body" />
          <p class="mt-0.5 text-caption text-muted-foreground" data-testid="reset-account">{[reset.window === "5-hour" ? "5-hour window" : "", reset.account ?? ""].filter(Boolean).join(": ") || `${reset.window} window`}</p>
        {:else}
          <span class="text-body-sm text-muted-foreground max-xl:hidden" aria-label="No reset time known">—</span>
        {/if}
      </Table.Cell>
    {:else}
      <Table.Cell class="align-top max-xl:!hidden"><span class="text-muted-foreground" aria-label="No reading">—</span></Table.Cell>
      <Table.Cell class="align-top max-xl:!hidden"><span class="text-muted-foreground" aria-label="No reading">—</span></Table.Cell>
      <Table.Cell class="align-top max-xl:!hidden"><span class="text-muted-foreground" aria-label="No reset time known">—</span></Table.Cell>
    {/if}
    <Table.Cell class="align-top max-sm:col-span-2" data-testid="engine-pace">
      {#if p}
        {@const verdict = VERDICTS[p.verdict] ?? VERDICTS.unknown}
        {@const detail = paceDetail(p, verdict.label, pool?.nearQuota ?? false)}
        <span class="text-caption text-muted-foreground xl:hidden">Pace: </span>
        <a href={resolve(`accounts?engine=${entry.engine}#pace-${entry.engine}`)} class={cn("text-body font-medium underline-offset-2 hover:underline", VERDICT_TONE[p.verdict] ?? VERDICT_TONE.unknown)}>{verdict.label}<span class="sr-only">, quota pace details for {meta.label} in Accounts</span></a>
        {#if detail}<p class="mt-0.5 text-caption text-muted-foreground">{detail}</p>{/if}
        <!-- Too hot carries its action (D-17). -->
        {#if p.verdict === "hot" && p.text.action}<p class="mt-0.5 text-caption text-foreground" data-testid="engine-pace-action">{p.text.action}</p>{/if}
        <!-- A full bar beside "On course" is no contradiction when the window resets first: say so, once (FR-14, C-4). -->
        {#if pool?.nearQuota && (p.verdict === "on_course" || p.verdict === "room")}<p class="mt-0.5 text-caption text-muted-foreground" data-testid="pace-explains">Resets before it runs out</p>{/if}
      {:else if pace.isPending && pool}
        <Skeleton class="h-4 w-20" />
      {:else}
        <span class="text-body-sm text-muted-foreground max-xl:hidden" aria-label="No pace for this engine">—</span>
      {/if}
    </Table.Cell>
  </Table.Row>
{/snippet}
