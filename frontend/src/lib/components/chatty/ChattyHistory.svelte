<script lang="ts" module>
  /** New chat goes through the panel, which asks once while a request still runs. */
  export async function newChat() {
    await goto(resolve("assistant?c=current"), { reset: false });
    window.dispatchEvent(new CustomEvent("codex:chatty-reset", { detail: "new" }));
  }
</script>

<script lang="ts">
  /**
   * The Chatty page: the conversations at the left, one of them at the right. The current one is the mounted
   * Chatty panel itself, lent this column through `dock.slot` (no second conversation or stream); an earlier one
   * is read once and shown read-only. Below lg either the list or a conversation shows, never both.
   */
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { tick, untrack } from "svelte";
  import { api, ApiError } from "#lib/api/client.ts";
  import {
    CHATTY_HISTORY,
    chattyKeys,
    deleteChattyConversation,
    fetchChattyConversation,
    fetchChattyConversations,
    fetchChattySession,
    type ChattyConversationSummary,
    type ChattyEvent,
  } from "#lib/api/chatty.ts";
  import PaneHeader from "#lib/components/agents/PaneHeader.svelte";
  import { IconAction, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { listTime } from "#lib/portal/grouping.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatDateTime, toDate } from "#lib/utils/format.ts";
  import { conversationFrames, focusFirstNew, isPlainClick } from "./elements";
  import { chattyDock as dock } from "./dock.svelte";
  import { DELETE_KEPT as KEPT, DRAFT_STAYS, proposalExpired, requestState } from "./presentation";
  import { ProposalCards } from "./proposals.svelte";
  import ChattyMascot from "./ChattyMascot.svelte";
  import ChattyTimeline from "./ChattyTimeline.svelte";
  import OlderMessages from "./OlderMessages.svelte";
  import Info from "@lucide/svelte/icons/info";
  import Trash2 from "@lucide/svelte/icons/trash-2";

  const qc = useQueryClient();
  const list = createQuery(() => ({ queryKey: chattyKeys.conversations, queryFn: fetchChattyConversations, retry: false, refetchOnWindowFocus: true }));
  const current = $derived(list.data?.generation ?? null);
  /** The panel's own session query (same key, read from its cache): the current row says when its request needs the operator. */
  const session = createQuery(() => ({ queryKey: [...chattyKeys.session, $authStore.user?.id], queryFn: () => fetchChattySession(), enabled: false }));
  let clock = $state(Date.now());
  $effect(() => {
    clock = Date.now();
    const timer = setInterval(() => { clock = Date.now(); }, 15_000);
    return () => clearInterval(timer);
  });
  /** The same expiry the panel shows, so the row never says "Needs your OK" beside "The proposal expired". */
  const currentState = $derived(requestState(session.data?.active, proposalExpired(session.data?.events ?? [], session.data?.active, clock)));
  const conversations = $derived(list.data?.conversations ?? []);
  /** "Delete all" only when there is something to delete: an archived conversation, or a current one with messages. */
  const deletable = $derived(conversations.some((c) => !c.current) || (session.data?.events.length ?? 0) > 0);
  /** `?c=<generation>` opens one conversation; `?c=current` (or nothing, beside the directory) the current one. */
  const param = $derived(page.url.searchParams.get("c"));
  const chosen = $derived(param && /^\d+$/.test(param) ? Number(param) : null);
  const viewing = $derived(chosen ?? current);
  /** The panel keeps its own session, so the current conversation stays reachable even when the list fails to load. */
  const showingCurrent = $derived((viewing !== null && viewing === current) || (chosen === null && list.isError));
  /** On narrow screens a conversation replaces the directory only when one was chosen. */
  const conversationOpen = $derived(param !== null);
  /** At lg and up the directory and a conversation show side by side. */
  let wide = $state(false);
  $effect(() => {
    const query = window.matchMedia("(min-width: 1024px)");
    wide = query.matches;
    const change = (event: MediaQueryListEvent) => { wide = event.matches; };
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  });

  /** With nothing to choose from, a narrow screen opens the current conversation, whose start says what Chatty is for. */
  $effect(() => {
    if (!wide && !busy && param === null && list.data && !conversations.length) void goto(resolve("assistant?c=current"), { replace: true, reset: false });
  });

  const archived = createQuery(() => ({
    queryKey: [...chattyKeys.conversations, viewing],
    queryFn: () => fetchChattyConversation(viewing!),
    enabled: viewing !== null && !showingCurrent,
    retry: false,
  }));
  let older = $state<{ generation: number; events: ChattyEvent[]; hasOlder: boolean }>({ generation: 0, events: [], hasOlder: false });
  let olderError = $state<string | null>(null);
  /** More pages exist while the last page read (the first, or the last older one) said so. */
  // A conversation that turns out to be gone also leaves the directory.
  $effect(() => {
    if (archived.error instanceof ApiError && archived.error.status === 404) void qc.invalidateQueries({ queryKey: chattyKeys.conversations, exact: true });
  });
  const hasOlder = $derived(older.generation === viewing ? older.hasOlder : !!archived.data?.has_older);
  const archivedEvents = $derived([...(older.generation === viewing ? older.events : []), ...(archived.data?.events ?? [])]);
  let loadingOlder = $state(false);
  let archiveEl = $state<HTMLDivElement>();
  // Another conversation was opened: a page still loading for the previous one no longer counts.
  $effect(() => { void viewing; untrack(() => { loadingOlder = false; olderError = null; }); });
  async function loadOlder() {
    const generation = viewing;
    if (generation === null || !archivedEvents.length) return;
    loadingOlder = true; olderError = null;
    const before = conversationFrames(archiveEl);
    try {
      const data = await fetchChattyConversation(generation, archivedEvents[0]!.id);
      if (viewing !== generation) return;
      older = { generation, events: [...data.events, ...(older.generation === generation ? older.events : [])], hasOlder: !!data.has_older };
      await tick(); focusFirstNew(archiveEl, before);
    } catch (e) { if (viewing === generation) olderError = e instanceof Error ? e.message : "Chatty couldn't load older messages."; }
    finally { if (viewing === generation) loadingOlder = false; }
  }
  const proposals = new ProposalCards();

  // The current conversation: this column becomes the panel's slot while it is shown.
  let slot = $state<HTMLDivElement>();
  $effect(() => {
    if (!showingCurrent || !slot) return;
    dock.slot = slot;
    return () => { if (dock.slot === slot) dock.slot = null; };
  });

  /** Today first, then earlier days, each by its last message. */
  const groups = $derived.by(() => {
    const today = new Date().toDateString();
    const isToday = (c: ChattyConversationSummary) => toDate(c.updated_at)?.toDateString() === today;
    return [
      { label: "Today", items: conversations.filter((c) => isToday(c)) },
      { label: "Earlier", items: conversations.filter((c) => !isToday(c)) },
    ].filter((g) => g.items.length);
  });

  let conversationEl = $state<HTMLElement>();
  function open(event: MouseEvent, generation: number | "current") {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    void goto(resolve(`assistant?c=${generation}`), { reset: false }).then(async () => {
      // Below lg the list hides once a conversation opens: the focus moves over to it.
      if (wide) return;
      await tick();
      conversationEl?.focus();
      focusName();
    });
  }
  /** The conversation's name takes the focus once it has loaded, unless the operator has moved on. */
  function focusName() { if (conversationEl && document.activeElement === conversationEl) conversationEl.querySelector<HTMLElement>("header h2")?.focus(); }
  $effect(() => { if (showingCurrent ? dock.slot : archived.data) void tick().then(focusName); });
  /** The way back below lg. */
  async function backToList() {
    await goto(resolve("assistant"), { reset: false });
    await tick();
    directoryHeading?.focus();
  }

  let deleting = $state<ChattyConversationSummary | null>(null);
  let deleteOpen = $state(false);
  let deleteAllOpen = $state(false);
  let busy = $state(false);
  let failure = $state<string | null>(null);
  let deleted = $state("");
  let directoryHeading = $state<HTMLHeadingElement>();
  /** On a narrow screen a delete can empty the list (read from the cache, which is ahead of the view): the current conversation opens instead. */
  const emptied = () => !wide && qc.getQueryData<{ conversations: unknown[] }>(chattyKeys.conversations)?.conversations.length === 0;
  const afterDelete = () => goto(resolve(emptied() ? "assistant?c=current" : "assistant"), { reset: false });
  /** After a delete the dialog's trigger is gone: the outcome is announced, and the focus goes to what shows now. */
  async function settle(outcome: string) {
    deleted = ""; await tick(); deleted = outcome; await tick();
    if (wide || !conversationOpen) return directoryHeading?.focus();
    conversationEl?.focus();
    focusName();
  }
  async function confirmDelete() {
    if (!deleting) return;
    busy = true; failure = null;
    try {
      await deleteChattyConversation(deleting.generation);
      const was = deleting.generation;
      deleteOpen = false; deleting = null;
      await qc.invalidateQueries({ queryKey: ["chatty"] });
      if (chosen === was || emptied()) await afterDelete();
      await settle("Conversation deleted.");
    } catch (e) { failure = e instanceof Error ? e.message : "The conversation was not deleted."; }
    finally { busy = false; }
  }
  async function confirmDeleteAll() {
    busy = true; failure = null;
    try {
      await api.delete("/admin/chatty/session");
      deleteAllOpen = false;
      await qc.invalidateQueries({ queryKey: ["chatty"] });
      await afterDelete();
      await settle("All conversations deleted.");
    } catch (e) { failure = e instanceof Error ? e.message : "The history was not deleted."; }
    finally { busy = false; }
  }
  function ask(item: ChattyConversationSummary) { deleting = item; failure = null; deleteOpen = true; }
  function navigate(event: MouseEvent, target: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    void goto(resolve(target.slice(1)));
  }
</script>

{#snippet when(at: string)}<time class="whitespace-nowrap" datetime={at} title={formatDateTime(at)} aria-label={formatDateTime(at)}>{listTime(at)}</time>{/snippet}

<p class="sr-only" role="status">{deleted}</p>
<div class="chatty-history grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] lg:grid-cols-[clamp(min(18rem,40%),24vw,22rem)_minmax(0,1fr)]">
  <section class={cn("min-h-0 min-w-0 flex-col lg:flex lg:border-r", conversationOpen ? "hidden" : "flex")} aria-labelledby="chatty-directory-heading">
    <h2 bind:this={directoryHeading} id="chatty-directory-heading" tabindex="-1" class="sr-only">Conversations</h2>
    <div class="min-h-0 flex-1 overflow-y-auto px-[max(calc(min(1rem,5vw)-0.75rem),0.25rem)] pb-3 pt-1 md:px-3 lg:pl-5 lg:pr-2">
      {#if list.isPending}
        <div class="p-3"><StateBlock state="loading" rows={4} /></div>
      {:else if list.isError && !list.data}
        <div class="space-y-2 p-3">
          <StateBlock state="error" message="Chatty couldn't load your conversations." cause={list.error} onRetry={() => void list.refetch()} />
          <!-- Below lg the conversation column is hidden beside the list; the current conversation loads on its own. -->
          <a href={resolve("assistant?c=current")} class="link text-body lg:hidden" onclick={(e) => open(e, "current")}>Open the current conversation</a>
        </div>
      {:else if !conversations.length}
        <p class="px-3 pt-4 text-body text-muted-foreground">No conversations yet.</p>
      {:else}
        {#if list.isError}<p class="flex flex-wrap items-center gap-x-2 px-3 pt-3 text-body-sm text-muted-foreground" role="status">Couldn't refresh this list.<button type="button" class="link" onclick={() => void list.refetch()}>Retry</button></p>{/if}
        {#each groups as group (group.label)}
          <h3 class="section-label px-3 pb-1 pt-4">{group.label}</h3>
          <ul>
            {#each group.items as item (item.generation)}
              <!-- Below lg the list stands alone: no row is "open" until one is chosen. -->
              {@const selected = viewing === item.generation && (conversationOpen || wide)}
              <li class={cn("group/row relative rounded-lg transition-colors duration-operator", selected ? "bg-accent" : "hover:bg-muted")}>
                <a href={resolve(`assistant?c=${item.current ? "current" : item.generation}`)} class={cn("block rounded-lg px-3 py-2.5 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", !item.current && "pointer-coarse:pr-14")} aria-current={selected ? "page" : undefined} onclick={(e) => open(e, item.current ? "current" : item.generation)}>
                  <span class="flex items-baseline gap-x-2">
                    <span class={cn("min-w-0 flex-1 truncate text-body", item.current && "font-medium")} title={item.title}>{item.title}</span>
                    <span class={cn("shrink-0 text-caption font-normal tabular-nums text-muted-foreground", !item.current && "transition-opacity duration-operator pointer-fine:group-focus-within/row:opacity-0 pointer-fine:group-hover/row:opacity-0")}>{@render when(item.updated_at)}</span>
                  </span>
                  {#if item.current}
                    <span class="block truncate text-body-sm text-muted-foreground">Current{#if currentState}{" · "}<span class={cn(currentState.tone === "attention" && "font-medium text-warning")}>{currentState.label}</span>{/if}</span>
                  {/if}
                </a>
                {#if !item.current}
                  <!-- Under the pointer it takes the place of the time. -->
                  <span class="row-actions absolute inset-y-0 right-1.5"><IconAction label={`Delete conversation: ${item.title}`} size="sm" onclick={() => ask(item)}><Trash2 />{#snippet tip()}Delete{/snippet}</IconAction></span>
                {/if}
              </li>
            {/each}
          </ul>
        {/each}
      {/if}
    </div>
    {#if deletable}
      <div class="flex shrink-0 items-center justify-between gap-2 border-t px-[min(1rem,5vw)] py-1.5 md:px-6 lg:pl-8 lg:pr-5">
        <Button variant="ghost" size="sm" class="-ml-2.5 text-muted-foreground hover:text-destructive" onclick={() => { failure = null; deleteAllOpen = true; }}>Delete all conversations…</Button>
        <InfoTip label="How long conversations are kept" class="min-w-6 justify-center text-muted-foreground hover:text-foreground"><Info class="h-4 w-4" aria-hidden="true" />{#snippet content()}<p>Chatty keeps your last {CHATTY_HISTORY.limit} conversations for {CHATTY_HISTORY.days} days. Only you can read them.</p>{/snippet}</InfoTip>
      </div>
    {/if}
  </section>

  <section bind:this={conversationEl} tabindex="-1" class={cn("min-h-0 min-w-0 flex-col outline-hidden lg:flex", conversationOpen ? "flex" : "hidden")} aria-label={showingCurrent ? "Current conversation" : "Archived conversation"}>
    {#if showingCurrent}
      <div bind:this={slot} class="flex min-h-0 flex-1 flex-col"></div>
    {:else if archived.data}
      {@const data = archived.data}
      <PaneHeader title={data.title} onback={() => void backToList()}>
        {#snippet lead()}<span class="grid h-10 w-10 place-items-center"><ChattyMascot size={32} /></span>{/snippet}
        {#snippet line()}<span title={`Started ${formatDateTime(data.created_at)}`}>Archived</span><span aria-hidden="true">·</span><span>last message <Timestamp value={data.updated_at} /></span>{/snippet}
        {#snippet actions()}<IconAction label="Delete conversation…" onclick={() => ask(conversations.find((c) => c.generation === data.generation) ?? { generation: data.generation, title: data.title, current: false, created_at: data.created_at, updated_at: data.updated_at })}><Trash2 /></IconAction>{/snippet}
      </PaneHeader>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (the conversation scrolls, also with the arrow keys) -->
      <div bind:this={archiveEl} tabindex="0" role="region" aria-label="Messages" class="@container/chat relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-[min(1rem,5vw)] pb-6 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-6">
        {#if hasOlder}<OlderMessages loading={loadingOlder} failed={!!olderError} onload={() => void loadOlder()} />{/if}
        <ChattyTimeline events={archivedEvents} active={null} canSend={false} clock={Date.now()} {proposals} readOnly onNavigate={navigate} />
      </div>
      <div class="shrink-0 px-[min(1rem,5vw)] pb-[max(1rem,env(safe-area-inset-bottom))] pt-2 sm:px-6">
        <div class="mx-auto flex max-w-[75ch] flex-wrap items-center gap-x-4 gap-y-2 rounded-xl bg-muted py-2 pl-4 pr-2">
          <p class="min-w-0 flex-1 basis-48 text-body text-muted-foreground" role="note">Read-only archive. Links still open.</p>
          <Button variant="outline" onclick={() => void newChat()}>Start a new chat</Button>
        </div>
      </div>
    {:else}
      <div class="p-6">
        {#if archived.isError}
          {@const missing = archived.error instanceof ApiError && archived.error.status === 404}
          <!-- A conversation known to be gone gets the way out as its action; Retry only where trying again can help. -->
          <StateBlock state="error" message={missing ? `Chatty couldn't find this conversation. It may have been deleted or be older than ${CHATTY_HISTORY.days} days.` : "Chatty couldn't open this conversation."} cause={archived.error} onRetry={missing ? undefined : () => void archived.refetch()} />
          <Button href={resolve("assistant?c=current")} variant="outline" class="mt-3" onclick={(e: MouseEvent) => open(e, "current")}>Open the current conversation</Button>
        {:else}<StateBlock state="loading" rows={5} message="Loading the conversation" />{/if}
      </div>
    {/if}
  </section>
</div>

<ConfirmDialog bind:open={deleteOpen} title="Delete this conversation?" description={deleting ? `“${deleting.title}” is removed from your history and cannot be restored. ${KEPT}` : undefined}
  confirmLabel="Delete conversation" destructive {busy} error={failure} onConfirm={confirmDelete} onClose={() => { deleting = null; }} />
<ConfirmDialog bind:open={deleteAllOpen} title="Delete all conversations?" description={`The current conversation and every archived one are deleted for your account, on every device, and cannot be restored. A running request stops. ${KEPT} ${DRAFT_STAYS}`}
  confirmLabel="Delete all conversations" destructive {busy} error={failure} onConfirm={confirmDeleteAll} />
