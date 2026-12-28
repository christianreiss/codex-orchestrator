<script lang="ts">
  /** Browser: does it work, who uses it, and its screen, which an operator can take over. */
  import { onDestroy } from "svelte";
  import MapPin from "@lucide/svelte/icons/map-pin";
  import { createMutation } from "@tanstack/svelte-query";
  import { browserChangeMutation, browserStateQuery, browserTasksQuery, closeBrowserTaskMutation, releaseTakeover, startTakeover, type BrowserTakeover, type BrowserTask } from "#lib/api/browser.ts";
  import BrowserPlaceSheet from "#lib/components/browser/BrowserPlaceSheet.svelte";
  import BrowserScreen from "#lib/components/browser/BrowserScreen.svelte";
  import BrowserTasks from "#lib/components/browser/BrowserTasks.svelte";
  import { browserReason, browserVerdict, installSteps, INSTALL_COMMAND, needsInstall, taskOwner } from "#lib/components/browser/browser-words.ts";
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
  let placeOpen = $state(false);
  let closing = $state<BrowserTask | null>(null);
  const change = browserChangeMutation();
  const close = closeBrowserTaskMutation(() => { if (closing?.id === place.values.task) place.values.task = ""; closing = null; });

  /** Null while watching. A takeover without a tab has no lock: the operator only signs in somewhere. */
  let control = $state<{ takeover: BrowserTakeover | null } | null>(null);
  const take = createMutation<BrowserTakeover | null, Error, number | null>(() => ({ mutationFn: async (tab) => (tab === null ? null : startTakeover(tab)), onSuccess: (takeover) => (control = { takeover }) }));
  const give = createMutation<unknown, Error, string>(() => ({ mutationFn: releaseTakeover, onSuccess: () => (control = null) }));
  function giveBack(): void {
    if (control?.takeover) give.mutate(control.takeover.id);
    else control = null;
  }
  /** The screen ended by itself. Giving back what is already back is harmless, a tab left locked is not. */
  function ended(): void {
    if (control?.takeover) void releaseTakeover(control.takeover.id).catch(() => {});
    control = null;
  }
  // Leaving the page gives the browser back; a closed window does so on the server after half a minute.
  onDestroy(() => { if (control?.takeover) void releaseTakeover(control.takeover.id).catch(() => {}); });
</script>

<PageShell
  title="Browser"
  verdict={browser && !status.isError ? browserVerdict(browser, list.data?.tasks) : null}
  width="wide"
  inlineActions
  toggle={browser ? { label: "Agents may use the browser", checked: browser.enabled, disabled: !canControl || change.isPending, disabledReason: canControl ? undefined : "Changes need browser.control.", hint: "Off hides it from every agent. Its logins stay.", onChange: (enabled) => change.mutate({ enabled }) } : undefined}
>
  {#snippet actions()}
    {#if canControl && browser}<IconAction label="Where the browser runs" onclick={() => (placeOpen = true)}><MapPin aria-hidden="true" /></IconAction>{/if}
    {#if canControl && works}
      {#if control}<Button id={buttonId} disabled={give.isPending} onclick={giveBack}>{give.isPending ? "Giving back…" : "Give back"}</Button>
      {:else}<Button id={buttonId} disabled={take.isPending} onclick={() => take.mutate(selected?.tabs.at(-1)?.tab_id ?? null)}>{take.isPending ? "Taking over…" : "Take over"}</Button>{/if}
    {/if}
  {/snippet}

  {#if status.isPending}<StateBlock state="loading" message="Loading the browser" />
  {:else if status.isError}<StateBlock state={browser ? "stale" : "error"} message={browser ? "Could not refresh the browser" : "Could not load the browser"} cause={status.error} onRetry={() => void status.refetch()} retryLabel="Retry browser" />{/if}
  {#if change.error}<StateBlock state="error" message="Could not change the browser" cause={change.error} />{/if}

  {#if browser}
    {#if !canControl}<ReadOnly needs="browser.control" />{/if}
    {#if installing}
      <Section title="Install the browser">
        <div class="max-w-[48rem] space-y-5">
          {#if canControl}<ReadonlyCodeBlock label="Run this on the server" value={INSTALL_COMMAND} rows={1} />{/if}
          <LiveSteps label="Browser installation" steps={installSteps(browser)} />
        </div>
      </Section>
    {:else if !works}
      <Notice tone={browser.enabled ? "warning" : "neutral"} title={browserReason(browser.reason)} description={browser.source === "local" ? "See `bin/install.sh browser status` on the server." : (browser.remote_url ?? undefined)}>
        {#snippet action()}{#if canControl && browser.source === "remote"}<Button variant="outline" size="sm" onclick={() => (placeOpen = true)}>Check address and token</Button>{/if}{/snippet}
      </Notice>
    {:else if !browser.enabled}
      <Notice title="Agents do not see the browser yet" description="Sign in where they should work, then turn it on.">
        {#snippet action()}{#if canControl}<Button variant="outline" size="sm" disabled={change.isPending} onclick={() => change.mutate({ enabled: true })}>Turn it on</Button>{/if}{/snippet}
      </Notice>
    {/if}

    {#if canControl && works}
      {#if take.error}<StateBlock state="error" message="Could not take the browser over" cause={take.error} />{/if}
      {#if give.error}<StateBlock state="error" message="Could not give the browser back" cause={give.error} onRetry={giveBack} />{/if}
      <div class="grid grid-cols-1 items-start gap-8 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div class="space-y-3">
          {#if control}<p class="text-body font-medium" role="status">{control.takeover && selected ? `You control the tab of ${taskOwner(selected)}. The agent waits.` : "You control the browser."}</p>{/if}
          <BrowserScreen control={control !== null} task={selected?.id} takeover={control?.takeover?.id} onLeave={() => document.getElementById(buttonId)?.focus()} onEnded={ended} />
        </div>
        <Section title="Tasks">
          <BrowserTasks tasks={list.data?.tasks} loading={list.isPending} error={list.error ?? null} selected={selected?.id ?? ""} onSelect={(id) => { if (!control) place.values.task = id; }} onClose={(task) => { close.reset(); closing = task; }} onRetry={() => void list.refetch()} />
        </Section>
      </div>
    {/if}
  {/if}
</PageShell>

{#if browser}<BrowserPlaceSheet open={placeOpen} state={browser} onClose={() => (placeOpen = false)} />{/if}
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
