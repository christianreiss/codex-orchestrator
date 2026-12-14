<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    until: string | null | undefined;
    /** Words before the time inside the chip ("Open access · "), so the countdown never stands unlabelled. */
    label?: string;
    /** Muted words without a border or fill: open access closes by itself, so it is no chip (C1, C-6). */
    plain?: boolean;
    class?: string;
  };
  let { until, label, plain = false, class: className }: Props = $props();

  let now = $state(Date.now());
  let interval: ReturnType<typeof setInterval> | null = null;

  onMount(() => {
    interval = setInterval(() => {
      now = Date.now();
    }, 1000);
  });

  onDestroy(() => {
    if (interval) clearInterval(interval);
  });

  const targetTs = $derived(until ? Date.parse(until) : NaN);
  const remainingSec = $derived(
    Number.isNaN(targetTs) ? null : Math.max(0, Math.floor((targetTs - now) / 1000)),
  );
  const active = $derived(remainingSec !== null && remainingSec > 0);
  const display = $derived.by(() => {
    if (remainingSec === null) return "—";
    if (remainingSec <= 0) return "expired";
    const m = Math.floor(remainingSec / 60);
    const s = remainingSec % 60;
    if (m >= 60) {
      const h = Math.floor(m / 60);
      const mm = m % 60;
      return `${h}h ${mm}m`;
    }
    return `${m}m ${s.toString().padStart(2, "0")}s`;
  });
</script>

{#if active}
  <span
    class={cn(
      plain
        ? "inline-flex flex-wrap items-center gap-x-1 text-body-sm tabular-nums text-muted-foreground"
        : "inline-flex items-center gap-1 rounded-md border bg-muted px-1.5 py-0.5 font-mono text-body-sm text-foreground",
      className,
    )}
    data-plain={plain || undefined}
  >
    {#if label}<span class="font-sans">{label}</span>{/if}{display}
  </span>
{:else}
  <span class={cn("text-muted-foreground", className)}>—</span>
{/if}
