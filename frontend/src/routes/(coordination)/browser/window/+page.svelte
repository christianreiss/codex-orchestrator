<script lang="ts">
  /** The browser's screen in a window of its own, without the console around it: for a second monitor. The Browser page that opened it can choose what it shows. */
  import { onMount } from "svelte";
  import { resolve } from "$app/paths";
  import { browserStateQuery, browserTasksQuery } from "#lib/api/browser.ts";
  import { BrowserDesk } from "#lib/components/browser/browser-desk.svelte.ts";
  import BrowserStage from "#lib/components/browser/BrowserStage.svelte";
  import { browserReason, taskState } from "#lib/components/browser/browser-words.ts";
  import { ReadOnly, StateBlock, StatusDot } from "#lib/components/page/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { PRODUCT_NAME } from "#lib/product.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";

  const canControl = $derived($authStore.can("browser.control"));
  const place = new UrlFilters({ task: "" });
  const status = browserStateQuery();
  const works = $derived(status.data?.reachable === true);
  const list = browserTasksQuery(() => canControl && works);
  const open = $derived(list.data?.tasks.filter((task) => task.status === "open") ?? []);
  const selected = $derived(open.find((task) => task.id === place.values.task));
  const desk = new BrowserDesk();
  const choices = $derived([{ value: "", label: "Whatever is in front" }, ...open.map((task) => ({ value: task.id, label: task.name }))]);

  onMount(() => {
    const steer = (event: MessageEvent) => {
      if (event.origin !== location.origin || event.source !== window.opener || typeof event.data?.browserTask !== "string") return;
      if (!desk.control) place.values.task = event.data.browserTask;
    };
    window.addEventListener("message", steer);
    return () => window.removeEventListener("message", steer);
  });
</script>

<svelte:head><title>{selected?.name ?? "Browser"} · {PRODUCT_NAME}</title></svelte:head>

<main class="flex min-h-dvh flex-col bg-background">
  {#if canControl && works}
    <BrowserStage {desk} {selected} own>
      {#snippet lead(full)}
        {#if selected}<StatusDot state={taskState(selected).dot} />{/if}
        <h1 class="min-w-0 text-body font-semibold [overflow-wrap:anywhere]">{full && selected ? selected.name : "Browser"}</h1>
        {#if !full && !desk.control && open.length}<SimpleSelect class="w-56 max-w-full" aria-label="Task on this screen" value={selected?.id ?? ""} options={choices} onValueChange={(id) => (place.values.task = id)} />{/if}
      {/snippet}
    </BrowserStage>
  {:else}
    <div class="space-y-4 p-6">
      <h1 class="text-title">Browser</h1>
      {#if status.isPending}<StateBlock state="loading" message="Loading the browser" />
      {:else if status.isError}<StateBlock state="error" message="Could not load the browser" cause={status.error} onRetry={() => void status.refetch()} retryLabel="Retry browser" />
      {:else if !canControl}<ReadOnly needs="browser.control" />
      {:else}<StateBlock state="error" message={browserReason(status.data?.reason ?? null)} onRetry={() => void status.refetch()} retryLabel="Retry browser" />{/if}
      <p class="text-body"><a class="underline underline-offset-4" href={resolve("browser")}>Open the Browser page</a></p>
    </div>
  {/if}
</main>
