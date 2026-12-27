<script lang="ts">
  /** What is known about a memory besides its text. */
  import type { MemoryRecord } from "#lib/api/memories.ts";
  import { Fact, Facts, HostName, Timestamp } from "#lib/components/page/index.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { ReadonlyCodeBlock } from "#lib/components/ui/code-block/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";

  let { memory }: { memory: MemoryRecord } = $props();
  const extra = $derived(Object.entries(memory.metadata ?? {}));
  /** Nested values would lose their shape as "name: value", so they stay JSON. */
  const flat = $derived(extra.every(([, value]) => value === null || typeof value !== "object"));
</script>

<Facts label="Details">
  <Fact label="Key"><span class="flex items-center gap-1"><span class="min-w-0 font-mono text-body-sm [overflow-wrap:anywhere]">{memory.id}</span><CopyButton value={memory.id} subject="key" variant="ghost" size="icon" class="-my-1.5 h-7 w-7 shrink-0 text-muted-foreground" toastMessage="Key copied" /></span></Fact>
  {#if memory.host}<Fact label="Kept for"><HostName name={memory.host} /></Fact>{/if}
  {#if memory.project_slug}<Fact label="Kept for">{memory.project_slug}</Fact>{/if}
  <Fact label="Tags" value={memory.tags.join(", ") || "None"} />
  {#if memory.engine || memory.source_host}
    <Fact label="Written by"><span class="flex flex-wrap items-center gap-x-1.5">{#if memory.engine}<EngineMark engine={memory.engine} class="h-3.5 w-3.5" />{engineLabel(memory.engine)}{/if}{#if memory.source_host}<span>{memory.engine ? "on" : "On"} <HostName name={memory.source_host} /></span>{/if}</span></Fact>
  {/if}
  <Fact label="Changed"><Timestamp value={memory.updated_at} fallback="—" absolute /></Fact>
  <Fact label="Created"><Timestamp value={memory.created_at} fallback="—" absolute /></Fact>
  <Fact label="Length" value={`${memory.content_length.toLocaleString()} characters`} />
  <Fact label="Revision" value={memory.revision} />
  <Fact label="Record" value={`#${memory.record_id}`} mono />
  <Fact label="ETag"><span class="block truncate font-mono text-body-sm" title={memory.etag}>{memory.etag}</span></Fact>
</Facts>
{#if extra.length}
  <h3 class="section-label mb-1 mt-6">Extra fields</h3>
  {#if flat}<Facts label="Extra fields">{#each extra as [key, value] (key)}<Fact label={key} value={String(value)} />{/each}</Facts>
  {:else}<ReadonlyCodeBlock value={JSON.stringify(memory.metadata, null, 2)} rows={1} copyable={false} />{/if}
{/if}
