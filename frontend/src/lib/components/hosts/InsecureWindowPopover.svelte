<script lang="ts">
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { formatDateTime } from "#lib/utils/format.ts";

  type Props = {
    /** Visible label for the trigger button. */
    label: string;
    /** Button variant. */
    variant?:
      | "default"
      | "outline"
      | "ghost"
      | "secondary"
      | "destructive"
      | "link";
    /** Button size. */
    size?: "default" | "sm" | "lg" | "icon";
    /** Disabled state. */
    disabled?: boolean;
    /** Initial duration in minutes: the host's stored window length, else 10. */
    initial?: number;
    /** Current end of an open window. An extension adds to it (never to a time already past); without it the time counts from now. */
    from?: string | null;
    /** Names the resulting end time under the slider: "Open until", "Extend to". */
    endLabel?: string;
    /** Headline shown inside the popover. */
    heading?: string;
    /** Submit label inside the popover. */
    confirmLabel?: string;
    /** Fired when the operator confirms — receives the chosen duration. */
    onConfirm: (durationMinutes: number) => void | Promise<void>;
    /** Optional class for the trigger button. */
    class?: string;
    /** Optional snippet for an icon to render inside the trigger button. */
    icon?: import("svelte").Snippet;
  };

  let {
    label,
    variant = "default",
    size = "default",
    disabled = false,
    initial = 10,
    from = null,
    endLabel = "Open until",
    heading = "Open access",
    confirmLabel = "Apply",
    onConfirm,
    class: triggerClass,
    icon,
  }: Props = $props();

  // 0 minutes grants nothing yet reports success, and it would also become the host's sliding
  // window length, so the picker starts at 1. The slider moves in steps of 5.
  const MIN = 1;
  const MAX = 480;
  const STEP = 5;

  let open = $state(false);
  let value: number | null = $state(10);
  let clock = $state(Date.now());
  $effect(() => {
    if (!open) return;
    clock = Date.now();
    const timer = setInterval(() => (clock = Date.now()), 15_000);
    return () => clearInterval(timer);
  });
  const end = $derived.by(() => {
    if (!Number.isFinite(value)) return null;
    const current = from ? Date.parse(from) : NaN;
    const start = Number.isFinite(current) ? Math.max(current, clock) : clock;
    return start + clamp(value) * 60_000;
  });
  let busy = $state(false);

  // True when the field is empty/non-numeric — blocks submission until fixed.
  let invalid = $derived(!Number.isFinite(value) || (value as number) < MIN);

  // Reset the slider when the popover opens (read prop inside the effect so it
  // re-runs when the parent changes the default).
  $effect(() => {
    if (open) {
      value = Math.min(MAX, Math.max(MIN, initial));
    }
  });

  function clamp(n: number | null): number {
    if (!Number.isFinite(n)) return clamp(initial);
    const truncated = Math.trunc(n as number);
    if (truncated < MIN) return MIN;
    if (truncated > MAX) return MAX;
    return truncated;
  }

  async function apply(): Promise<void> {
    if (invalid) return;
    busy = true;
    try {
      await onConfirm(clamp(value));
      open = false;
    } finally {
      busy = false;
    }
  }
</script>

<Popover.Root bind:open>
  <Popover.Trigger>
    {#snippet child({ props })}
      <Button {...props} {variant} {size} {disabled} class={triggerClass}>
        {#if icon}
          {@render icon()}
        {/if}
        {label}
      </Button>
    {/snippet}
  </Popover.Trigger>
  <Popover.Content class="w-72 space-y-3" align="start">
    <header class="space-y-0.5">
      <p class="text-body font-semibold">{heading}</p>
      <p class="text-caption text-muted-foreground">
        Pick a duration between {MIN} and {MAX} minutes.
      </p>
    </header>

    <div class="space-y-1.5">
      <Label for="insecure-window-slider">Duration: {value} min</Label>
      <input
        id="insecure-window-slider"
        type="range"
        min={STEP}
        max={MAX}
        step={STEP}
        bind:value
        class="block w-full accent-primary"
      />
      <Input
        type="number"
        min={MIN}
        max={MAX}
        step={STEP}
        bind:value
        class="h-8 text-body-sm"
        aria-label="Duration in minutes"
      />
      {#if end !== null}
        <p class="text-body-sm text-muted-foreground" data-testid="window-end">{endLabel} {formatDateTime(new Date(end))}</p>
      {/if}
    </div>

    <div class="flex justify-end gap-2">
      <Button variant="ghost" size="sm" onclick={() => (open = false)} disabled={busy}>
        Cancel
      </Button>
      <Button size="sm" onclick={apply} disabled={busy || invalid}>
        {busy ? "Working…" : confirmLabel}
      </Button>
    </div>
  </Popover.Content>
</Popover.Root>
