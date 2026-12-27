<script lang="ts">
  /**
   * Finds text in the messages themselves, in rooms and direct chats. It runs when asked, never while
   * typing: each search decrypts up to 2000 messages on the server. `query` is what the list's search
   * field holds; opening the sheet searches for it at once.
   */
  import { untrack } from "svelte";
  import Info from "@lucide/svelte/icons/info";
  import SearchIcon from "@lucide/svelte/icons/search";
  import XIcon from "@lucide/svelte/icons/x";
  import { StateBlock, SegmentedControl } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import InfoTip from "#lib/components/ui/tooltip/info-tip.svelte";
  import { expectSearchPage } from "#lib/api/answer-shape.ts";
  import { api } from "#lib/api/client.ts";
  import { highlightSegments, searchPath, type SearchHit, type SearchPage } from "#lib/portal/room-annotations.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatDateTime } from "#lib/utils/format.ts";

  type Scope = "all" | "rooms" | "direct";
  type Props = { open?: boolean; query?: string; onroom: (id: string) => void; onclient: (id: string) => void };
  let { open = $bindable(false), query = "", onroom, onclient }: Props = $props();

  const canDirect = $derived($authStore.can("agent_portal.reveal_transcript"));
  let q = $state("");
  let field = $state<HTMLInputElement | null>(null);
  let scope = $state<Scope>("all");
  let hits = $state<SearchHit[]>([]);
  let next = $state<string | null>(null);
  let truncated = $state(false);
  let scanned = $state(0);
  let searched = $state<{ q: string; scope: Scope } | null>(null);
  let busy = $state(false);
  let error = $state("");
  const TOO_SHORT = "Enter at least two characters.";
  const tooShort = $derived(error === TOO_SHORT);

  $effect(() => {
    if (!open) return;
    untrack(() => {
      const wanted = query.trim();
      if (!wanted || wanted === searched?.q) return;
      q = wanted;
      hits = [];
      void run(false);
    });
  });

  async function run(more: boolean) {
    const term = more ? searched : { q: q.trim().replace(/\s+/g, " "), scope };
    if (!term || term.q.length < 2 || busy) {
      if (!more && !busy) { error = TOO_SHORT; field?.focus(); }
      return;
    }
    busy = true;
    error = "";
    try {
      const page = expectSearchPage<SearchPage>(await api.get(searchPath({ q: term.q, scope: term.scope, cursor: more ? next : null })));
      hits = more ? [...hits, ...page.results] : page.results;
      next = page.next_cursor;
      truncated = page.truncated;
      scanned = (more ? scanned : 0) + page.scanned;
      searched = term;
    } catch (e) {
      error = e instanceof Error ? e.message : "Search failed";
    } finally {
      busy = false;
    }
  }
  function choose(hit: SearchHit) {
    open = false;
    if (hit.scope === "room") onroom(hit.conversation_id);
    else onclient(hit.conversation_id);
  }
</script>

<Sheet.Root bind:open>
  <Sheet.Content class="flex w-full flex-col sm:max-w-lg">
    <Sheet.Header>
      <Sheet.Title>Search messages</Sheet.Title>
      <Sheet.Description class="sr-only">Finds text in the newest messages you may read.</Sheet.Description>
    </Sheet.Header>
    <form role="search" class="space-y-3" novalidate onsubmit={(event) => { event.preventDefault(); void run(false); }}>
      <div class="flex items-center gap-2">
        <div class="group/search relative min-w-0 flex-1">
          <SearchIcon class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground transition-colors group-focus-within/search:text-foreground" aria-hidden="true" />
          <Input bind:ref={field} type="search" aria-label="Search text" placeholder="Search text" maxlength={200} bind:value={q} aria-invalid={tooShort ? true : undefined} aria-describedby={tooShort ? "message-search-error" : undefined} class={cn("pl-9 [&::-webkit-search-cancel-button]:hidden", q && "pr-9")} />
          {#if q}<button type="button" class="absolute right-1 top-1/2 grid h-7 w-7 -translate-y-1/2 place-items-center rounded-md text-muted-foreground outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-label="Clear search text" onclick={() => { q = ""; field?.focus(); }}><XIcon class="h-4 w-4" aria-hidden="true" /></button>{/if}
        </div>
        <Button type="submit" disabled={busy}>{busy && !hits.length ? "Searching…" : "Search"}</Button>
      </div>
      <div class="flex items-center gap-2">
        <SegmentedControl label="Conversations" value={scope} onChange={(value) => { scope = value; if (searched) void run(false); }} options={[{ value: "all", label: "All" }, { value: "rooms", label: "Rooms" }, ...(canDirect ? [{ value: "direct" as const, label: "Direct" }] : [])]} />
        <InfoTip label="How the search works" class="text-muted-foreground"><Info class="h-4 w-4" aria-hidden="true" />{#snippet content()}Finds the exact text in the newest messages you may read. What you search for is not stored or logged.{/snippet}</InfoTip>
      </div>
    </form>
    {#if error}<p id="message-search-error" role="alert" class="mt-3 text-body-sm text-destructive">{error}</p>{/if}
    <div class="mt-4 min-h-0 flex-1" aria-live="polite" aria-busy={busy}>
      {#if searched && !hits.length && !busy && !error}
        <StateBlock state="no-match" message={`No messages match “${searched.q}”`} description={truncated ? "Only the newest messages were searched." : "Try other words."} />
      {/if}
      {#if hits.length}
        <p class="text-body-sm tabular-nums text-muted-foreground">{hits.length} {hits.length === 1 ? "match" : "matches"} in {scanned.toLocaleString("en-US")} messages</p>
        <ul class="-mx-3 mt-1">
          {#each hits as hit (`${hit.conversation_key}:${hit.event_id}`)}
            <li>
              <button type="button" class="block w-full rounded-lg px-3 py-2.5 text-left outline-hidden transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" onclick={() => choose(hit)}>
                <span class="flex items-baseline justify-between gap-2">
                  <span class="min-w-0 truncate text-body font-medium">{hit.title}{#if hit.author !== hit.title}<span class="ml-1.5 text-body-sm font-normal text-muted-foreground">{hit.author}</span>{/if}</span>
                  <time class="shrink-0 text-caption font-normal text-muted-foreground" datetime={hit.created_at} title={formatDateTime(hit.created_at)}>{new Date(hit.created_at).toLocaleDateString(undefined, { dateStyle: "medium" })}</time>
                </span>
                <span class="block break-words text-body-sm text-muted-foreground">{#each highlightSegments(hit.snippet, hit.highlights) as part, i (i)}{#if part.mark}<mark class="rounded-sm bg-accent px-0.5 font-medium text-accent-foreground">{part.text}</mark>{:else}{part.text}{/if}{/each}</span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
      {#if hits.length && truncated}<p class="mt-3 text-body-sm text-muted-foreground">Older messages may match too.</p>{/if}
      {#if next}<Button class="mt-2" variant="outline" size="sm" disabled={busy} onclick={() => run(true)}>{busy ? "Searching…" : "Search older messages"}</Button>{/if}
    </div>
  </Sheet.Content>
</Sheet.Root>
