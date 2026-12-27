<script lang="ts">
  /**
   * The details of the selected agent or host, for both views: a column beside the graph or the conversation,
   * a card at the bottom of a phone. It never blocks the page, so choosing another node simply retargets it.
   */
  import NodeDetail from "./NodeDetail.svelte";
  import type { AgentsView } from "./agents-view.svelte";

  let { agents }: { agents: AgentsView } = $props();
  const item = $derived(agents.selectedItem);

  function onkeydown(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    const id = agents.selectedId;
    agents.select(null);
    if (id) document.querySelector<HTMLElement | SVGElement>(`[data-node="${CSS.escape(id)}"]`)?.focus();
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (Escape closes the column from any control in it.) -->
<aside
  data-docked-inspector
  class:hidden={!item}
  class="z-20 overflow-y-auto overscroll-contain px-4 py-4 max-lg:fixed max-lg:inset-x-2 max-lg:bottom-[calc(var(--bar)+0.5rem)] max-lg:max-h-[55dvh] max-lg:rounded-xl max-lg:bg-popover max-lg:shadow-pop lg:w-88 lg:shrink-0 lg:border-l lg:px-5"
  aria-label="Selection details"
  {onkeydown}
>
  <NodeDetail
    snapshot={agents.topology.data}
    {item}
    stateOf={agents.stateOf}
    stateText={agents.stateText}
    needsYou={agents.needsYou}
    collapsed={item ? agents.collapsed.has(item.node.id) : false}
    ontoggle={(id) => agents.toggleCollapsed(id)}
    onselect={(id) => agents.select(id)}
    onchat={(id) => agents.openChat(id)}
    onspawn={(host) => agents.startAgent(host)}
  />
</aside>
