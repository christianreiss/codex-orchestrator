<script lang="ts" generics="T extends string">
  /**
   * A one-level view switch: a few mutually exclusive ways to look at the same page. The thumb slides
   * to the choice. Not tabs, so a page that has one never gets a second tab row.
   */
  import { cn } from "#lib/utils/cn.ts";
  import { slideIndicator } from "#lib/utils/slide-indicator.ts";

  /**
   * `count` is a number the operator must act on (operator rule C1): shown beside the label, read as "N need you".
   * `amount` is a plain number (how many the segment lists); null while it is not known, never a made-up 0.
   */
  type Option = { value: T; label: string; hint?: string; count?: number; amount?: number | null };
  type Props = {
    options: readonly Option[];
    value: T;
    label: string;
    onChange: (value: T) => void;
    class?: string;
    /** Tighter segments below `sm`, so five of them share one phone row. */
    compact?: boolean;
    disabled?: boolean;
  };
  let { options, value, label, onChange, class: className, compact = false, disabled = false }: Props = $props();
  let mark = $state<HTMLElement>();
</script>

<!-- w-fit: as a grid or stretched flex item it keeps its own width instead of an empty track beside the options. -->
<div use:slideIndicator={{ active: '[aria-pressed="true"]', mark }} class={cn("relative isolate inline-flex min-h-9 w-fit max-w-full flex-wrap items-center gap-0.5 rounded-lg bg-secondary p-0.5", className)} role="group" aria-label={label}>
  <span bind:this={mark} class="pointer-events-none absolute left-0 top-0 -z-10 rounded-md bg-raised opacity-0 shadow-hairline transition-[transform,width,height,opacity] duration-200 ease-operator" aria-hidden="true"></span>
  {#each options as option (option.value)}
    <button
      type="button"
      title={option.hint}
      aria-pressed={value === option.value}
      {disabled}
      class="min-h-8 rounded-md text-body-sm {compact ? 'px-3 max-sm:px-2' : 'px-3'} font-medium text-muted-foreground transition-colors duration-operator hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60 aria-pressed:text-foreground"
      onclick={() => onChange(option.value)}
    >{option.label}{" "}{#if option.amount !== undefined}<span class="ml-1 font-normal tabular-nums" aria-label={option.amount === null ? "Not available" : undefined} role={option.amount === null ? "img" : undefined}>{option.amount ?? "—"}</span>{/if}{#if option.count}<span class="ml-1 inline-grid h-[1.125rem] min-w-[1.125rem] place-items-center rounded-full bg-attention px-1 text-caption font-semibold leading-none tabular-nums text-attention-foreground" data-segment-count>{option.count}<span class="sr-only"> need you</span></span>{/if}</button>
  {/each}
</div>
