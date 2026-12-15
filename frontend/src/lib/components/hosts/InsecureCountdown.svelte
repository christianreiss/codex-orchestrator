<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import { cn } from "#lib/utils/cn.ts";
  import { formatDateTime, formatTime } from "#lib/utils/format.ts";
  import { accessOpenText } from "./access-decision.ts";

  type Props = {
    until: string | null | undefined;
    /**
     * A host's open access as muted words without a border or fill, since it closes by itself (C1):
     * the contract's "Open access until 18:15" (the date joins it on another day), the same words as
     * the Android app; the countdown and the zoned end are its title (C-13).
     */
    plain?: boolean;
    class?: string;
  };
  let { until, plain = false, class: className }: Props = $props();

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
  const end = $derived.by(() => {
    if (Number.isNaN(targetTs)) return null;
    const at = new Date(targetTs);
    const format = at.toDateString() === new Date(now).toDateString() ? formatTime : formatDateTime;
    return { shown: format(at, { zone: false }), zoned: format(at) };
  });
</script>

{#if active && plain && end}
  <span
    class={cn("text-body-sm text-muted-foreground", className)}
    title={`${accessOpenText(end.zoned)}; it closes by itself in ${display}`}
    data-plain
  >{accessOpenText(end.shown)}</span>
{:else if active}
  <span class={cn("inline-flex items-center gap-1 rounded-md border bg-muted px-1.5 py-0.5 font-mono text-body-sm text-foreground", className)}>{display}</span>
{:else}
  <span class={cn("text-muted-foreground", className)}>—</span>
{/if}
