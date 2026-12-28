<script lang="ts">
  /** Projects and conversations: one search for titles and messages, pinned first, then Today and Earlier, each with its menu. */
  import Archive from "@lucide/svelte/icons/archive";
  import ArrowLeft from "@lucide/svelte/icons/arrow-left";
  import Brain from "@lucide/svelte/icons/brain";
  import CalendarClock from "@lucide/svelte/icons/calendar-clock";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import Pin from "@lucide/svelte/icons/pin";
  import SquarePen from "@lucide/svelte/icons/square-pen";
  import X from "@lucide/svelte/icons/x";
  import { createInfiniteQuery, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import BrandMark from "#lib/components/brand/BrandMark.svelte";
  import { StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { chatApi, chatKeys, type Conversation } from "#lib/api/chat.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { attachments, chatUi } from "./state.svelte.ts";
  import { useUnread } from "./unread.svelte.ts";
  import { EXPORTS, exportConversation, type ExportFormat } from "#lib/chat/export.ts";
  import MoveDialog from "./MoveDialog.svelte";
  import ProjectsNav from "./ProjectsNav.svelte";
  import SearchHits from "./SearchHits.svelte";

  let { heading = false }: { heading?: boolean } = $props();
  const qc = useQueryClient();
  const inProject = $derived(page.url.pathname.includes("/chat/project/"));
  const current = $derived(inProject ? null : (page.params as { id?: string }).id ?? null);
  const may = $derived($authStore.can("chat.use"));
  const status = createQuery(() => ({ queryKey: chatKeys.status, queryFn: chatApi.status, enabled: may, retry: false }));
  const on = $derived(may && !!status.data?.enabled);

  const unread = useUnread(() => current);

  let search = $state("");
  let query = $state("");
  let archived = $state(false);
  $effect(() => {
    const next = search.trim();
    const timer = setTimeout(() => (query = next), next ? 200 : 0);
    return () => clearTimeout(timer);
  });
  const list = createInfiniteQuery(() => ({
    queryKey: chatKeys.list(archived, query),
    queryFn: ({ pageParam }) => chatApi.list(archived, query, pageParam),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.next_cursor,
    enabled: on,
  }));
  const rows = $derived(list.data?.pages.flatMap((p) => p.conversations) ?? []);
  const groups = $derived.by(() => {
    const midnight = new Date().setHours(0, 0, 0, 0);
    return [
      { label: "Pinned", rows: rows.filter((c) => c.pinned) },
      { label: "Today", rows: rows.filter((c) => !c.pinned && Date.parse(c.updated_at) >= midnight) },
      { label: "Earlier", rows: rows.filter((c) => !c.pinned && Date.parse(c.updated_at) < midnight) },
    ].filter((g) => g.rows.length);
  });

  let failed = $state<{ id: string; text: string } | null>(null);
  async function patch(conversation: Conversation, change: { title?: string; pinned?: boolean; archived?: boolean }) {
    failed = null;
    try { await chatApi.update(conversation.id, change); }
    catch (cause) { failed = { id: conversation.id, text: `Not saved: ${cause instanceof Error ? cause.message : "the server refused"}` }; }
    await qc.invalidateQueries({ queryKey: chatKeys.all });
  }

  async function save(conversation: Conversation, format: ExportFormat) {
    failed = null;
    try { await exportConversation(conversation.id, conversation.title, format); }
    catch (cause) { failed = { id: conversation.id, text: `Not exported: ${cause instanceof Error ? cause.message : "the server refused"}` }; }
  }
  let moving = $state<Conversation | null>(null);
  let moveOpen = $state(false);

  let renaming = $state<string | null>(null);
  let name = $state("");
  function rename(conversation: Conversation) {
    name = conversation.title;
    renaming = conversation.id;
  }
  function saveName(conversation: Conversation) {
    if (renaming !== conversation.id) return;
    renaming = null;
    if (name.trim() && name.trim() !== conversation.title) void patch(conversation, { title: name.trim() });
  }

  let deleting = $state<Conversation | null>(null);
  let asking = $state(false);
  let removing = $state(false);
  let removeError = $state("");
  async function remove() {
    const gone = deleting!;
    removing = true;
    removeError = "";
    try {
      await chatApi.remove(gone.id);
      asking = false;
      delete attachments[gone.id];
      if (current === gone.id) await goto(resolve("chat"));
      qc.removeQueries({ queryKey: chatKeys.conversation(gone.id) });
      await qc.invalidateQueries({ queryKey: chatKeys.lists });
    } catch (cause) {
      removeError = cause instanceof Error ? cause.message : "Could not delete";
    }
    removing = false;
  }

  const close = () => (chatUi.list = false);
  const line = "flex min-h-9 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-body outline-hidden transition-colors duration-operator hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11";
</script>

<div class="flex h-full min-h-0 flex-col pt-[env(safe-area-inset-top)]">
  <div class="flex h-13 shrink-0 items-center gap-2 px-4">
    <BrandMark class="h-6 w-6 shrink-0" />
    <svelte:element this={heading ? "h1" : "p"} class="min-w-0 flex-1 truncate text-body font-semibold">Iris Chat</svelte:element>
    <Button variant="ghost" size="icon" class="md:hidden pointer-coarse:h-11 pointer-coarse:w-11" aria-label="Close the list" onclick={close}><X class="h-5 w-5" aria-hidden="true" /></Button>
  </div>
  <div class="shrink-0 space-y-1.5 px-3 pb-2">
    <a href={resolve("chat")} class={cn(line, "font-medium")} onclick={close}><SquarePen class="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />New chat</a>
    {#if on && (rows.length || search || archived)}<Input type="search" aria-label="Search chats" placeholder="Search chats" bind:value={search} />{/if}
  </div>

  <nav class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3" aria-label="Conversations">
    {#if on && !archived && !query}<ProjectsNav />{/if}
    {#if archived}<h2 class="px-2.5 pb-1 pt-2 text-h3">Archived</h2>{/if}
    {#if !on}
      <!-- The conversation pane says why. -->
    {:else if list.isError && !list.data}
      <StateBlock state="error" message="Could not load conversations" cause={list.error} onRetry={() => void list.refetch()} />
    {:else if !list.data}
      <StateBlock state="loading" message="Loading conversations" rows={5} tail={false} />
    {:else if !rows.length}
      <p class="px-2.5 py-3 text-body-sm text-muted-foreground">{query ? `No title matches “${query}”.` : archived ? "Nothing is archived." : "Your conversations appear here."}</p>
    {/if}
    {#each groups as group (group.label)}
      <h2 class="px-2.5 pb-1 pt-3 text-caption text-muted-foreground" id="chat-group-{group.label}">{group.label}</h2>
      <ul class="space-y-px" aria-labelledby="chat-group-{group.label}">
        {#each group.rows as conversation (conversation.id)}
          {@const fresh = conversation.unread && !(current === conversation.id && unread.looking)}
          <li class="group/row relative">
            {#if renaming === conversation.id}
              <form onsubmit={(event) => { event.preventDefault(); saveName(conversation); }}>
                <Input {@attach (node: HTMLInputElement) => { node.focus(); node.select(); }} aria-label="Conversation name" bind:value={name} maxlength={200}
                  onblur={() => saveName(conversation)} onkeydown={(event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); renaming = null; } }} />
              </form>
            {:else}
              <div class={cn("flex items-center rounded-md transition-colors duration-operator", current === conversation.id ? "bg-card shadow-panel" : "hover:bg-foreground/5")}>
                <a href={resolve(`chat/${conversation.id}`)} class="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md pl-2.5 text-body outline-hidden focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11" aria-current={current === conversation.id ? "page" : undefined} onclick={close}>
                  {#if conversation.running}<span class="live-dot" aria-hidden="true"></span><span class="sr-only">Answering: </span>{/if}
                  <span class={cn("min-w-0 truncate", fresh && "font-semibold")}>{conversation.title || "New chat"}</span>
                  {#if fresh}<span class="ml-auto h-2 w-2 shrink-0 rounded-full bg-primary" aria-hidden="true" data-unread></span><span class="sr-only">, unread</span>{/if}
                </a>
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger class="grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground opacity-0 outline-hidden hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/row:opacity-100 data-[state=open]:opacity-100 pointer-coarse:h-11 pointer-coarse:w-11 pointer-coarse:opacity-100" aria-label={`Options for ${conversation.title || "New chat"}`}><Ellipsis class="h-4 w-4" aria-hidden="true" /></DropdownMenu.Trigger>
                  <DropdownMenu.Content align="end" class="w-48" onCloseAutoFocus={(event: Event) => { if (renaming) event.preventDefault(); }}>
                    <DropdownMenu.Item onSelect={() => rename(conversation)}>Rename</DropdownMenu.Item>
                    <DropdownMenu.Item onSelect={() => void patch(conversation, { pinned: !conversation.pinned })}>{conversation.pinned ? "Unpin" : "Pin"}</DropdownMenu.Item>
                    <DropdownMenu.Item onSelect={() => void patch(conversation, { archived: !conversation.archived })}>{conversation.archived ? "Unarchive" : "Archive"}</DropdownMenu.Item>
                    <DropdownMenu.Item onSelect={() => { moving = conversation; moveOpen = true; }}>Move to project…</DropdownMenu.Item>
                    <DropdownMenu.Separator />
                    <DropdownMenu.Group>
                      <DropdownMenu.Label>Export as</DropdownMenu.Label>
                      {#each EXPORTS as entry (entry.format)}<DropdownMenu.Item onSelect={() => void save(conversation, entry.format)}>{entry.label}</DropdownMenu.Item>{/each}
                    </DropdownMenu.Group>
                    <DropdownMenu.Separator />
                    <DropdownMenu.Item onSelect={() => { deleting = conversation; removeError = ""; asking = true; }}>Delete…</DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Root>
              </div>
            {/if}
            {#if failed?.id === conversation.id}<p class="px-2.5 text-body-sm text-destructive" role="alert">{failed.text}</p>{/if}
          </li>
        {/each}
      </ul>
    {/each}
    {#if on && !archived}<SearchHits {search} />{/if}
    {#if list.hasNextPage}<Button variant="ghost" size="sm" class="mt-2 w-full" disabled={list.isFetchingNextPage} onclick={() => void list.fetchNextPage()}>Show more</Button>{/if}
  </nav>

  <div class="shrink-0 space-y-px border-t px-3 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-2">
    {#if on}
      <a href={resolve("chat/scheduled")} class={line} aria-current={page.url.pathname.endsWith("/chat/scheduled") ? "page" : undefined} onclick={close}><CalendarClock class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />Scheduled</a>
      <button type="button" class={line} aria-pressed={archived} onclick={() => (archived = !archived)}><Archive class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />{archived ? "Show current" : "Archived"}</button>
      <button type="button" class={line} onclick={() => { close(); chatUi.memory = true; }}><Brain class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />Chat settings</button>
    {/if}
    <a href={resolve("dashboard")} class={cn(line, "text-muted-foreground hover:text-foreground")}><ArrowLeft class="h-4 w-4 shrink-0" aria-hidden="true" />Back to console</a>
  </div>
</div>

<MoveDialog bind:open={moveOpen} conversation={moving} />
<ConfirmDialog bind:open={asking} title="Delete conversation?" description={deleting ? `“${deleting.title || "New chat"}” is deleted with its messages and files. This cannot be undone.` : ""} confirmLabel="Delete conversation" destructive busy={removing} error={removeError} onConfirm={remove} />
