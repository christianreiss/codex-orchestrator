<script lang="ts">
  /**
   * The project board (pattern "Board / graph"): lanes with their cards, the
   * derived Questions lane above them, and an equivalent list grouped by lane.
   * The one warning on the page is the Needs-you strip, shown only when cards
   * wait for the signed-in operator's answer (C1). Dragging is offered for fine
   * pointers only; the card sheet's Move is the non-drag path (ACC-1), and
   * phones get the list by default and one lane at a time on the board.
   *
   * The server's rules decide every move: a drop that needs more opens the
   * transition dialog, a manager's drop outside the rules opens a correction.
   */
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { MediaQuery } from "svelte/reactivity";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import Plus from "@lucide/svelte/icons/plus";
  import Settings2 from "@lucide/svelte/icons/settings-2";
  import { StateBlock, Toolbar, DataTable, Timestamp } from "#lib/components/page/index.ts";
  import SegmentedControl from "#lib/components/page/SegmentedControl.svelte";
  import * as Table from "#lib/components/ui/table/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import FormField from "#lib/components/ui/form-field/FormField.svelte";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import BoardLane from "#lib/components/board/BoardLane.svelte";
  import BoardCardTile from "#lib/components/board/BoardCardTile.svelte";
  import CardSheet from "#lib/components/board/CardSheet.svelte";
  import TransitionDialog from "#lib/components/board/TransitionDialog.svelte";
  import BoardSettings from "#lib/components/board/BoardSettings.svelte";
  import {
    consolePrincipal,
    fieldErrorMap,
    groupCards,
    holderWords,
    needsYouStrip,
    newRequestId,
    prioWord,
    principalName,
    refusalSentence,
    waitingWords,
  } from "#lib/components/board/board-model.ts";
  import {
    boardDisabled,
    boardErrorOf,
    boardKeys,
    fetchBoardMembers,
    fetchBoardView,
    fetchCardDetail,
    runBoardWrite,
    searchBoardCards,
    type AllowedAction,
    type CardDetail,
    type CardSummary,
  } from "#lib/api/board.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { resolve } from "$app/paths";

  const qc = useQueryClient();
  const slug = $derived(page.params.slug ?? "");
  const auth = $derived($authStore);
  const me = $derived(consolePrincipal(auth.user));
  const canManage = $derived(auth.can("projects.manage"));
  const canParticipate = $derived(auth.can("projects.participate"));

  const filterState = new UrlFilters({ q: "", view: "", lane: "", column: "", prio: "", label: "", holder: "", waiting: "" });
  const phone = new MediaQuery("(max-width: 639px)");
  const coarse = new MediaQuery("(pointer: coarse)");
  const view = $derived(filterState.values.view === "list" || filterState.values.view === "board" ? filterState.values.view : phone.current ? "list" : "board");

  const boardQuery = createQuery(() => ({ queryKey: boardKeys.board(slug), queryFn: () => fetchBoardView(slug), enabled: !!slug }));
  const membersQuery = createQuery(() => ({ queryKey: boardKeys.members(slug), queryFn: () => fetchBoardMembers(slug), enabled: boardQuery.isSuccess }));
  const members = $derived(membersQuery.data?.members);
  const nameOf = (id: string) => principalName(id, members, me);

  const search = $derived.by(() => {
    const values = filterState.values;
    const out: Record<string, unknown> = { limit: 100 };
    if (values.q.trim()) out.text = values.q.trim();
    if (values.prio) out.prio = values.prio;
    if (values.column) out.columns = [values.column];
    if (values.label) out.labels = [values.label];
    if (values.holder === "mine") out.mine = true;
    if (values.holder === "free") out.unclaimed = true;
    if (values.waiting === "me") out.waiting_for_me = true;
    return out;
  });
  const cardsQuery = createQuery(() => ({
    queryKey: boardKeys.cards(slug, search),
    queryFn: () => searchBoardCards(slug, search),
    enabled: boardQuery.isSuccess,
    placeholderData: (previous: Awaited<ReturnType<typeof searchBoardCards>> | undefined) => previous,
  }));

  const board = $derived(boardQuery.data);
  const columns = $derived(board?.columns ?? []);
  const cards = $derived(cardsQuery.data?.cards ?? []);
  const grouped = $derived(groupCards(columns, cards));
  const strip = $derived(needsYouStrip(board?.my.waiting_for_me));
  const narrowed = $derived(Object.entries(filterState.values).some(([key, value]) => key !== "view" && key !== "lane" && value !== ""));
  const missingBoard = $derived(boardErrorOf(boardQuery.error)?.code === "not_found");

  // ── the card sheet: ?card=<number|uuid> ──
  const cardRef = $derived(page.url.searchParams.get("card"));
  function cardHref(card: CardSummary): string {
    const url = new URL(page.url.href);
    url.searchParams.set("card", String(card.number));
    return url.pathname + url.search;
  }
  function openCard(card: CardSummary) {
    void goto(cardHref(card), { reset: false });
  }
  function closeCard() {
    const url = new URL(page.url.href);
    url.searchParams.delete("card");
    void goto(url.pathname + url.search, { reset: false, replace: true });
  }
  function refresh() {
    void qc.invalidateQueries({ queryKey: boardKeys.all });
    void qc.invalidateQueries({ queryKey: ["board-inbox"] });
  }

  // ── new card ──
  let newOpen = $state(false);
  let newTitle = $state("");
  let newBusy = $state(false);
  let newError = $state<string | null>(null);
  let newErrors = $state<Record<string, string>>({});
  let newId = $state<string | null>(null);
  async function createCard(event: SubmitEvent) {
    event.preventDefault();
    if (newBusy) return;
    if (!newTitle.trim()) { newErrors = { title: "Give the card a title." }; newError = null; return; }
    newId ??= newRequestId();
    newBusy = true;
    const result = await runBoardWrite<CardDetail>("board_card_create", { slug, title: newTitle.trim() }, newId);
    newBusy = false;
    if (result.ok) {
      newOpen = false;
      newTitle = "";
      newId = null;
      newErrors = {};
      newError = null;
      refresh();
      openCard(result.value.result);
      return;
    }
    newErrors = fieldErrorMap(result.error?.field_errors);
    newError = result.message;
    if (!result.uncertain) newId = null;
  }

  // ── create the board itself (a project without one) ──
  let createBusy = $state(false);
  let createError = $state<string | null>(null);
  let createId = $state<string | null>(null);
  async function createBoard() {
    createId ??= newRequestId();
    createBusy = true;
    const result = await runBoardWrite("board_create", { slug }, createId);
    createBusy = false;
    if (result.ok) { createId = null; refresh(); return; }
    createError = result.message;
    if (!result.uncertain) createId = null;
  }

  // ── drag and drop (fine pointers only) ──
  const dragEnabled = $derived(!coarse.current && canParticipate && view === "board" && !phone.current);
  let dropError = $state<string | null>(null);
  let dialogOpen = $state(false);
  let dialogCard = $state<CardDetail | null>(null);
  let dialogAction = $state<AllowedAction | null>(null);
  let dialogCorrection = $state(false);
  function dragStart(card: CardSummary, event: DragEvent) {
    event.dataTransfer?.setData("text/x-board-card", String(card.number));
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
    dropError = null;
  }
  async function dropCard(laneKey: string, number: number) {
    const summary = cards.find((card) => card.number === number);
    if (!summary || summary.column === laneKey) return;
    const lane = columns.find((column) => column.key === laneKey)?.title ?? laneKey;
    const detail = await fetchCardDetail(slug, number).catch(() => null);
    if (!detail) { dropError = `Could not read card #${number}; open it and use Move.`; return; }
    const action = detail.allowed_actions?.find((entry) => entry.to === laneKey && !entry.correction);
    const correctable = canManage || !!detail.allowed_actions?.some((entry) => entry.to === laneKey && entry.correction && entry.allowed);
    if (action?.allowed && !action.params.length) {
      const result = await runBoardWrite("board_card_transition", { slug, card: detail.id, expected_revision: detail.revision, to: laneKey }, newRequestId());
      if (result.ok) { refresh(); return; }
      if (!result.error?.field_errors?.length) { dropError = refusalSentence(result.error, nameOf) ?? result.message; return; }
      dialogAction = { ...action, missing: result.error.field_errors };
    } else if (action) {
      dialogAction = action;
    } else if (correctable) {
      dialogAction = null;
      dialogCorrection = true;
      dialogCard = detail;
      dialogOpen = true;
      return;
    } else {
      dropError = `Card #${number} cannot move to ${lane} from here.`;
      return;
    }
    dialogCorrection = false;
    dialogCard = detail;
    dialogOpen = true;
  }

  // ── phone: one lane at a time ──
  const laneOptions = $derived([
    { value: "questions", label: `Questions · ${grouped.questions.length}` },
    ...columns.map((column) => ({ value: column.key, label: `${column.title} · ${grouped.lanes.get(column.key)?.length ?? 0}` })),
  ]);
  const phoneLane = $derived(filterState.values.lane || (grouped.questions.length ? "questions" : (columns[0]?.key ?? "")));

  // ── list rows: the Questions lane first, then the lanes in board order ──
  const listRows = $derived([
    ...grouped.questions.map((card) => ({ card, group: "questions", label: "Questions" })),
    ...columns.flatMap((column) => (grouped.lanes.get(column.key) ?? []).map((card) => ({ card, group: column.key, label: column.title }))),
  ]);

  const prioOptions = [{ value: "", label: "Any prio" }, { value: "urgent", label: "Urgent" }, { value: "normal", label: "Normal" }, { value: "someday", label: "Someday" }];
  const holderOptions = [{ value: "", label: "Anyone holding" }, { value: "mine", label: "Mine" }, { value: "free", label: "Free" }];
  const labelOptions = $derived([{ value: "", label: "Any label" }, ...(board?.labels ?? []).filter((label) => label.kind === "label").map((label) => ({ value: label.name, label: label.name }))]);
  let filtersOpen = $state(false);
  let settingsOpen = $state(false);
</script>

{#snippet tile(card: CardSummary, showLane = false)}
  <BoardCardTile {card} href={cardHref(card)} {me} {members} {showLane} draggable={dragEnabled} onOpen={openCard} onDragStart={dragStart} />
{/snippet}

<div class="flex min-w-0 flex-col gap-4">
  {#if boardQuery.isPending}
    <StateBlock state="loading" message="Loading the board" rows={6} />
  {:else if boardDisabled(boardQuery.error)}
    <StateBlock state="disabled" message="The board is switched off for this fleet" description="Its cards, questions and leases are kept; agents get no board tools until it is on again.">
      {#snippet action()}{#if canManage}<a class="inline-flex min-h-8 items-center text-body-sm underline" href={resolve("projects?settings=1")}>Turn the board on in project settings</a>{/if}{/snippet}
    </StateBlock>
  {:else if missingBoard}
    <StateBlock state="empty" message="This project has no board yet" description={canManage ? "Create it to start tracking cards." : "A project manager can create it."}>
      {#snippet action()}
        {#if canManage}<Button size="sm" disabled={createBusy} onclick={() => void createBoard()}>{createBusy ? "Creating…" : "Create board"}</Button>{/if}
        {#if createError}<p role="alert" class="text-body-sm text-destructive">{createError}</p>{/if}
      {/snippet}
    </StateBlock>
  {:else if boardQuery.isError}
    <StateBlock state="error" cause={boardQuery.error} message={`Could not load the board: ${boardQuery.error.message}`} onRetry={() => void boardQuery.refetch()} />
  {:else if board}
    {#if strip}
      <!-- A call to action, not an interruption: a region, not an assertive alert (INT-5). -->
      <section aria-label="Needs you" class="flex flex-wrap items-center gap-2 rounded-lg border border-warning/25 bg-warning-muted p-3 text-body text-warning-muted-foreground">
        <WarningIcon class="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
        <span>{strip}</span>
        {#if filterState.values.waiting !== "me"}<Button size="sm" variant="outline" onclick={() => (filterState.values.waiting = "me")}>Show</Button>{/if}
      </section>
    {/if}

    <div class="flex min-w-0 flex-wrap items-center gap-2">
      <SegmentedControl label="View" value={view} onChange={(next) => (filterState.values.view = next === (phone.current ? "list" : "board") ? "" : next)} options={[{ value: "board", label: "Board" }, { value: "list", label: "List" }]} />
      {#if phone.current}
        <Button size="sm" variant="outline" aria-expanded={filtersOpen || narrowed} onclick={() => (filtersOpen = !filtersOpen)}>Search and filter</Button>
      {/if}
      <div class="ml-auto flex flex-wrap gap-2">
        {#if canManage}<Button size="sm" variant="outline" onclick={() => (settingsOpen = true)}><Settings2 class="h-4 w-4" /> Board settings</Button>{/if}
        {#if board.columns.some((column) => column.kind === "intake") && canParticipate}<Button size="sm" onclick={() => { newOpen = true; newError = null; newErrors = {}; }}><Plus class="h-4 w-4" /> New card</Button>{/if}
      </div>
    </div>

    {#if !phone.current || filtersOpen || narrowed}
      <Toolbar
        bind:search={filterState.values.q}
        searchPlaceholder="Search cards"
        count={cardsQuery.data ? `${cardsQuery.data.total} ${cardsQuery.data.total === 1 ? "card" : "cards"}` : undefined}
        filtersActive={narrowed}
        onClearFilters={() => { filterState.values.q = ""; filterState.values.column = ""; filterState.values.prio = ""; filterState.values.label = ""; filterState.values.holder = ""; filterState.values.waiting = ""; }}
      >
        {#snippet filters()}
          <SimpleSelect aria-label="Lane filter" options={[{ value: "", label: "Any lane" }, ...columns.map((column) => ({ value: column.key, label: column.title }))]} value={filterState.values.column} onValueChange={(value) => (filterState.values.column = value)} class="w-36" />
          <SimpleSelect aria-label="Prio" options={prioOptions} value={filterState.values.prio} onValueChange={(value) => (filterState.values.prio = value)} class="w-36" />
          {#if labelOptions.length > 1}<SimpleSelect aria-label="Label" options={labelOptions} value={filterState.values.label} onValueChange={(value) => (filterState.values.label = value)} class="w-36" />{/if}
          <SimpleSelect aria-label="Holder" options={holderOptions} value={filterState.values.holder} onValueChange={(value) => (filterState.values.holder = value)} class="w-40" />
          <div class="flex min-h-9 items-center gap-2">
            <Checkbox id="board-waiting-me" checked={filterState.values.waiting === "me"} onCheckedChange={(value) => (filterState.values.waiting = value ? "me" : "")} />
            <label for="board-waiting-me" class="text-body-sm">Waiting for me</label>
          </div>
        {/snippet}
      </Toolbar>
    {/if}

    {#if dropError}<p role="alert" class="text-body-sm text-destructive">{dropError}</p>{/if}
    {#if cardsQuery.isError}
      <StateBlock state={cardsQuery.data ? "stale" : "error"} cause={cardsQuery.error} message={`Could not load the cards: ${cardsQuery.error.message}`} onRetry={() => void cardsQuery.refetch()} />
    {:else if cardsQuery.isPending}
      <StateBlock state="loading" message="Loading the cards" rows={4} />
    {:else if board.counts.active === 0 && !narrowed}
      <StateBlock state="empty" message="No cards yet" description={canParticipate ? "New cards start in the intake lane." : "Cards appear here as agents and people add them."} />
    {:else if !cards.length}
      <StateBlock state="no-match" message="No cards match these filters" onClearFilters={() => { filterState.values.q = ""; filterState.values.column = ""; filterState.values.prio = ""; filterState.values.label = ""; filterState.values.holder = ""; filterState.values.waiting = ""; }} />
    {:else if view === "list"}
      <DataTable
        items={listRows}
        key={(row) => row.card.id}
        caption="Cards by lane"
        reflow
        group={(row) => ({ id: row.group, label: row.label })}
        columns={6}
      >
        {#snippet head()}
          <Table.Head class="w-16 text-right">#</Table.Head>
          <Table.Head>Title</Table.Head>
          <Table.Head>Lane</Table.Head>
          <Table.Head>Prio</Table.Head>
          <Table.Head>Holder</Table.Head>
          <Table.Head>Updated</Table.Head>
        {/snippet}
        {#snippet row({ card })}
          {@const waiting = waitingWords(card, me, members)}
          {@const holder = holderWords(card.lease, members, me)}
          <Table.Row data-card={card.number}>
            <Table.Cell class="text-right tabular-nums text-muted-foreground">#{card.number}</Table.Cell>
            <Table.Cell class="min-w-48">
              <a href={cardHref(card)} class="break-words font-medium hover:underline" onclick={(event) => { if (!event.metaKey && !event.ctrlKey && event.button === 0) { event.preventDefault(); openCard(card); } }}>{card.title}</a>
              {#if waiting}<span class="block text-body-sm {waiting.mine ? 'font-medium text-warning-muted-foreground' : 'text-muted-foreground'}">{#if waiting.mine}<WarningIcon class="mr-1 inline h-4 w-4 align-text-bottom" aria-hidden="true" />{/if}{waiting.text}</span>{/if}
            </Table.Cell>
            <Table.Cell>{card.column_title}</Table.Cell>
            <Table.Cell>{prioWord(card.prio) ?? "Normal"}</Table.Cell>
            <Table.Cell class={holder.free ? "text-muted-foreground" : ""}>{holder.text}</Table.Cell>
            <Table.Cell class="whitespace-nowrap text-muted-foreground"><Timestamp value={card.updated_at} compact /></Table.Cell>
          </Table.Row>
        {/snippet}
      </DataTable>
    {:else if phone.current}
      <div class="grid gap-1">
        <label for="board-phone-lane" class="text-body-sm font-medium">Lane</label>
        <SimpleSelect id="board-phone-lane" options={laneOptions} value={phoneLane} onValueChange={(value) => (filterState.values.lane = value)} />
      </div>
      {#if phoneLane === "questions"}
        <BoardLane id="questions" title="Questions" count={grouped.questions.length} band>
          {#each grouped.questions as card (card.id)}{@render tile(card, true)}{/each}
        </BoardLane>
      {:else}
        {@const column = columns.find((entry) => entry.key === phoneLane)}
        {#if column}
          <BoardLane id={column.key} title={column.title} count={grouped.lanes.get(column.key)?.length ?? 0} wipLimit={column.wip_limit} laneCount={column.count} meaning={column.meaning} band>
            {#each grouped.lanes.get(column.key) ?? [] as card (card.id)}{@render tile(card)}{/each}
          </BoardLane>
        {/if}
      {/if}
    {:else}
      {#if grouped.questions.length}
        <BoardLane id="questions" title="Questions" count={grouped.questions.length} band>
          {#each grouped.questions as card (card.id)}{@render tile(card, true)}{/each}
        </BoardLane>
      {/if}
      <!-- The lanes scroll inside this region; the page never scrolls sideways, however many lanes there are. -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="flex min-w-0 max-w-full items-start gap-4 overflow-x-auto pb-2" role="region" aria-label="Board lanes" tabindex="0">
        {#each columns as column (column.id)}
          <BoardLane id={column.key} title={column.title} count={grouped.lanes.get(column.key)?.length ?? 0} wipLimit={column.wip_limit} laneCount={column.count} meaning={column.meaning} dropEnabled={dragEnabled} onDropCard={(number) => void dropCard(column.key, number)}>
            {#each grouped.lanes.get(column.key) ?? [] as card (card.id)}{@render tile(card)}{/each}
          </BoardLane>
        {/each}
      </div>
    {/if}
    {#if cardsQuery.data && cardsQuery.data.total > cards.length}
      <p class="text-body-sm text-muted-foreground">Showing the first {cards.length} of {cardsQuery.data.total} cards. Search or filter to find the others.</p>
    {/if}
  {/if}
</div>

<CardSheet {slug} cardRef={cardRef} {board} {members} {me} {canManage} onClose={closeCard} />

<TransitionDialog bind:open={dialogOpen} {slug} card={dialogCard} action={dialogAction} correction={dialogCorrection} columns={columns} {nameOf} onDone={refresh} />

{#if canManage && board}<BoardSettings bind:open={settingsOpen} {slug} {board} {nameOf} />{/if}

<Dialog.Root bind:open={newOpen}>
  <Dialog.Content size="sm">
    <Dialog.Header>
      <Dialog.Title>New card</Dialog.Title>
      <Dialog.Description>It starts in the intake lane; add the details in the card afterwards.</Dialog.Description>
    </Dialog.Header>
    <form class="space-y-3" onsubmit={createCard} novalidate>
      {#if newError}<p role="alert" class="text-body-sm text-destructive">{newError}</p>{/if}
      <FormField id="new-card-title" label="Title" error={newErrors.title} required>
        {#snippet children(control)}<Input id="new-card-title" bind:value={newTitle} maxlength={300} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
      </FormField>
      <Dialog.Footer>
        <Button type="button" variant="ghost" onclick={() => (newOpen = false)}>Cancel</Button>
        <Button type="submit" disabled={newBusy}>{newBusy ? "Creating…" : "Create card"}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>

