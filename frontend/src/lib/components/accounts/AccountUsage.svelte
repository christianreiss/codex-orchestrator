<script lang="ts">
  /** Compact usage for one account: a thin bar and percent per window, with the reset as relative text. */
  import type { ProviderAccount } from "$lib/api/accounts";
  import { resetsIn } from "$lib/utils/format";
  import { accountQuotaRows } from "$lib/components/dashboard/account-usage";
  import { cn } from "$lib/utils/cn";
  import PaceMark from "./PaceMark.svelte";

  let { account }: { account: ProviderAccount } = $props();

  type Meter = { label: string; used: number | null; reset: string | null };
  const usage = $derived(account.usage);
  const emulated = $derived(account.quota_snapshot?.short?.source === 'emulated' ? account.quota_snapshot.short : null);
  const meters = $derived.by<Meter[]>(() => {
    if (account.engine === "kimi") return accountQuotaRows(account).map(row => ({ label: emulated && row.key === "five_hour" ? `Emulated ${Math.round((emulated.limit_seconds ?? 18000) / 3600)}h` : row.label, used: row.value, reset: row.reset }));
    if (account.engine === "grok") {
      const window = usage.current_window;
      return [...(emulated ? [{ label: `Emulated ${Math.round((emulated.limit_seconds ?? 18000) / 3600)}h`, used: Math.round(emulated.used_percent), reset: emulated.resets_at }] : []), ...(window ? [{ label: window.period === "monthly" ? "Monthly" : window.period === "weekly" ? "Weekly" : "Current period", used: window.used_percent, reset: window.resets_at }] : [])];
    }
    if (usage.supported === false) return [];
    return [
      { label: emulated ? `Emulated ${Math.round((emulated.limit_seconds ?? 18000) / 3600)}h` : "Short", used: emulated ? Math.round(emulated.used_percent) : usage.short_used_percent, reset: emulated?.resets_at ?? usage.short_resets_at },
      { label: "Weekly", used: usage.weekly_used_percent, reset: usage.weekly_resets_at },
    ];
  });
  const note = $derived.by(() => {
    if (account.engine === "grok" || account.engine === "kimi") return meters.length ? "" : usage.checked_at ? "Usage unavailable" : "Waiting for usage data";
    return usage.supported === false ? "Quota not reported by this provider" : "";
  });
  const tone = (used: number) => (used >= 95 ? "bg-destructive" : used >= 80 ? "bg-warning" : "bg-primary");
  function reset(value: string | null) {
    const when = resetsIn(value);
    if (when === "passed") return "reset passed";
    if (when) return `resets ${when}`;
    return (account.engine === "grok" || account.engine === "kimi") ? "Reset time unavailable" : "";
  }
</script>

{#if meters.length}
  <div role="group" aria-label={account.engine === "grok" ? `${account.label} Grok usage` : `${account.label} usage`}>
  <ul class="space-y-1">
    {#each meters as meter (meter.label)}
      <li class="flex items-center gap-2 text-caption">
        <span class="w-24 shrink-0 text-muted-foreground">{meter.label}</span>
        {#if meter.used === null}
          <span class="text-muted-foreground">Unknown</span>
        {:else}
          <div class="h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-muted" role="meter" aria-label="{meter.label} usage" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.max(0, meter.used))} aria-valuetext="{meter.used}%">
            <div class={cn("h-full rounded-full", tone(meter.used))} style="width: {Math.min(100, Math.max(0, meter.used))}%"></div>
          </div>
          <span class="w-9 shrink-0 text-right font-medium tabular-nums">{meter.used}%</span>
        {/if}
        {#if reset(meter.reset)}<time class="truncate text-muted-foreground" datetime={meter.reset ?? undefined} title={meter.reset ?? undefined}>{reset(meter.reset)}</time>{/if}
      </li>
    {/each}
  </ul>
  {#if usage.stale && account.engine !== "grok"}<p class="mt-0.5 text-caption text-muted-foreground">Last known reading</p>{/if}
  </div>
{:else}
  <span class="text-caption text-muted-foreground" role="group" aria-label={account.engine === "grok" ? `${account.label} Grok usage` : undefined}>{note}</span>
{/if}

{#if account.quota_snapshot?.emulation.enabled && !account.quota_policy?.unlimited && !emulated && typeof usage.short_used_percent !== "number"}
  <p class="text-caption text-muted-foreground">Emulated quota unavailable — waiting for reliable weekly observations</p>
{:else if emulated?.status === 'stale'}
  <p class="text-caption text-muted-foreground">Emulated quota stale — work allowed</p>
{/if}
<PaceMark engine={account.engine} accountId={account.id} />
