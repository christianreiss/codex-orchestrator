<script lang="ts">
  /**
   * One key figure of a `FigureRow`: a small grey label, the value large (a number or a short word),
   * and at most one short line under it. No card, no border: the type size makes the hierarchy
   * (VIS-5). The finer print of a normal value is the label's `tip` (an `InfoTip`); a problem keeps
   * its words visible in `sub`, never only in the tip (ACC-1). `value` is never a made-up zero: pass
   * "—" with the reason in `sub` when it could not be read (INT-6).
   */
  import type { Snippet } from "svelte";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { cn } from "#lib/utils/cn.ts";

  type Tone = "default" | "muted" | "warning" | "danger";
  type Props = {
    label: string;
    /** The figure; `children` replaces it for richer content (a time, a band). */
    value?: string;
    tone?: Tone;
    /** One short line under the value: the account it belongs to, or a problem in words. */
    sub?: string;
    subTone?: Tone;
    /** The explanation behind the label, for a normal value. */
    tip?: Snippet;
    /** Accessible name of the tip's trigger; defaults to "About <label>". */
    tipLabel?: string;
    /** A small control beside the value (a refresh button). */
    action?: Snippet;
    /** Extra lines under `sub` (a link, an error), kept visible. */
    extra?: Snippet;
    children?: Snippet;
    testId?: string;
    state?: string;
    /** An anchor target (`#runner`). */
    id?: string;
  };
  let { label, value, tone = "default", sub, subTone = "muted", tip, tipLabel, action, extra, children, testId, state, id }: Props = $props();

  const TONES: Record<Tone, string> = {
    default: "text-foreground",
    muted: "text-muted-foreground",
    warning: "text-warning",
    danger: "text-destructive",
  };
</script>

<div {id} class="flex min-w-0 max-w-full scroll-mt-20 flex-col gap-0.5" data-testid={testId} data-state={state}>
  <dt class="text-caption text-muted-foreground">
    {#if tip}
      <!-- The name starts with the visible label (WCAG 2.5.3); the rest says what the tip explains. -->
      <InfoTip label={tipLabel ? `${label}: ${tipLabel}` : undefined} class="min-h-0 underline decoration-dotted underline-offset-2 hover:text-foreground pointer-coarse:min-h-6">
        {label}
        {#snippet content()}{@render tip()}{/snippet}
      </InfoTip>
    {:else}{label}{/if}
  </dt>
  <dd class={cn("flex min-h-7 items-center gap-1.5 text-lg font-semibold leading-tight tabular-nums", TONES[tone])} data-testid="figure-value">
    {#if children}{@render children()}{:else}{value}{/if}
    {@render action?.()}
  </dd>
  {#if sub}<dd class={cn("max-w-64 text-caption font-normal", TONES[subTone])} data-testid="figure-sub">{sub}</dd>{/if}
  {@render extra?.()}
</div>
