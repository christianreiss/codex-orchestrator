<script lang="ts">
  /** The areas of freedom, sorted by who sees to them, each with its level in words. Pointing at one lights up its text. */
  import Info from "@lucide/svelte/icons/info";
  import type { SecurityAxisId, SecurityAxisSpec, SecurityLevels } from "#lib/api/agentPolicyProfiles.ts";
  import { INFO_MARK, INFO_ROOM } from "#lib/components/page/info-mark.ts";
  import { Slider } from "#lib/components/ui/slider/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import type { RulesPreviewState } from "./rules-preview.svelte";
  import { ENFORCEMENT } from "./rules-words";

  type Props = { axes: SecurityAxisSpec[]; levels: SecurityLevels; preview: RulesPreviewState; disabled?: boolean; onChange: (id: SecurityAxisId, level: number) => void };
  let { axes, levels, preview, disabled = false, onChange }: Props = $props();
  const groups = $derived(ENFORCEMENT.map((group) => ({ ...group, axes: axes.filter((axis) => axis.enforcement === group.id) })).filter((group) => group.axes.length));
</script>

<div class="space-y-4 pb-2">
  {#each groups as group (group.id)}
    <div>
      <h3 class="section-label mb-1">{group.label}</h3>
      {#each group.axes as axis (axis.id)}
        {@const level = levels[axis.id] ?? 0}
        {@const blocks = preview.axisBlockCount(axis.id)}
        <div
          role="group"
          aria-label={axis.label}
          data-linked={preview.highlightedAxes.includes(axis.id) ? "" : undefined}
          class="-mx-2 grid grid-cols-[minmax(0,1fr)_6.5rem] items-center gap-x-4 rounded-md px-2 py-1.5 transition-colors duration-operator hover:bg-muted data-linked:bg-accent"
          {...preview.pointing({ kind: "axis", id: axis.id })}
        >
          <p class={cn("min-w-0 text-body", INFO_ROOM)}>{axis.label}<InfoTip label="About {axis.label}" side="top" class={INFO_MARK}><Info class="h-3.5 w-3.5" aria-hidden="true" />{#snippet content()}<span class="text-body-sm">{axis.description}</span>{/snippet}</InfoTip></p>
          <Slider id="axis-{axis.id}" value={level} max={4} {disabled} aria-label="{axis.label} level" onValueChange={(next) => onChange(axis.id, next)} />
          <p class="col-span-2 text-body-sm text-muted-foreground">{axis.bands[level] ?? ""}</p>
          {#if blocks > 0}<span class="sr-only">contributes to {blocks} {blocks === 1 ? "block" : "blocks"}</span>{/if}
        </div>
      {/each}
    </div>
  {/each}
</div>
