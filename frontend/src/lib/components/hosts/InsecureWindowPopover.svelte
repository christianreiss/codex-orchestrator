<script lang="ts">
  /** For how long a host's access opens: the usual lengths at one click, or a number of minutes, and the resulting end. */
  import type { Snippet } from "svelte";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { Button, type ButtonSize, type ButtonVariant } from "#lib/components/ui/button/index.ts";
  import { formatDateTime, formatTime } from "#lib/utils/format.ts";
  import DurationPicker from "./DurationPicker.svelte";

  type Props = {
    label: string;
    variant?: ButtonVariant;
    size?: ButtonSize;
    disabled?: boolean;
    /** The host's stored window length, else 10 minutes. */
    initial?: number;
    /** Current end of an open window. An extension adds to it (never to a time already past); without it the time counts from now. */
    from?: string | null;
    /** Names the resulting end: "Open until", "Extend to". */
    endLabel?: string;
    heading?: string;
    confirmLabel?: string;
    /** A failure stays in the popover, with the length that was chosen. */
    onConfirm: (durationMinutes: number) => void | Promise<void>;
    class?: string;
    icon?: Snippet;
  };
  let { label, variant = "default", size = "default", disabled = false, initial = 10, from = null, endLabel = "Open until", heading = "Open access", confirmLabel = "Apply", onConfirm, class: triggerClass, icon }: Props = $props();

  // 0 minutes grants nothing yet reports success, and it would also become the host's sliding window
  // length, so the shortest is 1.
  const MIN = 1;
  const MAX = 480;
  const uid = $props.id();

  let open = $state(false);
  let value = $state<number | null>(10);
  let clock = $state(Date.now());
  let busy = $state(false);
  let error = $state<string | null>(null);
  $effect(() => {
    if (!open) return;
    value = Math.min(MAX, Math.max(MIN, initial));
    error = null;
  });
  $effect(() => {
    if (!open) return;
    clock = Date.now();
    const timer = setInterval(() => (clock = Date.now()), 15_000);
    return () => clearInterval(timer);
  });

  // An empty or impossible number blocks the button until it is fixed.
  const minutes = $derived(typeof value === "number" && Number.isFinite(value) && value >= MIN && value <= MAX ? Math.trunc(value) : null);
  const end = $derived.by(() => {
    if (minutes === null) return null;
    const current = from ? Date.parse(from) : NaN;
    const at = new Date((Number.isFinite(current) ? Math.max(current, clock) : clock) + minutes * 60_000);
    return at.toDateString() === new Date(clock).toDateString() ? formatTime(at, { zone: false }) : formatDateTime(at);
  });

  async function apply(): Promise<void> {
    if (minutes === null || busy) return;
    busy = true;
    error = null;
    try { await onConfirm(minutes); open = false; }
    catch (err) { error = err instanceof Error ? err.message : "The server returned no reason"; }
    finally { busy = false; }
  }
</script>

<Popover.Root bind:open>
  <Popover.Trigger>
    {#snippet child({ props })}<Button {...props} {variant} {size} {disabled} class={triggerClass}>{@render icon?.()}{label}</Button>{/snippet}
  </Popover.Trigger>
  <Popover.Content class="w-72" align="start">
    <form class="space-y-3" novalidate onsubmit={(event) => { event.preventDefault(); void apply(); }}>
      <p class="text-body font-semibold">{heading}</p>
      <DurationPicker bind:value min={MIN} max={MAX} describedby="{uid}-end" />
      <p id="{uid}-end" class={end ? "text-body-sm text-muted-foreground" : "text-body-sm text-destructive"} data-testid="window-end">{end ? `${endLabel} ${end}` : `Enter ${MIN} to ${MAX} minutes.`}</p>
      {#if error}<p class="text-body-sm text-destructive" role="alert">{error}</p>{/if}
      <div class="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onclick={() => (open = false)} disabled={busy}>Cancel</Button>
        <Button type="submit" size="sm" disabled={busy || minutes === null}>{busy ? "Working…" : confirmLabel}</Button>
      </div>
    </form>
  </Popover.Content>
</Popover.Root>
