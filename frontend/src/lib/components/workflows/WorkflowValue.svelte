<script lang="ts">
  /** One value an agent wrote down, whatever its shape: text, a link, a list or named parts. */
  import { LONE_LINK, factLabel, isHash, safeWorkflowUrl } from "./helpers";
  let { value }: { value: unknown } = $props();
</script>

{#snippet readable(item: unknown)}
  {#if Array.isArray(item)}
    {#if item.length}<ul class="list-disc space-y-1 pl-5">{#each item as entry, i (i)}<li class="min-w-0">{@render readable(entry)}</li>{/each}</ul>{:else}<span class="text-muted-foreground">None recorded</span>{/if}
  {:else if item !== null && typeof item === "object"}
    {#if Object.keys(item).length}
      <dl class="space-y-1">{#each Object.entries(item) as [key, entry] (key)}<div class="flex min-w-0 flex-wrap gap-x-2"><dt class="text-muted-foreground">{factLabel(key)}</dt><dd class="min-w-0">{@render readable(entry)}</dd></div>{/each}</dl>
    {:else}<span class="text-muted-foreground">None recorded</span>{/if}
  {:else if safeWorkflowUrl(item)}
    <a class="{LONE_LINK} break-all" href={safeWorkflowUrl(item)!} rel="noopener noreferrer" target="_blank">{String(item)}</a>
  {:else}
    <span class={["whitespace-pre-wrap", (item == null || item === "") && "text-muted-foreground", isHash(item) && "font-mono text-body-sm"]}>{item == null || item === "" ? "Not recorded" : typeof item === "boolean" ? (item ? "Yes" : "No") : String(item)}</span>
  {/if}
{/snippet}
<div class="min-w-0 [overflow-wrap:anywhere]">{@render readable(value)}</div>
