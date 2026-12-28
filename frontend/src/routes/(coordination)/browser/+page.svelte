<script module lang="ts">
  /** The screen's own window, kept while the operator walks through the console. */
  let own: Window | null = null;
</script>

<script lang="ts">
  /** Browser: its screen, as large as the page allows, beside who uses it. The operator can take it over, fill the monitor with it, or give it a window of its own. */
  import AppWindow from "@lucide/svelte/icons/app-window";
  import MapPin from "@lucide/svelte/icons/map-pin";
  import Maximize from "@lucide/svelte/icons/maximize";
  import { resolve } from "$app/paths";
  import { browserChangeMutation, browserStateQuery, browserTasksQuery, closeBrowserTaskMutation, type BrowserSource, type BrowserTask } from "#lib/api/browser.ts";
  import BrowserControls from "#lib/components/browser/BrowserControls.svelte";
  import { BrowserDesk } from "#lib/components/browser/browser-desk.svelte.ts";
  import BrowserPlaceSheet from "#lib/components/browser/BrowserPlaceSheet.svelte";
  import BrowserStage from "#lib/components/browser/BrowserStage.svelte";
  import BrowserTasks from "#lib/components/browser/BrowserTasks.svelte";
  import { browserReason, browserVerdict, installSteps, INSTALL_COMMAND, needsInstall } from "#lib/components/browser/browser-words.ts";
  import { IconAction, LiveSteps, Notice, PageShell, ReadOnly, Section, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { ReadonlyCodeBlock } from "#lib/components/ui/code-block/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";

  const canControl = $derived($authStore.can("browser.control"));
  const place = new UrlFilters({ task: "" });
  const status = browserStateQuery();
  const browser = $derived(status.data);
  const works = $derived(browser?.reachable === true);
  const list = browserTasksQuery(() => canControl && works);
  const selected = $derived(list.data?.tasks.find((task) => task.id === place.values.task && task.status === "open"));
  const installing = $derived(browser ? needsInstall(browser) || (browser.source === "local" && browser.reason === "not_running" && !browser.enabled) : false);

  const buttonId = "browser-control";
  const desk = new BrowserDesk();
  let stage = $state<ReturnType<typeof BrowserStage>>();
  let placeOpen = $state(false);
  let placeStart = $state<BrowserSource>();
  let closing = $state<BrowserTask | null>(null);
  const change = browserChangeMutation();
  const close = closeBrowserTaskMutation(() => { if (closing?.id === place.values.task) place.values.task = ""; closing = null; });

  let detached = $state(own !== null && !own.closed);
  let blocked = $state(false);
  /** The screen fills the page while it is here; without it the page is an ordinary list. */
  const here = $derived(canControl && works && !detached);
  function detach(): void {
    own = window.open(resolve("browser/window") + (selected ? `?task=${selected.id}` : ""), "iris-browser", "popup,width=1280,height=860");
    blocked = own === null;
    detached = own !== null;
  }
  function attach(): void {
    own?.close();
    own = null;
    detached = false;
  }
  // Nothing tells a page that a window it opened was closed.
  $effect(() => {
    if (!detached) return;
    const timer = setInterval(() => { if (own?.closed) attach(); }, 500);
    return () => clearInterval(timer);
  });
  // The list keeps steering what the other window shows.
  $effect(() => {
    const task = selected?.id ?? "";
    if (detached) own?.postMessage({ browserTask: task }, location.origin);
  });
  function openPlace(start?: BrowserSource): void {
    placeStart = start;
    placeOpen = true;
  }
</script>

{#snippet tasks()}
  <BrowserTasks tasks={list.data?.tasks} loading={list.isPending} error={list.error ?? null} selected={selected?.id ?? ""} onSelect={(id) => { if (!desk.control) place.values.task = id; }} onClose={(task) => { close.reset(); closing = task; }} onRetry={() => void list.refetch()} />
{/snippet}

{#snippet notes()}
  {#if status.isPending}<StateBlock state="loading" message="Loading the browser" />
  {:else if status.isError}<StateBlock state={browser ? "stale" : "error"} message={browser ? "Could not refresh the browser" : "Could not load the browser"} cause={status.error} onRetry={() => void status.refetch()} retryLabel="Retry browser" />{/if}
  {#if change.error}<StateBlock state="error" message="Could not change the browser" cause={change.error} />{/if}
  {#if blocked}<StateBlock state="error" message="Your browser blocked the new window" description="Allow pop-ups for this address, then try again." />{/if}
  {#if browser && works && !browser.enabled}
    <Notice title="Agents do not see the browser yet" description="Sign in where they should work, then turn it on.">
      {#snippet action()}{#if canControl}<Button variant="outline" size="sm" disabled={change.isPending} onclick={() => change.mutate({ enabled: true })}>Turn it on</Button>{/if}{/snippet}
    </Notice>
  {/if}
{/snippet}

<PageShell
  title="Browser"
  verdict={browser && !status.isError ? browserVerdict(browser, list.data?.tasks) : null}
  width="wide"
  inlineActions
  flush={here}
  dense={here}
  class={here ? "lg:h-full lg:min-h-[32rem]" : undefined}
  toggle={browser ? { label: "Agents may use the browser", checked: browser.enabled, disabled: !canControl || change.isPending, disabledReason: canControl ? undefined : "Changes need browser.control.", hint: "Off hides it from every agent. Its logins stay.", onChange: (enabled) => change.mutate({ enabled }) } : undefined}
>
  {#snippet actions()}
    {#if canControl && browser}<IconAction label="Where the browser runs" onclick={() => openPlace()}><MapPin aria-hidden="true" /></IconAction>{/if}
    {#if here}
      <IconAction label="Open in its own window" blocked={desk.control ? "give the browser back first" : undefined} onclick={detach} class="max-lg:hidden"><AppWindow aria-hidden="true" /></IconAction>
      <IconAction label="Full screen" onclick={() => stage?.toggleFull()}><Maximize aria-hidden="true" /></IconAction>
      <BrowserControls {desk} {selected} id={buttonId} />
    {/if}
  {/snippet}

  {#if here}
    <div class="hidden flex-col gap-3 px-4 py-3 has-[>*]:flex md:px-6 lg:px-8">{@render notes()}</div>
    <div class="flex min-h-0 flex-1 flex-col lg:flex-row">
      <BrowserStage bind:this={stage} {desk} {selected} controlId={buttonId} />
      <aside class="px-4 py-4 md:px-6 lg:w-72 lg:shrink-0 lg:overflow-y-auto lg:border-l lg:px-5 xl:w-80" aria-label="Tasks">
        <Section title="Tasks">{@render tasks()}</Section>
      </aside>
    </div>
  {:else}
    {@render notes()}
    {#if browser}
      {#if !canControl}<ReadOnly needs="browser.control" />{/if}
      {#if installing}
        <Section title="Install the browser">
          <div class="max-w-[48rem] space-y-5">
            {#if canControl}<ReadonlyCodeBlock label="Run this on the server" value={INSTALL_COMMAND} rows={1} />{/if}
            <LiveSteps label="Browser installation" steps={installSteps(browser)} />
          </div>
        </Section>
        {#if canControl}
          <Section title="Or use one you already run">
            <div class="flex flex-wrap items-center gap-x-4 gap-y-3">
              <p class="min-w-0 flex-1 basis-64 text-body text-muted-foreground">A BrowserOS Neo on a machine of its own. It needs an address and a token.</p>
              <Button variant="outline" onclick={() => openPlace("remote")}>Enter address and token</Button>
            </div>
          </Section>
        {/if}
      {:else if !works}
        <Notice tone={browser.enabled ? "warning" : "neutral"} title={browserReason(browser.reason)} description={browser.source === "local" ? "See `bin/install.sh browser status` on the server." : (browser.remote_url ?? undefined)}>
          {#snippet action()}{#if canControl && browser.source === "remote"}<Button variant="outline" size="sm" onclick={() => openPlace()}>Check address and token</Button>{/if}{/snippet}
        </Notice>
      {:else if detached}
        <Notice title="The screen is in its own window" description="Choose a task here and that window shows it.">
          {#snippet action()}<Button variant="outline" size="sm" onclick={() => own?.focus()}>Show the window</Button><Button variant="outline" size="sm" onclick={attach}>Bring it back</Button>{/snippet}
        </Notice>
        <Section title="Tasks">{@render tasks()}</Section>
      {/if}
    {/if}
  {/if}
</PageShell>

{#if browser}<BrowserPlaceSheet open={placeOpen} state={browser} start={placeStart} onClose={() => (placeOpen = false)} />{/if}
<ConfirmDialog
  open={closing !== null}
  onClose={() => (closing = null)}
  title={`Close ${closing?.name ?? "this task"}?`}
  description="Its tabs close now, with whatever was not saved in them. Logins stay."
  confirmLabel="Close task"
  destructive
  busy={close.isPending}
  error={close.error?.message}
  onConfirm={() => { if (closing) close.mutate(closing.id); }}
/>
