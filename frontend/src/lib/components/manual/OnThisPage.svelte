<script lang="ts">
  /** The headings of the article: a column that follows the reading and opens the chapter you are in, or (`menu`) a button in the header. */
  import TableOfContents from "@lucide/svelte/icons/table-of-contents";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import type { TocEntry } from "./markdown";

  let { toc, active = null, menu = false, onGo }: { toc: TocEntry[]; active?: string | null; menu?: boolean; onGo: (id: string) => void } = $props();

  const chapters = $derived.by(() => {
    const list: Array<TocEntry & { parts: TocEntry[] }> = [];
    for (const entry of toc) {
      const last = list.at(-1);
      if (entry.level > 2 && last) last.parts.push(entry);
      else list.push({ ...entry, parts: [] });
    }
    return list;
  });
  const link = "block rounded-sm py-1 text-body-sm outline-hidden transition-colors duration-operator focus-visible:ring-2 focus-visible:ring-ring";
  const go = (event: MouseEvent, id: string) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    onGo(id);
  };
</script>

{#if menu}
  <DropdownMenu.Root>
    <DropdownMenu.Trigger>
      {#snippet child({ props })}<Button {...props} variant="ghost" size="icon" class="text-muted-foreground" aria-label="On this page" title="On this page"><TableOfContents class="h-4 w-4" aria-hidden="true" /></Button>{/snippet}
    </DropdownMenu.Trigger>
    <DropdownMenu.Content align="end" class="max-h-[60dvh] w-72 max-w-[calc(100vw-2rem)] overflow-y-auto">
      {#each chapters as chapter (chapter.id)}
        <DropdownMenu.Item onclick={() => onGo(chapter.id)}>{chapter.text}</DropdownMenu.Item>
        {#each chapter.parts as part (part.id)}<DropdownMenu.Item class="pl-6 text-muted-foreground" onclick={() => onGo(part.id)}>{part.text}</DropdownMenu.Item>{/each}
      {/each}
    </DropdownMenu.Content>
  </DropdownMenu.Root>
{:else}
  <nav aria-label="Table of contents" class="sticky top-[calc(var(--page-top)+0.5rem)] max-h-[calc(var(--panel-height)-var(--page-top)-2rem)] self-start overflow-y-auto pb-4">
    <h2 class="section-label mb-1">On this page</h2>
    <ul>
      {#each chapters as chapter (chapter.id)}
        {@const reading = chapter.id === active || chapter.parts.some((part) => part.id === active)}
        <li>
          <a href="#{chapter.id}" onclick={(event) => go(event, chapter.id)} class={cn(link, reading ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground")} aria-current={chapter.id === active ? "true" : undefined}>{chapter.text}</a>
          {#if reading && chapter.parts.length}
            <ul class="mb-1 border-l pl-3">
              {#each chapter.parts as part (part.id)}<li><a href="#{part.id}" onclick={(event) => go(event, part.id)} class={cn(link, part.id === active ? "text-foreground" : "text-muted-foreground hover:text-foreground")} aria-current={part.id === active ? "true" : undefined}>{part.text}</a></li>{/each}
            </ul>
          {/if}
        </li>
      {/each}
    </ul>
  </nav>
{/if}
