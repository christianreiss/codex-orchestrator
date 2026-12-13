<script lang="ts">
  /**
   * One instant. Relative by default ("3 minutes ago") with the exact local
   * time and its zone as accessible detail; `absolute` shows that zoned time
   * instead. `live` re-renders the relative text every 30 s (freshness lines). `compact` writes the
   * relative time in the short words of quota captions ("in 2 d 5 h", "27 h ago").
   */
  import { formatDateTime, relativeTime, toDate } from "#lib/utils/format.ts";
  import { cn } from "#lib/utils/cn.ts";
  type Props = {
    value: Date | string | number | null | undefined;
    fallback?: string;
    absolute?: boolean;
    live?: boolean;
    compact?: boolean;
    class?: string;
  };
  let { value, fallback = "Unknown time", absolute = false, live = false, compact = false, class: className }: Props = $props();
  function compactText(at: number, now: number): string {
    const minutes = Math.round(Math.abs(at - now) / 60_000);
    const hours = Math.floor(minutes / 60);
    const words = minutes < 60 ? `${Math.max(1, minutes)} min` : hours < 24 ? (minutes % 60 && at > now ? `${hours} h ${minutes % 60} min` : `${hours} h`) : hours < 72 && at <= now ? `${hours} h` : hours % 24 && at > now ? `${Math.floor(hours / 24)} d ${hours % 24} h` : `${Math.floor(hours / 24)} d`;
    return at > now ? `in ${words}` : `${words} ago`;
  }
  let tick = $state(0);
  $effect(() => {
    if (!live) return;
    const timer = setInterval(() => { tick += 1; }, 30_000);
    return () => clearInterval(timer);
  });
  const date = $derived(toDate(value));
  const exact = $derived(date ? formatDateTime(date) : "");
  const relative = $derived.by(() => {
    void tick;
    return date ? (compact ? compactText(date.getTime(), Date.now()) : relativeTime(date)) : "";
  });
</script>
{#if date}<time
    class={cn("tabular-nums", className)}
    datetime={date.toISOString()}
    title={absolute ? date.toISOString() : exact}
    aria-label={absolute ? undefined : `${relative}; ${exact}`}
  >{absolute ? exact : relative}</time>{:else}<span class={className}>{fallback}</span>{/if}
