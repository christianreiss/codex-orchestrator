<script lang="ts">
  /**
   * The engine tab's summary above its account table (replaces the group header row on Accounts):
   * logins, usage, the next resets and drains, as label/value pairs on one status line (VIS-5: no
   * tiles, no card, no rules); banked resets are in the table's own column. Each value is one short
   * phrase; a grey aside in brackets names the account. Colour is spent only on what needs the operator: a login
   * that needs attention (danger), a resting login whose access token expired ("N not usable as switch
   * targets", warning: Verify proves it) or no account with room left (warning). A login that is only not
   * checked yet heals by itself and stays in the plain "N of M OK".
   * The pool's finer print (coverage, the full reset order, who least-used leaves out) sits in the
   * Usage label's tooltip. An unmeasured account is never counted as 0 % (INT-6).
   */
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { cn } from "#lib/utils/cn.ts";
  import {
    displayName, loginHealthOf, notSwitchTargetsText, poolScore, poolDetailText, poolResetOrderText, poolResets, scoreText, unreadText, type EnginePool,
  } from "./account-state";

  import type { Snippet } from "svelte";

  /** `extra`: further items of the same line (the engine's credential check, D-9). */
  let { pool, extra }: { pool: EnginePool; extra?: Snippet } = $props();

  const total = $derived(pool.accounts.length);
  const ok = $derived(pool.accounts.filter((account) => account.state !== "removing" && loginHealthOf(account) === "ok").length);
  const login = $derived.by(() => {
    if (pool.attention.length)
      return { tone: "danger" as const, value: `${pool.attention.length} ${pool.attention.length === 1 ? "needs" : "need"} you`, sub: pool.attention.map(displayName).join(", ") };
    // Only a sign-in whose renewal by the server failed warns (2026-12-15): no switch target until Verify proves it.
    if (pool.unchecked.length)
      return { tone: "warning" as const, value: notSwitchTargetsText(pool.unchecked.length), sub: pool.unchecked.map(displayName).join(", ") };
    return { tone: "default" as const, value: total === 1 ? (ok ? "OK" : "Not proven") : `${ok} of ${total} OK`, sub: "" };
  });
  const usage = $derived.by(() => {
    if (!pool.usable.length) return { value: "No usable account", sub: "", tone: "danger" as const };
    const single = pool.usable.length === 1;
    // The average is over the usable accounts only, so say over how many when that is not all of them.
    const over = single ? "" : pool.usable.length < pool.accounts.length ? ` avg of ${pool.usable.length} usable` : " avg";
    const value =
      pool.avgWeekly !== null ? `Weekly ${pool.avgWeekly}%${over}`
        : pool.avgShort !== null ? `5-hour ${pool.avgShort}%${over}`
          : "No reading yet";
    // The one state that matters: nothing left to move sessions to.
    if (!pool.headroom.length && (pool.avgWeekly !== null || pool.avgShort !== null)) return { value: "No account has room", sub: value, tone: "warning" as const };
    const read = pool.usable.filter((account) => loginHealthOf(account) === "ok" && poolScore(account) !== null).length;
    const parts: string[] = [];
    if (!single && pool.best && (read > 1 || !pool.unread.length)) parts.push(`least used ${displayName(pool.best)} ${scoreText(pool.best)}`);
    for (const account of pool.unread) parts.push(`${displayName(account)}: ${unreadText(account)}`);
    return { value, sub: parts.join(" · "), tone: "default" as const };
  });
  // Every enabled account's reset, also one waiting for a sign-in: the table shows them all.
  const enabled = $derived({ usable: pool.accounts.filter((account) => account.state === "enabled") });
  const resets = $derived(poolResets(enabled));
  const nextLong = $derived(resets.find((reset) => reset.window !== "short") ?? null);
  const nextShort = $derived(resets.find((reset) => reset.window === "short") ?? null);
  const detail = $derived([poolDetailText(pool), poolResetOrderText(enabled)].filter(Boolean).join(" "));
  const tones = { default: "text-foreground", warning: "text-warning", danger: "text-destructive" } as const;
</script>

{#snippet when(at: string, text: string)}
  <time class="tabular-nums" datetime={at} title={formatDateTime(at)}>{text}</time>
{/snippet}

<!-- One status line, not a grid of boxes: grey label, the value, its grey aside; no rules around it. -->
<dl class="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-body-sm" data-testid="account-summary" aria-label="Summary">
  <div class="flex flex-wrap items-baseline gap-x-1.5" data-testid="summary-logins">
    <dt class="text-muted-foreground">Sign-in</dt>
    <dd class={cn("font-medium", tones[login.tone])}>{login.value}</dd>
    {#if login.sub}<dd class="text-muted-foreground">({login.sub})</dd>{/if}
  </div>
  <div class="flex flex-wrap items-baseline gap-x-1.5" data-testid="summary-usage">
    <dt class="text-muted-foreground">
      {#if detail}
        <InfoTip label="How usage is counted" class="min-h-0 underline decoration-dotted underline-offset-2 hover:text-foreground">
          Usage
          {#snippet content()}<p class="max-w-sm">{detail}</p>{/snippet}
        </InfoTip>
      {:else}Usage{/if}
    </dt>
    <dd class={cn("font-medium tabular-nums", tones[usage.tone])}>{usage.value}</dd>
    {#if usage.sub}<dd class="text-muted-foreground">({usage.sub})</dd>{/if}
  </div>
  {#if nextLong || nextShort}
    <div class="flex flex-wrap items-baseline gap-x-1.5" data-testid="pool-next-reset">
      <dt class="text-muted-foreground">Next {nextLong ? (nextLong.window === "period" ? "billing period" : "weekly reset") : "5-hour reset"}</dt>
      {#if nextLong}
        <dd class="font-medium">{displayName(nextLong.account)} in {@render when(nextLong.at, nextLong.in)}</dd>
        {#if nextShort}<dd class="text-muted-foreground">(5-hour: {displayName(nextShort.account)} in {@render when(nextShort.at, nextShort.in)})</dd>{/if}
      {:else if nextShort}
        <dd class="font-medium">{displayName(nextShort.account)} in {@render when(nextShort.at, nextShort.in)}</dd>
      {/if}
    </div>
  {/if}
  {#if pool.draining.length}
    <div class="flex flex-wrap items-baseline gap-x-1.5" data-testid="summary-drain">
      <dt class="text-muted-foreground">Draining</dt>
      <dd class="font-medium">{pool.draining.map(displayName).join(", ")}</dd>
    </div>
  {/if}
  {@render extra?.()}
</dl>
