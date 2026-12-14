<script lang="ts">
  /**
   * The host's settings, collapsed under one summary (Direction C) so the page leads with status
   * and what to do. The content stays mounted while closed, so a draft survives a collapse. It
   * opens by itself for a deep link to itself (`#settings`) or to anything inside it
   * (`#agent-instructions`), on load and on a later hash change; after that the operator's toggle
   * wins.
   */
  import type { Snippet } from "svelte";
  import { onMount, tick } from "svelte";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";

  let { id, title, summary, testId, children }: { id?: string; title: string; summary: string; testId: string; children: Snippet } = $props();
  let open = $state(false);
  let root = $state<HTMLDetailsElement>();

  // The sections load their own data, so the target may appear after mount: watch until it does.
  let watcher: MutationObserver | null = null;
  function stopWatching(): void { watcher?.disconnect(); watcher = null; }
  async function reveal(target: HTMLElement): Promise<void> {
    stopWatching();
    open = true;
    await tick();
    target.scrollIntoView({ block: "center" });
  }
  function follow(): void {
    stopWatching();
    const id = location.hash.length > 1 ? decodeURIComponent(location.hash.slice(1)) : "";
    if (!id || !root) return;
    if (id === root.id) { open = true; return; }
    const find = () => root?.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`) ?? null;
    const target = find();
    if (target) { void reveal(target); return; }
    watcher = new MutationObserver(() => { const found = find(); if (found) void reveal(found); });
    watcher.observe(root, { childList: true, subtree: true });
    setTimeout(stopWatching, 10_000);
  }
  onMount(() => {
    follow();
    window.addEventListener("hashchange", follow);
    return () => { window.removeEventListener("hashchange", follow); stopWatching(); };
  });
</script>

<details {id} bind:this={root} bind:open class="group border-t pt-3" data-testid={testId}>
  <summary class="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-2 text-h2 [&::-webkit-details-marker]:hidden">
    <ChevronRight class="h-4 w-4 transition-transform group-open:rotate-90" aria-hidden="true" />
    {title}
    <span class="text-body-sm font-normal text-muted-foreground">{summary}</span>
  </summary>
  <div class="mt-4 flex flex-col gap-8">{@render children()}</div>
</details>
