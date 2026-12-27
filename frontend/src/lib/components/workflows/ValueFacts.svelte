<script lang="ts">
  /** What a run or a task hands over: name and value, each to copy, the raw JSON behind one line. */
  import { Fact, Facts, MoreOptions } from "#lib/components/page/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { displayValue, factLabel } from "./helpers";
  import WorkflowValue from "./WorkflowValue.svelte";
  /** `flatten` names a group that is what the section's own title already says. */
  let { values, label, flatten }: { values: Record<string, unknown>; label: string; flatten?: string } = $props();
  const isGroup = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0;
  const entries = $derived(Object.entries(values).flatMap(([key, value]) => (key === flatten && isGroup(value) ? Object.entries(value) : [[key, value] as [string, unknown]])));
</script>

{#snippet copy(key: string, value: unknown)}
  <CopyButton value={displayValue(value)} variant="ghost" size="icon" aria-label={`Copy ${factLabel(key)}`} toastMessage={`${factLabel(key)} copied`} class="-my-1.5 h-8 w-8 shrink-0 text-muted-foreground opacity-0 focus-visible:opacity-100 group-hover/value:opacity-100 pointer-coarse:-my-2.5 pointer-coarse:opacity-100" />
{/snippet}

<Facts {label} class="max-sm:[--fact-label:6.5rem]">
  {#each entries as [key, value] (key)}
    {#if isGroup(value)}
      <div class="py-2">
        <dt class="group/value flex items-center gap-1 font-medium">{factLabel(key)}{@render copy(key, value)}</dt>
        <dd><Facts label={factLabel(key)}>{#each Object.entries(value) as [name, item] (name)}<Fact label={factLabel(name)}>{@render valueCell(name, item)}</Fact>{/each}</Facts></dd>
      </div>
    {:else}<Fact label={factLabel(key)}>{@render valueCell(key, value)}</Fact>{/if}
  {/each}
</Facts>
{#snippet valueCell(key: string, value: unknown)}<div class="group/value flex min-w-0 items-start gap-1"><div class="min-w-0"><WorkflowValue {value} /></div>{@render copy(key, value)}</div>{/snippet}
<MoreOptions label="Raw JSON" class="mt-1">
  <pre class="max-h-96 overflow-auto whitespace-pre-wrap rounded-lg bg-muted p-3 font-mono text-body-sm [overflow-wrap:anywhere]">{displayValue(values)}</pre>
  <CopyButton value={displayValue(values)} label="Copy JSON" size="sm" toastMessage="JSON copied" />
</MoreOptions>
