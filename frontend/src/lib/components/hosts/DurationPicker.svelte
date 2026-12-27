<script lang="ts" module>
  export const DURATION_PICKS = [{ minutes: 10, label: "10 min" }, { minutes: 30, label: "30 min" }, { minutes: 60, label: "1 hour" }, { minutes: 240, label: "4 hours" }, { minutes: 480, label: "8 hours" }] as const;
</script>

<script lang="ts">
  /** A length of time: the usual ones at one click, or a number of minutes. Out of range or empty is `null` for the caller. */
  import type { Snippet } from "svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";

  type Props = {
    value: number | null;
    min?: number;
    max?: number;
    picks?: readonly { minutes: number; label: string }[];
    disabled?: boolean;
    describedby?: string;
    /** More choices after the usual ones ("No end"). */
    more?: Snippet;
    /** One of `more` is chosen, so no length is. */
    other?: boolean;
    onpick?: () => void;
  };
  let { value = $bindable(), min = 1, max = 480, picks = DURATION_PICKS, disabled = false, describedby, more, other = false, onpick }: Props = $props();
</script>

<div class="flex flex-wrap gap-1.5" role="group" aria-label="Usual lengths">
  {#each picks as pick (pick.minutes)}
    <Button size="sm" variant={!other && value === pick.minutes ? "secondary" : "outline"} aria-pressed={!other && value === pick.minutes} class="px-2.5" {disabled} onclick={() => { value = pick.minutes; onpick?.(); }}>{pick.label}</Button>
  {/each}
  {@render more?.()}
</div>
{#if !other}
  <div class="flex items-center gap-2">
    <Input type="number" inputmode="numeric" {min} {max} bind:value class="w-24" {disabled} aria-label="Duration in minutes" aria-describedby={describedby} />
    <span class="text-body-sm text-muted-foreground" aria-hidden="true">minutes</span>
  </div>
{/if}
