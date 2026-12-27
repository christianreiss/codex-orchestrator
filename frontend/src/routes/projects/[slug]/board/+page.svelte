<script lang="ts">
  /**
   * The project's board: which cards wait for you, who works on what, where a card stands. Lanes or a
   * list grouped by lane, one toolbar, and the card itself in a sheet (`?card=<number|uuid>`). Phones
   * start with the list. What waits for the operator is the only amber (BRD-1): the count stands on the
   * Board tab, the cards lead the Questions lane, and the filter narrows to them.
   */
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { MediaQuery } from "svelte/reactivity";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import Settings2 from "@lucide/svelte/icons/settings-2";
  import BoardFilters from "#lib/components/board/BoardFilters.svelte";
  import BoardLanes from "#lib/components/board/BoardLanes.svelte";
  import BoardList from "#lib/components/board/BoardList.svelte";
  import BoardSettings from "#lib/components/board/BoardSettings.svelte";
  import CardSheet from "#lib/components/board/CardSheet.svelte";
  import NewCardSheet from "#lib/components/board/NewCardSheet.svelte";
  import { consolePrincipal, newRequestId, participantMayMove, principalName, waitingPerCard } from "#lib/components/board/board-model.ts";
  import { IconAction, SegmentedControl, StateBlock, Toolbar } from "#lib/components/page/index.ts";
  import ProjectAction from "#lib/components/projects/ProjectAction.svelte";
  import ProjectAddButton from "#lib/components/projects/ProjectAddButton.svelte";
  import { useProjectFrame } from "#lib/components/projects/project-frame.svelte.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { boardDisabled, boardErrorOf, boardKeys, fetchBoardMembers, fetchBoardRules, fetchBoardView, projectInboxOptions, runBoardWrite, searchBoardCards, type CardSearch, type CardSummary } from "#lib/api/board.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";

  const qc = useQueryClient();
  const frame = useProjectFrame();
  const slug = $derived(page.params.slug ?? "");
  const me = $derived(consolePrincipal($authStore.user));
  const canManage = $derived($authStore.can("projects.manage"));
  const canParticipate = $derived($authStore.can("projects.participate"));

  const filterState = new UrlFilters({ q: "", view: "", lane: "", column: "", prio: "", label: "", holder: "", waiting: "" });
  const NARROWING = ["q", "column", "prio", "label", "holder", "waiting"] as const;
  const phone = new MediaQuery("max-width: 639px");
  const coarse = new MediaQuery("pointer: coarse");
  const usual = $derived(phone.current ? "list" : "board");
  const view = $derived<"board" | "list">(filterState.values.view === "list" || filterState.values.view === "board" ? filterState.values.view : usual);
  function setView(next: "board" | "list") {
    filterState.values.view = next === usual ? "" : next;
    // A phone's board shows one lane at a time: the lane the list was narrowed to is the one it opens with.
    if (phone.current && next === "board" && filterState.values.column) { filterState.values.lane = filterState.values.column; filterState.values.column = ""; }
  }
  const narrowed = $derived(NARROWING.some((key) => filterState.values[key] !== ""));
  const clearFilters = () => { for (const key of NARROWING) filterState.values[key] = ""; };

  const boardQuery = createQuery(() => ({ queryKey: boardKeys.board(slug), queryFn: () => fetchBoardView(slug), enabled: !!slug }));
  const membersQuery = createQuery(() => ({ queryKey: boardKeys.members(slug), queryFn: () => fetchBoardMembers(slug), enabled: boardQuery.isSuccess }));
  const members = $derived(membersQuery.data?.members);
  const nameOf = (id: string) => principalName(id, members, me);
  // A manager moves every card; for anybody else the board's rules say which.
  const rulesQuery = createQuery(() => ({ queryKey: boardKeys.rules(slug), queryFn: () => fetchBoardRules(slug), enabled: boardQuery.isSuccess && canParticipate && !canManage }));
  const liftable = (card: CardSummary) => !coarse.current && !phone.current && canParticipate && (canManage || participantMayMove(rulesQuery.data, card.column));
  // The Board tab counts questions; a card says how many of them are its own.
  const inbox = createQuery(() => projectInboxOptions(slug, canParticipate));
  const questions = $derived(waitingPerCard(inbox.data));

  const search = $derived.by(() => {
    const { q, prio, column, label, holder, waiting } = filterState.values;
    return {
      limit: 100,
      ...(q.trim() ? { text: q.trim() } : {}),
      ...(prio ? { prio } : {}),
      ...(column ? { columns: [column] } : {}),
      ...(label ? { labels: [label] } : {}),
      ...(holder === "mine" ? { mine: true } : holder === "free" ? { unclaimed: true } : {}),
      ...(waiting === "me" ? { waiting_for_me: true } : {}),
    };
  });
  const cardsQuery = createQuery(() => ({
    queryKey: boardKeys.cards(slug, search),
    queryFn: () => searchBoardCards(slug, search),
    enabled: boardQuery.isSuccess,
    placeholderData: (previous: CardSearch | undefined) => previous,
  }));

  const board = $derived(boardQuery.data);
  const cards = $derived(cardsQuery.data?.cards ?? []);
  const missingBoard = $derived(boardErrorOf(boardQuery.error)?.code === "not_found");
  const canCreate = $derived(canParticipate && !!board?.columns.some((column) => column.kind === "intake"));
  const showLanes = $derived(view === "board" && cards.length > 0 && !(cardsQuery.isError && !cardsQuery.data));

  $effect(() => {
    frame.fills = showLanes && !phone.current;
    return () => { frame.fills = false; };
  });

  function refresh() {
    void qc.invalidateQueries({ queryKey: boardKeys.all });
    void qc.invalidateQueries({ queryKey: ["board-inbox"] });
  }

  // ── the card sheet: ?card=<number|uuid> ──
  const cardRef = $derived(page.url.searchParams.get("card"));
  function cardHref(card: Pick<CardSummary, "number">): string {
    const url = new URL(page.url.href);
    url.searchParams.set("card", String(card.number));
    return url.pathname + url.search;
  }
  const openCard = (card: Pick<CardSummary, "number">) => void goto(cardHref(card), { reset: false });
  function closeCard() {
    const url = new URL(page.url.href);
    url.searchParams.delete("card");
    void goto(url.pathname + url.search, { reset: false, replace: true });
  }

  let newOpen = $state(false);
  let settingsOpen = $state(false);

  // ── create the board itself (a project without one) ──
  let creating = $state(false);
  let createError = $state<string | null>(null);
  let createId: string | null = null;
  async function createBoard() {
    createId ??= newRequestId();
    creating = true;
    const result = await runBoardWrite("board_create", { slug }, createId);
    creating = false;
    createError = result.ok ? null : result.message;
    if (result.ok || !result.uncertain) createId = null;
    if (result.ok) refresh();
  }
</script>

<ProjectAction>
  {#if canCreate}<ProjectAddButton label="New card" onclick={() => (newOpen = true)} />{/if}
  {#snippet menu()}{#if canManage && board}<DropdownMenu.Item class="sm:hidden" onclick={() => (settingsOpen = true)}><Settings2 aria-hidden="true" /> Board settings</DropdownMenu.Item>{/if}{/snippet}
</ProjectAction>

{#snippet boardActions()}
  {#if canManage}<IconAction label="Board settings" onclick={() => (settingsOpen = true)}><Settings2 aria-hidden="true" /></IconAction>{/if}
{/snippet}

{#if boardQuery.isPending}
  <StateBlock state="loading" message="Loading the board" rows={6} />
{:else if boardDisabled(boardQuery.error)}
  <StateBlock state="disabled" message="The board is off" description="Everything on it is kept. Agents get no cards until it is on again.">
    {#snippet action()}{#if canManage}<Button variant="outline" href={resolve("projects?settings=1")}>Project settings</Button>{/if}{/snippet}
  </StateBlock>
{:else if missingBoard}
  <StateBlock state="empty" message="This project has no board yet" description={canManage ? "Cards, their holders and open questions live on it." : "A project manager can create it."}>
    {#snippet action()}
      {#if canManage}<Button disabled={creating} onclick={() => void createBoard()}>{creating ? "Creating…" : "Create board"}</Button>{/if}
      {#if createError}<p role="alert" class="mt-2 text-body-sm text-destructive">{createError}</p>{/if}
    {/snippet}
  </StateBlock>
{:else if !board}
  <StateBlock state="error" cause={boardQuery.error} message={`Could not load the board: ${boardQuery.error?.message}`} onRetry={() => void boardQuery.refetch()} />
{:else}
  {#if boardQuery.isError}<StateBlock state="stale" cause={boardQuery.error} message={`Could not refresh the board: ${boardQuery.error.message}`} onRetry={() => void boardQuery.refetch()} />{/if}
  <Toolbar
    bind:search={filterState.values.q}
    searchPlaceholder="Search cards"
    count={narrowed && cardsQuery.data ? `${cardsQuery.data.total} of ${board.counts.active}` : undefined}
    filtersActive={filterState.values.q.trim() !== ""}
    onClearFilters={clearFilters}
    actions={phone.current ? undefined : boardActions}
  >
    {#snippet filters()}
      {#if !phone.current}<SegmentedControl label="View" value={view} onChange={setView} options={[{ value: "board", label: "Board" }, { value: "list", label: "List" }]} />{/if}
      <BoardFilters filters={filterState.values} {board} {view} onView={phone.current ? setView : undefined} />
    {/snippet}
  </Toolbar>

  {#if cardsQuery.isError}<StateBlock state={cardsQuery.data ? "stale" : "error"} cause={cardsQuery.error} message={`Could not load the cards: ${cardsQuery.error.message}`} onRetry={() => void cardsQuery.refetch()} />{/if}
  {#if cardsQuery.isPending}
    <StateBlock state="loading" message="Loading the cards" rows={6} />
  {:else if cardsQuery.data && !cards.length}
    {#if narrowed}<StateBlock state="no-match" message="No cards match" onClearFilters={clearFilters} />
    {:else}<StateBlock state="empty" message="No cards yet" description="Cards appear here as agents and people add them." />{/if}
  {:else if showLanes}
    <BoardLanes
      {slug} {board} {cards} {members} {me} {questions} {nameOf} {liftable}
      phone={phone.current}
      lane={filterState.values.lane}
      onLane={(key) => (filterState.values.lane = key)}
      hrefOf={cardHref}
      onOpen={openCard}
      onChanged={refresh}
    />
  {:else if cards.length}
    <BoardList columns={board.columns} {cards} {members} {me} {questions} hrefOf={cardHref} onOpen={openCard} />
  {/if}
  {#if cardsQuery.data && cardsQuery.data.total > cards.length}<p class="text-body-sm text-muted-foreground">The first {cards.length} of {cardsQuery.data.total} cards. Search or filter to find the others.</p>{/if}
{/if}

<CardSheet {slug} {cardRef} known={cards.find((card) => String(card.number) === cardRef || card.id === cardRef)} {board} {members} {me} {canManage} hrefOf={cardHref} onClose={closeCard} />
<NewCardSheet bind:open={newOpen} {slug} onCreated={(card) => { refresh(); openCard(card); }} />
{#if canManage && board}<BoardSettings bind:open={settingsOpen} {slug} {board} {nameOf} />{/if}
