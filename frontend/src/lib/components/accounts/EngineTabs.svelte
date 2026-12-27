<script lang="ts">
  /**
   * The engines as tabs: logo, name, how many accounts, and one quiet line of how the engine stands.
   * Amber only when somebody has to act. On a phone the logos stand over the names, all in one row.
   */
  import * as Tabs from "#lib/components/ui/tabs/index.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import { cn } from "#lib/utils/cn.ts";
  import type { EngineTabState } from "./accounts-verdict";

  let { tabs }: { tabs: ReadonlyArray<{ engine: Engine; count: number; state: EngineTabState | null }> } = $props();
</script>

<Tabs.List class="-mx-3 flex max-w-full items-stretch justify-start gap-1 max-sm:mx-0 max-sm:grid max-sm:grid-cols-[repeat(auto-fit,minmax(min(4.75rem,100%),1fr))]" aria-label="Engines">
  {#each tabs as { engine, count, state } (engine)}
    <Tabs.Trigger value={engine} class="min-w-0 items-start justify-start gap-2.5 px-3 py-2 text-left max-sm:flex-col max-sm:items-center max-sm:gap-1 max-sm:whitespace-normal max-sm:px-0 max-sm:text-center" data-engine={engine}>
      <EngineMark {engine} class="mt-px h-[1.125rem] w-[1.125rem]" />
      <span class="grid min-w-0 gap-0.5">
        <span class="leading-tight">{ENGINE_META[engine].label}{#if count}<span class="ml-1.5 font-normal tabular-nums text-muted-foreground max-sm:ml-1">{count}</span>{/if}</span>
        {#if !state}
          <!-- The line to come keeps its room, so the page below does not move when it arrives. -->
          <span class="hidden h-[1lh] text-caption sm:block" aria-hidden="true"></span>
        {:else if state.word || state.reset}
          {@const loud = state.tone !== "muted"}
          <span class={cn("flex items-center gap-1 text-caption font-normal text-muted-foreground max-sm:justify-center", !loud && "max-sm:hidden")} data-testid="engine-tab-state">
            {#if state.word}<span class={cn("inline-flex items-center gap-1", loud && "font-medium text-warning")}>{#if loud}<WarningIcon class="h-3 w-3 shrink-0 max-sm:hidden" aria-hidden="true" />{/if}{state.word}</span>{/if}
            {#if state.reset}<span class="max-sm:hidden">{#if state.word}{"· "}{/if}<span class="tabular-nums">{state.reset}</span></span>{/if}
          </span>
        {/if}
      </span>
    </Tabs.Trigger>
  {/each}
</Tabs.List>
