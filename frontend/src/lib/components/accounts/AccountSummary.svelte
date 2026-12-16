<script lang="ts">
  /**
   * The engine's summary above its account table, as a row of key figures (operator decision
   * 2026-12-16: numbers, not sentences): sign-ins, average usage, the next reset, drains, then the
   * engine's credential check (`extra`). Each figure is a short value with a small label; the account
   * it belongs to sits on the line under it, and the finer print of a normal value (who is least used,
   * the reset order, how the average is counted) is the label's tooltip. Colour is spent only on what
   * needs the operator: a sign-in that needs attention (danger), a resting sign-in whose renewal failed
   * ("N not usable as switch targets", warning: Verify proves it) or no account with room left
   * (warning); those words stay visible. A sign-in that is only not checked yet heals by itself and
   * stays in the plain "N of M OK". An unmeasured account is never counted as 0 % (INT-6).
   */
  import { FigureRow, Figure } from "#lib/components/page/index.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { untilCompact } from "./accounts-verdict";
  import {
    displayName, loginHealthOf, notSwitchTargetsText, poolScore, poolDetailText, poolResetOrderText, poolResets, scoreText, unreadText, type EnginePool,
  } from "./account-state";

  import type { Snippet } from "svelte";

  /** `extra`: further figures of the same row (the engine's credential check, D-9). */
  let { pool, extra }: { pool: EnginePool; extra?: Snippet } = $props();

  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => { now = Date.now(); }, 60_000);
    return () => clearInterval(timer);
  });

  const total = $derived(pool.accounts.length);
  const ok = $derived(pool.accounts.filter((account) => account.state !== "removing" && loginHealthOf(account) === "ok").length);
  const login = $derived.by(() => {
    const value = total === 1 ? (ok ? "OK" : "Not proven") : `${ok} of ${total} OK`;
    if (pool.attention.length)
      return { tone: "danger" as const, value: `${pool.attention.length} ${pool.attention.length === 1 ? "needs" : "need"} you`, sub: pool.attention.map(displayName).join(", "), subTone: "danger" as const };
    // Only a sign-in whose renewal by the server failed warns (2026-12-15): no switch target until Verify proves it.
    if (pool.unchecked.length)
      return { tone: "default" as const, value, sub: `${notSwitchTargetsText(pool.unchecked.length)}: ${pool.unchecked.map(displayName).join(", ")}`, subTone: "warning" as const };
    return { tone: "default" as const, value, sub: "", subTone: "muted" as const };
  });

  const usage = $derived.by(() => {
    if (!pool.usable.length) return { label: "Usage", value: "No usable account", sub: "", tone: "danger" as const, subTone: "muted" as const };
    const single = pool.usable.length === 1;
    const weekly = pool.avgWeekly !== null;
    const avg = weekly ? pool.avgWeekly : pool.avgShort;
    // The average is over the usable accounts only, so say over how many when that is not all of them.
    const label = `${weekly ? "Weekly" : "5-hour"}${single ? "" : " avg"}`;
    const over = !single && pool.usable.length < pool.accounts.length ? `of ${pool.usable.length} usable` : "";
    const unread = pool.unread.map((account) => `${displayName(account)}: ${unreadText(account)}`).join(" · ");
    if (avg === null) return { label: "Usage", value: "—", sub: "No reading yet", tone: "muted" as const, subTone: "muted" as const };
    // The one state that matters: nothing left to move sessions to.
    if (!pool.headroom.length) return { label, value: "No account has room", sub: `${avg}% ${over}`.trim(), tone: "warning" as const, subTone: "muted" as const };
    return { label, value: `${avg}%`, sub: [over, unread].filter(Boolean).join(" · "), tone: "default" as const, subTone: "muted" as const };
  });
  // Who is least used: the tooltip's lead, among accounts with a current reading only.
  const leastUsed = $derived.by(() => {
    if (pool.usable.length < 2 || !pool.best) return "";
    const read = pool.usable.filter((account) => loginHealthOf(account) === "ok" && poolScore(account) !== null).length;
    return read > 1 || !pool.unread.length ? `Least used: ${displayName(pool.best)} ${scoreText(pool.best)}.` : "";
  });

  // Every enabled account's reset, also one waiting for a sign-in: the table shows them all.
  const enabled = $derived({ usable: pool.accounts.filter((account) => account.state === "enabled") });
  const resets = $derived(poolResets(enabled, now));
  const nextLong = $derived(resets.find((reset) => reset.window !== "short") ?? null);
  const nextShort = $derived(resets.find((reset) => reset.window === "short") ?? null);
  const next = $derived(nextLong ?? nextShort);
  const nextLabel = $derived(nextLong ? (nextLong.window === "period" ? "Next billing period" : "Next weekly reset") : "Next 5-hour reset");
  const usageTip = $derived([leastUsed, poolDetailText(pool)].filter(Boolean).join(" "));
  const resetTip = $derived([
    nextLong && nextShort ? `5-hour: ${displayName(nextShort.account)} in ${nextShort.in}.` : "",
    poolResetOrderText(enabled, now),
  ].filter(Boolean).join(" "));
</script>

{#snippet usageTipText()}<p class="max-w-sm">{usageTip}</p>{/snippet}
{#snippet resetTipText()}<p class="max-w-sm">{resetTip}</p>{/snippet}

<FigureRow label="Summary" testId="account-summary">
  <Figure label={total === 1 ? "Sign-in" : "Sign-ins"} value={login.value} tone={login.tone} sub={login.sub} subTone={login.subTone} testId="summary-logins" />
  <Figure label={usage.label} value={usage.value} tone={usage.tone} sub={usage.sub} subTone={usage.subTone} testId="summary-usage" tip={usageTip ? usageTipText : undefined} tipLabel="How usage is counted" />
  {#if next}
    <Figure label={nextLabel} sub={displayName(next.account)} testId="pool-next-reset" tip={resetTip ? resetTipText : undefined} tipLabel="Reset order">
      <time datetime={next.at} title={formatDateTime(next.at)}>{untilCompact(Date.parse(next.at), now)}</time>
    </Figure>
  {/if}
  {#if pool.draining.length}
    <Figure label="Draining" value={pool.draining.map(displayName).join(", ")} testId="summary-drain" />
  {/if}
  {@render extra?.()}
</FigureRow>
