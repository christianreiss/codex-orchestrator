<script lang="ts">
  /** Which memories to show: who finds them, one host, project or engine, and their tags. On a phone also list or map. */
  import { MediaQuery } from "svelte/reactivity";
  import { FilterMenu, FilterOptions, SegmentedControl } from "#lib/components/page/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { SCOPE_LABEL } from "#lib/components/memories/atlas-types.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { ALL, ALL_SCOPES, type MemoriesState } from "./memories-state.svelte";

  let { state }: { state: MemoriesState } = $props();
  const phone = new MediaQuery("max-width: 639px");
  const VIEWS = [{ value: "list", label: "List" }, { value: "map", label: "Map" }] as const;
  const view = $derived(state.showMap ? "map" : "list");
  const setView = (next: "list" | "map") => state.setMap(next === "map");

  const facets = $derived(state.facets);
  // A chosen value stays in its list although nothing matches it any more, so it can be read and undone.
  const withChosen = (options: { value: string; label: string }[], chosen: string) =>
    chosen === ALL || options.some((option) => option.value === chosen) ? options : [...options, { value: chosen, label: chosen }];
  const selects = $derived([
    { name: "host" as const, label: "Host", all: "All hosts", value: state.hostFilter, options: facets.hosts.map((host) => ({ value: String(host.id), label: `${host.label} (${host.count})` })) },
    { name: "project" as const, label: "Project", all: "All projects", value: state.projectFilter, options: facets.projects.map((project) => ({ value: project.slug, label: `${project.label} (${project.count})` })) },
    { name: "engine" as const, label: "Engine", all: "All engines", value: state.engineFilter, options: state.engineFacets.map((engine) => ({ value: engine.value, label: `${engineLabel(engine.value)} (${engine.count})` })) },
  ]);
  const tags = $derived([
    ...facets.tags.slice(0, 18),
    ...state.selectedTags.filter((tag) => !facets.tags.slice(0, 18).some((known) => known.value === tag)).map((value) => ({ value, count: facets.tags.find((tag) => tag.value === value)?.count ?? 0 })),
  ]);
</script>

{#if !phone.current}<SegmentedControl label="Show memories as" options={VIEWS} value={view} onChange={setView} />{/if}
<FilterMenu active={state.filterCount} onClear={() => state.clearFilters(true)}>
  {#if phone.current}<FilterOptions label="Show memories as" options={VIEWS} value={view} onChange={setView} />{/if}
  <FilterOptions label="Who finds them" options={ALL_SCOPES.map((scope) => ({ value: scope, label: SCOPE_LABEL[scope], amount: state.totals[scope] }))} value={state.scopes} onChange={(scope) => state.toggleScope(scope)} />
  <div class="space-y-2">
    {#each selects as select (select.name)}
      <div class="grid grid-cols-[4rem_minmax(0,1fr)] items-center gap-2">
        <span class="text-body text-muted-foreground" id="memory-filter-{select.name}">{select.label}</span>
        <SimpleSelect class="w-full min-w-0" aria-labelledby="memory-filter-{select.name}" value={select.value} options={[{ value: ALL, label: select.all }, ...withChosen(select.options, select.value)]} onValueChange={(value) => state.setFilter(select.name, value || ALL)} />
      </div>
    {/each}
  </div>
  {#if tags.length}
    <div role="group" aria-labelledby="memory-filter-tags">
      <p class="section-label mb-2" id="memory-filter-tags">Tags</p>
      <div class="flex flex-wrap gap-1.5">
        {#each tags as tag (tag.value)}
          {@const on = state.selectedTags.includes(tag.value)}
          <button type="button" class={cn("inline-flex min-h-7 items-center gap-1.5 rounded-md px-2 text-body-sm outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring", on ? "bg-accent font-medium text-accent-foreground" : "bg-secondary text-muted-foreground hover:text-foreground")} aria-pressed={on} onclick={() => state.toggleTag(tag.value)}>{tag.value}<span class="tabular-nums opacity-70">{tag.count}</span></button>
        {/each}
      </div>
    </div>
  {/if}
  {#if state.truncatedFacetNames}<p class="text-caption text-muted-foreground">Only the 200 most used {state.truncatedFacetNames} are listed.</p>{/if}
</FilterMenu>
