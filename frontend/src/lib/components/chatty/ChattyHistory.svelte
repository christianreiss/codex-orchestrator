<script lang="ts">
  /**
   * The Chatty page (/admin/assistant): a 16rem conversation directory beside
   * the conversation. The current conversation is the one mounted Chatty panel,
   * lent this column through `dock.slot` (no second conversation or stream);
   * an archived conversation is read once and shown read-only. Narrow screens
   * show the directory or a conversation, never both.
   */
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { api } from "#lib/api/client.ts";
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
  import { formatDateTime, formatTime, toDate } from "#lib/utils/format.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { tick, untrack } from "svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { DELETE_KEPT as KEPT, DRAFT_STAYS, proposalExpired, requestState } from "./presentation";
  import { authStore } from "#lib/stores/auth.ts";
  import { ApiError } from "#lib/api/client.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { StateBlock } from "#lib/components/page/index.ts";
  import { conversationFrames, focusFirstNew, isPlainClick } from "./elements";
  import { chattyDock as dock } from "./dock.svelte";
  import { ProposalCards } from "./proposals.svelte";
  import ChattyTimeline from "./ChattyTimeline.svelte";
  import ArrowLeft from "@lucide/svelte/icons/arrow-left";
  import Archive from "@lucide/svelte/icons/archive";
  import SquarePen from "@lucide/svelte/icons/square-pen";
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

  /** Today first, then earlier days, each by its last message; the current conversation leads its group. */
  const groups = $derived.by(() => {
    const today = new Date().toDateString();
    const isToday = (c: ChattyConversationSummary) => toDate(c.updated_at)?.toDateString() === today;
    return [
      { label: "Today", items: conversations.filter((c) => isToday(c)) },
      { label: "Earlier", items: conversations.filter((c) => !isToday(c)) },
    ].filter((g) => g.items.length);
  });
  const sameDay = (at: string) => toDate(at)?.toDateString() === new Date().toDateString();

  function open(event: MouseEvent, generation: number | "current") {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    void goto(resolve(`assistant?c=${generation}`), { reset: false }).then(async () => {
      // Below lg the directory hides once a conversation opens: focus moves to the way back.
      if (wide) return;
      await tick();
      document.querySelector<HTMLElement>(".chatty-history .chatty-back")?.focus();
    });
  }
  /** New chat goes through the panel, which asks once while a request still runs. */
  async function newChat() {
    await goto(resolve("assistant?c=current"), { reset: false });
    window.dispatchEvent(new CustomEvent("codex:chatty-reset", { detail: "new" }));
  }

  let deleting = $state<ChattyConversationSummary | null>(null);
  let deleteOpen = $state(false);
  let deleteAllOpen = $state(false);
  let busy = $state(false);
  let failure = $state<string | null>(null);
  /** After a delete the dialog's trigger is gone: focus returns to the directory, and the outcome is announced. */
  let deleted = $state("");
  let directoryHeading = $state<HTMLHeadingElement>();
  async function confirmDelete() {
    if (!deleting) return;
    busy = true; failure = null;
    try {
      await deleteChattyConversation(deleting.generation);
      const was = deleting.generation;
      deleteOpen = false; deleting = null;
      await qc.invalidateQueries({ queryKey: ["chatty"] });
      if (chosen === was) await goto(resolve("assistant"), { reset: false });
      deleted = ""; await tick(); deleted = "Conversation deleted.";
      await tick(); directoryHeading?.focus();
    } catch (e) { failure = e instanceof Error ? e.message : "The conversation was not deleted."; }
    finally { busy = false; }
  }
  async function confirmDeleteAll() {
    busy = true; failure = null;
    try {
      await api.delete("/admin/chatty/session");
      deleteAllOpen = false;
      await qc.invalidateQueries({ queryKey: ["chatty"] });
      await goto(resolve("assistant"), { reset: false });
      deleted = ""; await tick(); deleted = "All conversations deleted.";
      await tick(); directoryHeading?.focus();
    } catch (e) { failure = e instanceof Error ? e.message : "The history was not deleted."; }
    finally { busy = false; }
  }
  function navigate(event: MouseEvent, target: string) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    void goto(resolve(target.slice(1)));
  }
</script>

{#snippet when(at: string)}<time datetime={at} title={formatDateTime(at)} aria-label={formatDateTime(at)}>{sameDay(at) ? formatTime(at) : formatDateTime(at)}</time>{/snippet}

<div class="chatty-history grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] overflow-hidden rounded-md border bg-card lg:grid-cols-[16rem_minmax(0,1fr)]">
  <section class="min-h-0 min-w-0 flex-col lg:flex lg:border-r {conversationOpen ? 'hidden' : 'flex'}" aria-labelledby="chatty-directory-heading">
    <div class="flex h-12 shrink-0 items-center gap-2 border-b px-3">
      <h2 bind:this={directoryHeading} id="chatty-directory-heading" tabindex="-1" class="flex-1 rounded text-body-sm font-medium focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">Conversations</h2>
      <p class="sr-only" role="status">{deleted}</p>
      <Button variant="outline" class="chatty-element" onclick={() => void newChat()}><SquarePen size={16} aria-hidden="true" />New chat</Button>
    </div>
    <div class="min-h-0 flex-1 overflow-y-auto p-1.5">
      {#if list.isPending}
        <StateBlock state="loading" rows={4} />
      {:else if list.isError && !list.data}
        <StateBlock state="error" message="Chatty couldn't load your conversations." cause={list.error} onRetry={() => void list.refetch()} />
        <!-- Below lg the conversation column is hidden beside the directory; the current conversation loads on its own. -->
        <a href={resolve("assistant?c=current")} class="chatty-element mt-2 inline-flex items-center px-2 py-2 text-body-sm text-primary underline-offset-4 hover:underline lg:hidden" onclick={(e) => open(e, "current")}>Open the current conversation</a>
      {:else if !conversations.length}
        <p class="px-2 py-3 text-body-sm text-muted-foreground">No conversations yet. When you start a new chat, the one before it is kept here.</p>
      {:else}
        {#if list.isError}
          <p class="flex flex-wrap items-center gap-x-2 px-2 pt-2 text-caption text-muted-foreground" role="status">Chatty couldn't refresh this list.
            <button type="button" class="chatty-element rounded text-primary underline-offset-4 hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onclick={() => void list.refetch()}>Retry</button></p>
        {/if}
        {#if !conversations.some((c) => !c.current)}
          <p class="px-2 pt-3 text-body-sm text-muted-foreground">Earlier conversations appear here after New chat.</p>
        {/if}
        {#each groups as group (group.label)}
          <h3 class="px-2 pb-1 pt-3 text-caption font-medium text-muted-foreground">{group.label}</h3>
          <ul class="space-y-0.5">
            {#each group.items as item (item.generation)}
              <!-- Below lg the directory stands alone: no row is "open" until one is chosen. -->
              {@const selected = viewing === item.generation && (conversationOpen || wide)}
              <li class="history-row group flex min-w-0 items-stretch rounded {selected ? 'bg-accent' : 'hover:bg-muted'}">
                <a href={resolve(`assistant?c=${item.current ? "current" : item.generation}`)} class="history-link min-w-0 flex-1 rounded px-2 py-1.5" aria-current={selected ? "page" : undefined}
                  onclick={(e) => open(e, item.current ? "current" : item.generation)}>
                  <span class="line-clamp-2 break-words text-body-sm {selected ? 'font-medium' : ''}">{item.title}</span>
                  <span class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-muted-foreground [&>*]:whitespace-nowrap">
                    {#if item.current}<Badge variant="secondary" class="px-1.5 py-0 text-caption">Current<span class="sr-only">,</span></Badge>{#if currentState}<span class="font-medium {currentState.tone === 'attention' ? 'text-primary' : 'text-foreground'}">{currentState.label}<span class="sr-only">,</span></span>{/if}{:else}<Archive size={12} class="shrink-0" aria-hidden="true" /><span class="sr-only">Archived,</span>{/if}
                    {@render when(item.updated_at)}
                  </span>
                </a>
                {#if !item.current}
                  <button type="button" class="history-delete chatty-icon-button shrink-0 self-center" aria-label={`Delete conversation: ${item.title}`} title="Delete this conversation"
                    onclick={() => { deleting = item; failure = null; deleteOpen = true; }}><Trash2 size={16} aria-hidden="true" /></button>
                {/if}
              </li>
            {/each}
          </ul>
        {/each}
      {/if}
    </div>
    {#if deletable}
      <div class="border-t px-3 py-2">
        <button type="button" class="chatty-element rounded text-body-sm text-destructive underline-offset-4 hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onclick={() => { failure = null; deleteAllOpen = true; }}>Delete all conversations…</button>
      </div>
    {/if}
  </section>

  <section class="min-h-0 min-w-0 flex-col lg:flex {conversationOpen ? 'flex' : 'hidden'}" aria-label={showingCurrent ? "Current conversation" : "Archived conversation"}>
    {#if conversationOpen}
      <div class="border-b px-2 py-1 lg:hidden">
        <a href={resolve("assistant")} class="chatty-back chatty-element inline-flex items-center gap-1.5 rounded px-2 py-1.5 text-body-sm text-primary underline-offset-4 hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
          onclick={(e) => { if (!isPlainClick(e)) return; e.preventDefault(); void goto(resolve("assistant"), { reset: false }).then(async () => { await tick(); directoryHeading?.focus(); }); }}><ArrowLeft size={16} aria-hidden="true" />All conversations</a>
      </div>
    {/if}
    {#if showingCurrent}
      <div bind:this={slot} class="flex min-h-0 flex-1 flex-col"></div>
    {:else if viewing === null}
      <div class="p-4"><StateBlock state="loading" rows={3} /></div>
    {:else if archived.isPending}
      <div class="history-measure px-3 py-4"><StateBlock state="loading" rows={6} /></div>
    {:else if archived.isError && !archived.data}
      {@const missing = archived.error instanceof ApiError && archived.error.status === 404}
      <div class="history-measure px-3 py-4">
        <!-- A conversation known to be gone gets the way out as its action; Retry only where trying again can help. -->
        <StateBlock state="error" message={missing ? `Chatty couldn't find this conversation. It may have been deleted or be older than ${CHATTY_HISTORY.days} days.` : "Chatty couldn't open this conversation."} cause={archived.error} onRetry={missing ? undefined : () => void archived.refetch()} />
        <Button href={resolve("assistant?c=current")} variant="outline" class="chatty-element mt-3" onclick={(e: MouseEvent) => open(e, "current")}>Open the current conversation</Button>
      </div>
    {:else if archived.data}
      {@const data = archived.data}
      <div class="min-h-0 flex-1 overflow-y-auto">
        <div class="history-measure px-3 py-4">
          <header class="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-2">
            <!-- A real basis lets "Delete conversation…" drop below the title on phones instead of squeezing it; hostnames break at their dots. -->
            <div class="min-w-0 grow basis-56">
              <h2 class="break-words text-h2 font-semibold">{#each data.title.split(".") as part, i (i)}{#if i > 0}.<wbr />{/if}{part}{/each}</h2>
              <p class="mt-0.5 flex flex-wrap gap-x-3 text-caption text-muted-foreground"><span>Started <span class="whitespace-nowrap">{@render when(data.created_at)}</span></span><span>Last message <span class="whitespace-nowrap">{@render when(data.updated_at)}</span></span></p>
            </div>
            <Button variant="outline" class="chatty-element" onclick={() => { deleting = conversations.find((c) => c.generation === data.generation) ?? { generation: data.generation, title: data.title, current: false, created_at: data.created_at, updated_at: data.updated_at }; failure = null; deleteOpen = true; }}>
              <Trash2 size={16} aria-hidden="true" />Delete conversation…
            </Button>
          </header>
          <p class="mt-3 flex items-start gap-2 rounded border bg-muted px-3 py-2 text-body-sm" role="note">
            <Archive size={16} class="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="min-w-0">Read-only archive: links still open, nothing can be sent or approved. To carry on, <button type="button" class="font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onclick={() => void newChat()}>start a new chat</button>.</span>
          </p>
          <div class="mt-2" bind:this={archiveEl}>
            {#if hasOlder}
              <Button variant="outline" class="chatty-element chatty-older mt-3" aria-disabled={loadingOlder} aria-busy={loadingOlder} onclick={() => { if (!(loadingOlder)) void loadOlder(); }}>{loadingOlder ? "Loading older messages…" : "Load older messages"}</Button>
              <p class="mt-1 text-body-sm text-destructive empty:hidden" role="status">{olderError ? "Older messages did not load. Try again." : ""}</p>
            {/if}
            <ChattyTimeline events={archivedEvents} active={null} canSend={false} clock={Date.now()} {proposals} readOnly onNavigate={navigate} />
          </div>
        </div>
      </div>
    {/if}
  </section>
</div>

<ConfirmDialog bind:open={deleteOpen} title="Delete this conversation?" description={deleting ? `“${deleting.title}” is removed from your history and cannot be restored. ${KEPT}` : undefined}
  confirmLabel="Delete conversation" destructive {busy} error={failure} onConfirm={confirmDelete} onClose={() => { deleting = null; }} />
<ConfirmDialog bind:open={deleteAllOpen} title="Delete all conversations?" description={`The current conversation and every archived one are deleted for your account, on every device, and cannot be restored. A running request stops. ${KEPT} ${DRAFT_STAYS}`}
  confirmLabel="Delete all conversations" destructive {busy} error={failure} onConfirm={confirmDeleteAll} />

<style>
  .history-measure { max-width: calc(75ch + 1.5rem); }
  .history-link:focus-visible { outline: 2px solid hsl(var(--ring)); outline-offset: -2px; }
  @media (any-pointer: coarse) { .history-link { min-height: 44px; } }
</style>
