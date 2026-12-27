<script lang="ts">
  /** What is known about the document on screen: its version, who gets it, size and checksum, and what the server added or left out. */
  import Info from "@lucide/svelte/icons/info";
  import { Fact, Facts, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { formatBytes } from "#lib/utils/format.ts";
  import type { RulesDocState } from "./rules-doc.svelte";
  import type { RulesHistoryState } from "./rules-history.svelte";
  import type { RulesPreviewState } from "./rules-preview.svelte";
  import { leftOutWhy, sectionName } from "./rules-words";

  let { doc, preview, history }: { doc: RulesDocState; preview: RulesPreviewState; history: RulesHistoryState } = $props();

  const effective = $derived(preview.activePreviewMode === "effective");
  /** The version in the editor. While hosts are locked to an older one, the page's data describes theirs. */
  const stored = $derived(doc.data?.newest ?? doc.data);
  const storedId = $derived(doc.data?.newest?.id ?? history.currentVersionId);
  const shown = $derived(effective ? preview.rendered : stored);
  const added = $derived(preview.renderedSections.filter((entry) => entry.section.present && entry.section.reason !== "mandatory").map((entry) => sectionName(entry.name)));
  const left = $derived(preview.renderedSections.filter((entry) => !entry.section.present && entry.section.reason !== "level_0_default"));
</script>

<Popover.Root>
  <Popover.Trigger>
    {#snippet child({ props })}
      <Button {...props} variant="ghost" size="icon" class="text-muted-foreground hover:text-foreground" aria-label="About this document" title="About this document"><Info class="h-4 w-4" aria-hidden="true" /></Button>
    {/snippet}
  </Popover.Trigger>
  <Popover.Content align="end" class="w-[22rem] max-w-[calc(100vw-2rem)] py-2">
    <Facts label="About this document" class="[&>div]:grid-cols-[7rem_minmax(0,1fr)]">
      <Fact label="Stored version">{#if storedId}#{storedId}, <Timestamp value={stored?.updated_at} />{:else}Not stored yet{/if}</Fact>
      <Fact label="Hosts get" value={history.locked ? `always #${history.currentVersionId ?? "?"}` : "the latest version"} />
      <Fact label="Size" value={shown?.size_bytes == null ? null : formatBytes(shown.size_bytes)} />
      <Fact label="Checksum">{#if shown?.sha256}<span class="flex items-center gap-1"><span class="font-mono text-body-sm" title={shown.sha256}>{shown.sha256.slice(0, 12)}…</span><CopyButton value={shown.sha256} subject="checksum" aria-label="Copy checksum" variant="ghost" size="icon" class="-my-2 h-7 w-7" /></span>{:else}—{/if}</Fact>
      {#if effective && added.length}<Fact label="For this host" value={added.join(", ")} />{/if}
      {#if effective && left.length}<Fact label="Left out"><ul>{#each left as { name, section } (name)}<li>{sectionName(name)} <span class="text-muted-foreground">({leftOutWhy(section.reason)})</span></li>{/each}</ul></Fact>{/if}
    </Facts>
    {#if effective}<Button variant="ghost" size="sm" class="-ml-2.5 mt-1" disabled={preview.renderQuery.isFetching} onclick={() => void preview.renderQuery.refetch()}>Render again</Button>{/if}
  </Popover.Content>
</Popover.Root>
