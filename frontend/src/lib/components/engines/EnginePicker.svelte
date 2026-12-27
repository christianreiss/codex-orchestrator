<script lang="ts">
  /** Which engines: one chip per engine with its logo and name; any number can be on. Two in a row, one where a name would not fit. */
  import type { Snippet } from "svelte";
  import Check from "@lucide/svelte/icons/check";
  import { engineLabel, type Engine } from "#lib/constants/engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import EngineMark from "./EngineMark.svelte";

  type Props = {
    engines: readonly Engine[];
    selected: readonly Engine[];
    onToggle: (engine: Engine) => void;
    disabled?: boolean;
    /** Id of the visible label; `label` names the group where none is shown. */
    labelledby?: string;
    label?: string;
    describedby?: string;
    /** A small mark at the end of a chip, such as the key that switches it. */
    mark?: Snippet<[Engine]>;
    class?: string;
  };
  let { engines, selected, onToggle, disabled = false, labelledby, label, describedby, mark, class: className }: Props = $props();
</script>

<div role="group" aria-labelledby={labelledby} aria-label={label} aria-describedby={describedby} class={cn("grid grid-cols-[repeat(auto-fit,minmax(max(9.5rem,calc(50%-0.5rem)),1fr))] gap-2", className)}>
  {#each engines as engine (engine)}
    {@const on = selected.includes(engine)}
    <button type="button" role="checkbox" aria-checked={on} {disabled} onclick={() => onToggle(engine)}
      class={cn(
        "flex min-h-11 items-center gap-2.5 rounded-lg border px-3 text-left text-body font-medium outline-hidden transition-[border-color,background-color,color,transform] duration-operator focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50",
        on ? "border-primary bg-accent/60" : "text-muted-foreground hover:bg-muted hover:text-foreground",
      )}>
      <EngineMark {engine} class="h-[1.125rem] w-[1.125rem]" />
      <span class="min-w-0 flex-1 truncate">{engineLabel(engine)}</span>
      {@render mark?.(engine)}
      <Check class={cn("h-4 w-4 shrink-0 text-primary transition-[opacity,transform] duration-operator", on ? "opacity-100" : "scale-75 opacity-0")} aria-hidden="true" />
    </button>
  {/each}
</div>
