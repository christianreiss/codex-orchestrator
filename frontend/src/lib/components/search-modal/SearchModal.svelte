<script lang="ts">
  import { onDestroy } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import * as Command from "#lib/components/ui/command/index.ts";
  import { searchModal } from "#lib/stores/search-modal.ts";
  import {
    buildDynamicSources,
    groupOrder,
    type CommandGroup,
    type CommandSource,
    type PaletteCommand,
  } from "#lib/components/command-palette/commands.ts";

  let sources: CommandSource[] = [];
  try {
    const qc = useQueryClient();
    sources = buildDynamicSources(qc);
  } catch {
    sources = [];
  }

  let open = $state(false);
  let query = $state("");
  let results = $state<PaletteCommand[]>([]);
  let loading = $state(false);
  let failedSources = $state(0);
  let openKey = $state(0);

  let inflightToken = 0;

  const unsubscribe = searchModal.subscribe((s) => {
    open = s.open;
    if (s.open) {
      query = "";
      results = [];
      openKey++;
    }
  });

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  function refreshResults(q: string): void {
    if (debounceTimer) clearTimeout(debounceTimer);
    const normalized = q.trim();
    const token = ++inflightToken;
    results = [];
    failedSources = 0;
    loading = Boolean(normalized);
    if (!normalized) {
      ++inflightToken;
      results = [];
      loading = false;
      return;
    }
    debounceTimer = setTimeout(() => {
      if (token !== inflightToken) return;
      if (sources.length === 0) {
        results = [];
        failedSources = 1;
        loading = false;
        return;
      }
      loading = true;
      const pending: PaletteCommand[] = [];
      Promise.allSettled(
        sources.map(async (src) => {
          const r = await src(normalized);
          if (token !== inflightToken) return;
          pending.push(...r);
          results = [...pending];
        }),
      ).then((settled) => {
        if (token === inflightToken) failedSources = settled.filter((result) => result.status === "rejected").length;
      }).finally(() => {
        if (token === inflightToken) loading = false;
      });
    }, 150);
  }

  $effect(() => {
    if (!open) {
      if (debounceTimer) clearTimeout(debounceTimer);
      ++inflightToken;
      results = [];
      return;
    }
    refreshResults(query);
  });

  onDestroy(() => {
    unsubscribe();
    if (debounceTimer) clearTimeout(debounceTimer);
    inflightToken++;
  });

  function handleOpenChange(next: boolean): void {
    if (next) searchModal.open();
    else searchModal.close();
  }

  const grouped = $derived.by(() => {
    const map = new Map<CommandGroup, PaletteCommand[]>();
    for (const cmd of results) {
      const list = map.get(cmd.group) ?? [];
      list.push(cmd);
      map.set(cmd.group, list);
    }
    return [...map.entries()].sort(([a], [b]) => groupOrder(a) - groupOrder(b));
  });

  const hasQuery = $derived(query.trim().length > 0);

  function onInput(event: Event): void {
    query = (event.currentTarget as HTMLInputElement).value;
  }
</script>

<Dialog.Root bind:open onOpenChange={handleOpenChange}>
  <Dialog.Content size="lg" class="overflow-hidden p-0">
    <Dialog.Title class="sr-only">Search</Dialog.Title>
    <Dialog.Description class="sr-only">Search hosts, projects, skills, and users.</Dialog.Description>
    {#key openKey}
    <Command.Root shouldFilter={false} class="[&_[data-cmdk-input-wrapper]]:px-3">
      <Command.Input
        autofocus
        oninput={onInput}
        placeholder="Search hosts, projects, skills, users…"
      />
      <Command.List class="max-h-[420px]">
        {#if !hasQuery}
          <div role="option" aria-disabled="true" aria-selected="false" class="px-3 py-8 text-center text-body text-muted-foreground">
            Type to search…
          </div>
        {:else if loading && results.length === 0}
          <div role="option" aria-disabled="true" aria-selected="false" class="px-3 py-8 text-center text-body text-muted-foreground">
            Searching…
          </div>
        {:else if !loading && results.length === 0}
          <div role="option" aria-disabled="true" aria-selected="false" class="px-3 py-8 text-center text-body text-muted-foreground">
            {failedSources ? "Search unavailable. Retry the search." : `No results for "${query}"`}
          </div>
        {/if}
        {#if !loading && failedSources > 0}
          <div role="option" aria-selected="false" aria-disabled="true" class="px-3 py-2 text-body-sm text-destructive">Some search sources failed. Results may be incomplete.</div>
          <Command.Item value="retry-search" onSelect={() => refreshResults(query)}>Retry search</Command.Item>
        {/if}
        {#each grouped as [group, items] (group)}
          {#if items.length > 0}
            <Command.Group heading={group}>
              {#each items as cmd (cmd.id)}
                <Command.Item
                  value={cmd.id}
                  onSelect={() => {
                    searchModal.close();
                    void cmd.run();
                  }}
                >
                  {#if cmd.icon}
                    {@const Icon = cmd.icon}
                    <Icon class="h-4 w-4 text-muted-foreground" />
                  {/if}
                  <span class="flex-1 truncate">{cmd.label}</span>
                </Command.Item>
              {/each}
            </Command.Group>
          {/if}
        {/each}
        {#if loading && results.length > 0}
          <div role="option" aria-disabled="true" aria-selected="false" class="px-3 py-2 text-body-sm text-muted-foreground">Searching…</div>
        {/if}
      </Command.List>
    </Command.Root>
    {/key}
  </Dialog.Content>
</Dialog.Root>
