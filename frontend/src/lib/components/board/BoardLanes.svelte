<script lang="ts">
  /**
   * The board itself: the Questions lane as a strip on top (its cards keep their lane word, BRD-2), the
   * lanes side by side below it. On a phone one lane at a time. A dragged card shows where it may land;
   * the server's rules decide: a drop that needs more opens the transition dialog, a manager's drop
   * outside the rules a correction.
   */
  import { flip } from "svelte/animate";
  import { cubicOut } from "svelte/easing";
  import { crossfade, fade } from "svelte/transition";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { fetchCardDetail, runBoardWrite, type AllowedAction, type BoardMember, type BoardView, type CardDetail, type CardSummary } from "#lib/api/board.ts";
  import { edgeFade } from "#lib/utils/edge-fade.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import BoardCardTile from "./BoardCardTile.svelte";
  import BoardLane from "./BoardLane.svelte";
  import TransitionDialog from "./TransitionDialog.svelte";
  import { correctionLanes, groupCards, newRequestId, refusalSentence } from "./board-model.ts";

  type Props = {
    slug: string;
    board: BoardView;
    cards: readonly CardSummary[];
    members: readonly BoardMember[] | undefined;
    me: string | null;
    /** Per card number: how many of its questions wait for the operator. */
    questions?: ReadonlyMap<number, number>;
    nameOf: (id: string) => string;
    /** Whether this card can be lifted: a fine pointer, and rules that let this person move it. */
    liftable: (card: CardSummary) => boolean;
    phone: boolean;
    /** The phone's lane; "" picks the first with something to do. */
    lane: string;
    onLane: (key: string) => void;
    hrefOf: (card: CardSummary) => string;
    onOpen: (card: CardSummary) => void;
    onChanged: () => void;
  };
  let { slug, board, cards, members, me, questions, nameOf, liftable, phone, lane, onLane, hrefOf, onOpen, onChanged }: Props = $props();

  const columns = $derived(board.columns);
  const grouped = $derived(groupCards(columns, cards, me));
  const asking = (key: string) => grouped.questions.filter((card) => card.column === key).length;
  const inLane = (key: string) => grouped.lanes.get(key) ?? [];

  // Only questions left (the "waiting for me" filter): the empty lanes below would say nothing.
  const onlyQuestions = $derived(grouped.questions.length > 0 && grouped.questions.length === cards.length);
  const phoneLane = $derived(lane || (grouped.questions.length ? "questions" : (columns[0]?.key ?? "")));
  const phoneColumn = $derived(columns.find((column) => column.key === phoneLane));
  const laneOptions = $derived([
    { value: "questions", label: `Questions · ${grouped.questions.length}` },
    ...columns.map((column) => ({ value: column.key, label: `${column.title} · ${inLane(column.key).length + asking(column.key)}` })),
  ]);

  // A card that changes lanes glides there; a filtered one just appears or goes.
  const [send, receive] = crossfade({
    duration: () => motionMs(220),
    easing: cubicOut,
    fallback: (node, _params, intro) => fade(node, { duration: intro ? motionMs(150) : 0 }),
  });

  // ── drag and drop ──
  let lifted = $state<{ number: number; from: string | null; lanes: Map<string, "open" | "closed"> | null } | null>(null);
  let reading: Promise<CardDetail | null> | null = null;
  let dropError = $state<string | null>(null);
  let dialogOpen = $state(false);
  let dialogCard = $state<CardDetail | null>(null);
  let dialogAction = $state<AllowedAction | null>(null);
  let dialogCorrection = $state(false);

  const moveTo = (detail: CardDetail, key: string) => detail.allowed_actions?.find((entry) => entry.to === key && !entry.correction);
  const corrections = (detail: CardDetail | null) => correctionLanes(columns, detail?.allowed_actions);
  const correctable = (detail: CardDetail, key: string) => corrections(detail).some((column) => column.key === key);

  function dragStart(card: CardSummary, event: DragEvent) {
    event.dataTransfer?.setData("text/x-board-card", String(card.number));
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
    dropError = null;
    reading = fetchCardDetail(slug, card.number).catch(() => null);
    // The browser takes its drag picture first; fading the tile in the same step would fade the picture too.
    setTimeout(() => { lifted = { number: card.number, from: card.column, lanes: null }; });
    void reading.then((detail) => {
      if (!detail || lifted?.number !== card.number) return;
      lifted.lanes = new Map(columns.map((column) => [column.key, column.key === card.column || moveTo(detail, column.key) || correctable(detail, column.key) ? "open" : "closed"]));
    });
  }
  function ask(detail: CardDetail, action: AllowedAction | null) {
    dialogAction = action;
    dialogCorrection = action === null;
    dialogCard = detail;
    dialogOpen = true;
  }
  async function dropCard(key: string, number: number) {
    const from = cards.find((card) => card.number === number)?.column;
    lifted = null;
    if (from === undefined || from === key) return;
    const detail = await (reading ?? fetchCardDetail(slug, number).catch(() => null));
    if (!detail) { dropError = `Could not read card #${number}; open it and use Move.`; return; }
    const action = moveTo(detail, key);
    if (action?.allowed && !action.params.length) {
      const result = await runBoardWrite("board_card_transition", { slug, card: detail.id, expected_revision: detail.revision, to: key }, newRequestId());
      if (result.ok) { onChanged(); return; }
      if (!result.error?.field_errors?.length) { dropError = refusalSentence(result.error, nameOf) ?? result.message; return; }
      ask(detail, { ...action, missing: result.error.field_errors });
    } else if (action) ask(detail, action);
    else if (correctable(detail, key)) ask(detail, null);
    else dropError = `Card #${number} cannot move to ${columns.find((column) => column.key === key)?.title ?? key} from here.`;
  }
</script>

{#snippet tiles(list: readonly CardSummary[], showLane = false)}
  {#each list as card (card.id)}
    <div animate:flip={{ duration: motionMs(200), easing: cubicOut }} in:receive={{ key: card.id }} out:send={{ key: card.id }}>
      <BoardCardTile {card} href={hrefOf(card)} {me} {members} questions={questions?.get(card.number)} {showLane} draggable={liftable(card)} lifted={lifted?.number === card.number} {onOpen} onDragStart={dragStart} onDragEnd={() => (lifted = null)} />
    </div>
  {/each}
{/snippet}

{#if dropError}<p role="alert" class="text-body-sm text-destructive">{dropError}</p>{/if}
{#if phone}
  <SimpleSelect class="w-full" aria-label="Lane" options={laneOptions} value={phoneLane} onValueChange={onLane} />
  {#if phoneLane === "questions"}
    <BoardLane id="questions" title="Questions" count={grouped.questions.length} shape="page">{@render tiles(grouped.questions, true)}</BoardLane>
  {:else if phoneColumn}
    <BoardLane id={phoneColumn.key} title={phoneColumn.title} count={inLane(phoneColumn.key).length} wipLimit={phoneColumn.wip_limit} laneCount={phoneColumn.count} asking={asking(phoneColumn.key)} meaning={phoneColumn.meaning} shape="page">{@render tiles(inLane(phoneColumn.key))}</BoardLane>
  {/if}
{:else}
  {#if grouped.questions.length}
    <BoardLane id="questions" title="Questions" count={grouped.questions.length} shape="strip">{@render tiles(grouped.questions, true)}</BoardLane>
  {/if}
  {#if !onlyQuestions}
    <!-- The lanes scroll inside this region, up to the panel's edges; the page itself never scrolls sideways. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div use:edgeFade class="edge-fade -mx-[min(1rem,5vw)] flex min-h-72 min-w-0 flex-1 gap-3 overflow-x-auto px-[min(1rem,5vw)] outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:-mx-6 md:px-6 lg:-mx-8 lg:px-8" role="region" aria-label="Board lanes" tabindex="0">
      {#each columns as column (column.id)}
        <BoardLane
          id={column.key}
          title={column.title}
          count={inLane(column.key).length}
          wipLimit={column.wip_limit}
          laneCount={column.count}
          asking={asking(column.key)}
          meaning={column.meaning}
          target={lifted?.lanes?.get(column.key) ?? null}
          onDropCard={(number) => void dropCard(column.key, number)}
        >{@render tiles(inLane(column.key))}</BoardLane>
      {/each}
    </div>
  {/if}
{/if}

<TransitionDialog bind:open={dialogOpen} {slug} card={dialogCard} action={dialogAction} correction={dialogCorrection} columns={corrections(dialogCard)} {nameOf} onDone={onChanged} />
