<script lang="ts">
  /**
   * One card, in fact order: what needs you first, then the next step, the
   * questions, the details, the evidence, comments, the lease, the history,
   * technical details, and the destructive action last (DESIGN.md §5.2 of the
   * board design). The server decides every right: `permissions` says which
   * fields this principal may edit, `allowed_actions` which moves exist and
   * what each still misses. Full screen below 640 px.
   *
   * Saving sends the revision the form was loaded from. A `version_conflict`
   * stays beside the form, names who changed the card and when, and offers
   * "Show their version" and "Keep mine"; nothing merges silently.
   */
  import { untrack } from "svelte";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import * as Collapsible from "#lib/components/ui/collapsible/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import FormField from "#lib/components/ui/form-field/FormField.svelte";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import MessageFrame from "#lib/components/portal/MessageFrame.svelte";
  import MessageContent from "#lib/components/portal/MessageContent.svelte";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import { formatTime } from "#lib/utils/format.ts";
  import QuestionThread from "./QuestionThread.svelte";
  import TransitionDialog from "./TransitionDialog.svelte";
  import EvidenceList from "./EvidenceList.svelte";
  import LeaseBox from "./LeaseBox.svelte";
  import ChangelogTimeline from "#lib/components/projects/changelog/ChangelogTimeline.svelte";
  import {
    CARD_FIELDS,
    PRIO_OPTIONS,
    CARD_TYPE_OPTIONS,
    changedFields,
    conflictOf,
    fieldErrorMap,
    newRequestId,
    principalName,
    refusalSentence,
  } from "./board-model";
  import {
    boardKeys,
    fetchCardDetail,
    fetchCardHistory,
    fetchQuestions,
    runBoardWrite,
    type AllowedAction,
    type BoardMember,
    type BoardView,
    type CardDetail,
    type FeedEvent,
    type QuestionView,
  } from "#lib/api/board.ts";

  type Props = {
    slug: string;
    /** The card's number or UUID from `?card=`; null closes the sheet. */
    cardRef: string | null;
    board: BoardView | undefined;
    members: readonly BoardMember[] | undefined;
    me: string | null;
    canManage: boolean;
    onClose: () => void;
  };
  let { slug, cardRef, board, members, me, canManage, onClose }: Props = $props();

  const qc = useQueryClient();
  const nameOf = (id: string) => principalName(id, members, me);
  const open = $derived(cardRef !== null);

  const detail = createQuery(() => ({
    queryKey: boardKeys.card(slug, cardRef ?? ""),
    queryFn: () => fetchCardDetail(slug, /^\d+$/.test(cardRef ?? "") ? Number(cardRef) : (cardRef ?? "")),
    enabled: open && !!slug,
  }));
  const card = $derived(detail.data ?? null);
  const questions = createQuery(() => ({
    queryKey: [...boardKeys.questions(slug), "card", card?.id ?? ""],
    queryFn: () => fetchQuestions({ slug, card: card!.id }),
    enabled: open && !!card,
  }));
  const threads = $derived<QuestionView[]>(questions.data?.questions ?? []);
  const forMe = $derived(threads.filter((question) => question.state === "open" && question.me.my_status === "pending"));
  const others = $derived(threads.filter((question) => !forMe.includes(question)));

  function refresh() {
    void qc.invalidateQueries({ queryKey: boardKeys.all });
    void qc.invalidateQueries({ queryKey: ["board-inbox"] });
  }

  // ── details form ──
  let values = $state<Record<string, string>>({});
  let labels = $state("");
  let dueAt = $state("");
  let dependsOn = $state("");
  let blockedReason = $state("");
  let baseRevision = $state(0);
  let loadedFor = $state<string | null>(null);
  /** The card as the form was loaded: a save sends only what the operator changed against it, never someone else's newer value. */
  let loaded = $state<CardDetail | null>(null);
  let saveBusy = $state(false);
  let saveError = $state<string | null>(null);
  let saveErrors = $state<Record<string, string>>({});
  let saveUncertain = $state(false);
  let saveId = $state<string | null>(null);
  let conflict = $state<ReturnType<typeof conflictOf>>(null);
  let saved = $state(false);

  const editable = $derived(new Set(card?.permissions.editable_fields ?? []));
  const formFields = $derived(CARD_FIELDS.filter((field) => editable.has(field.key) || (card && card[field.key as keyof CardDetail])));
  const manages = $derived(card?.permissions.can_manage_labels ?? false);
  const free = $derived(board?.template !== "evidence");

  function toLocalInput(iso: string | null): string {
    if (!iso) return "";
    const at = new Date(iso);
    if (!Number.isFinite(at.getTime())) return "";
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
  }
  const listText = (numbers: readonly number[]) => numbers.map((n) => `#${n}`).join(", ");

  function loadForm(from: CardDetail) {
    values = Object.fromEntries(CARD_FIELDS.map((field) => [field.key, from[field.key as keyof CardDetail] == null ? "" : String(from[field.key as keyof CardDetail])]));
    labels = from.labels.join(", ");
    dueAt = toLocalInput(from.due_at);
    dependsOn = listText(from.depends_on);
    blockedReason = from.blocked_reason ?? "";
    baseRevision = from.revision;
    loadedFor = from.id;
    loaded = from;
  }

  const patch = $derived.by(() => {
    const base = loaded;
    if (!base) return {};
    const out: Record<string, unknown> = changedFields(base as unknown as Record<string, unknown>, Object.fromEntries(Object.entries(values).filter(([key]) => editable.has(key))));
    if (manages) {
      const nextLabels = labels.split(",").map((label) => label.trim()).filter(Boolean);
      if (nextLabels.join(",") !== base.labels.join(",")) out.labels = nextLabels;
      if (dueAt !== toLocalInput(base.due_at)) out.due_at = dueAt ? new Date(dueAt).toISOString() : null;
      if (dependsOn.trim() !== listText(base.depends_on)) out.depends_on = dependsOn.split(/[\s,]+/).filter(Boolean).map((part) => Number(part.replace(/^#/, "")));
      if (free && blockedReason !== (base.blocked_reason ?? "")) out.blocked_reason = blockedReason || null;
    }
    return out;
  });
  const dirty = $derived(Object.keys(patch).length > 0);

  // Load the form for a new card; a background refresh replaces it only while nothing is unsaved.
  $effect(() => {
    const current = card;
    if (!current) return;
    untrack(() => {
      if (loadedFor !== current.id || (!dirty && !conflict && current.revision !== baseRevision)) loadForm(current);
    });
  });

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!card || saveBusy || !dirty) return;
    if (Array.isArray(patch.depends_on) && (patch.depends_on as number[]).some((n) => !Number.isInteger(n) || n <= 0)) {
      saveErrors = { depends_on: "Card numbers, like #2, #3." };
      saveError = "Check the marked field.";
      return;
    }
    saveId ??= newRequestId();
    saveBusy = true;
    saved = false;
    const result = await runBoardWrite<CardDetail>("board_card_update", { slug, card: card.id, expected_revision: baseRevision, patch }, saveId);
    saveBusy = false;
    saveUncertain = !result.ok && result.uncertain;
    if (result.ok) {
      saveId = null;
      saveError = null;
      saveErrors = {};
      conflict = null;
      const updated = { ...card, ...result.value.result };
      qc.setQueryData(boardKeys.card(slug, cardRef ?? ""), (previous: CardDetail | null | undefined) => (previous ? { ...previous, ...result.value.result } : previous));
      loadForm(updated);
      saved = true;
      refresh();
      return;
    }
    conflict = conflictOf(result.error);
    saveErrors = fieldErrorMap(result.error?.field_errors);
    saveError = conflict ? null : (refusalSentence(result.error, nameOf) ?? result.message);
    if (!result.uncertain) saveId = null;
  }

  async function showTheirs() {
    conflict = null;
    saveError = null;
    const fresh = await detail.refetch();
    if (fresh.data) loadForm(fresh.data);
  }
  async function keepMine() {
    const current = conflict?.currentRevision;
    await detail.refetch();
    if (current) baseRevision = current;
    conflict = null;
    saveError = null;
  }

  // ── moves ──
  const actions = $derived(card?.allowed_actions ?? []);
  // Corrections (outside the rules, with a reason) go through "Correct lane…", never a plain button.
  const moves = $derived(actions.filter((action) => action.to !== "archive" && action.to !== "restore" && !action.correction));
  const mayCorrect = $derived(canManage || actions.some((action) => action.correction && action.allowed));
  const allowedMoves = $derived(moves.filter((action) => action.allowed));
  const blockedMoves = $derived(moves.filter((action) => !action.allowed));
  const archive = $derived(actions.find((action) => action.to === "archive" && action.allowed && !action.correction) ?? null);
  const restore = $derived(actions.find((action) => action.to === "restore" && action.allowed && !action.correction) ?? null);
  let moveTarget = $state("");
  let dialogOpen = $state(false);
  let dialogAction = $state<AllowedAction | null>(null);
  let dialogCorrection = $state(false);
  let moveBusy = $state(false);
  let moveError = $state<string | null>(null);
  let moveId = $state<string | null>(null);

  const needsDialog = (action: AllowedAction) => action.params.length > 0;

  async function applyMove(action: AllowedAction) {
    if (!card || moveBusy) return;
    if (needsDialog(action)) {
      dialogAction = action;
      dialogCorrection = false;
      dialogOpen = true;
      return;
    }
    moveId ??= newRequestId();
    moveBusy = true;
    const result = await runBoardWrite<CardDetail>("board_card_transition", { slug, card: card.id, expected_revision: card.revision, to: action.to }, moveId);
    moveBusy = false;
    if (result.ok) { moveId = null; moveError = null; moveTarget = ""; refresh(); return; }
    if (result.error?.field_errors?.length) {
      // The rule wants more than the click: the dialog asks for it.
      moveId = null;
      dialogAction = { ...action, missing: result.error.field_errors };
      dialogCorrection = false;
      dialogOpen = true;
      return;
    }
    moveError = refusalSentence(result.error, nameOf) ?? result.message;
    if (!result.uncertain) moveId = null;
  }

  function moveSelected() {
    const action = allowedMoves.find((entry) => entry.to === moveTarget);
    if (action) void applyMove(action);
  }

  // ── archive ──
  let archiveOpen = $state(false);
  let archiveReason = $state("");
  let archiveBusy = $state(false);
  let archiveError = $state<string | null>(null);
  let archiveId = $state<string | null>(null);
  async function archiveCard() {
    if (!card || !archive) return;
    archiveId ??= newRequestId();
    archiveBusy = true;
    const result = await runBoardWrite("board_card_transition", { slug, card: card.id, expected_revision: card.revision, to: "archive", ...(archiveReason.trim() ? { params: { reason: archiveReason.trim() } } : {}) }, archiveId);
    archiveBusy = false;
    if (result.ok) { archiveOpen = false; archiveId = null; refresh(); return; }
    archiveError = refusalSentence(result.error, nameOf) ?? result.message;
    if (!result.uncertain) archiveId = null;
  }

  // ── questions ──
  const replyTo = (question: QuestionView) => async ({ body, choiceId, requestId }: { body: string; choiceId: string | null; requestId: string }) => {
    const result = await runBoardWrite("question_reply", { question_id: question.id, ...(body ? { body } : {}), ...(choiceId ? { choice_id: choiceId } : {}) }, requestId);
    if (result.ok) { refresh(); return { ok: true as const }; }
    return { ok: false as const, message: result.message, uncertain: result.uncertain };
  };
  const closeQuestion = (question: QuestionView) => async ({ note, requestId, decision }: { note: string; requestId: string; decision?: Record<string, string> }) => {
    const result = await runBoardWrite("question_close", { question_id: question.id, ...(note ? { note } : {}), ...(decision ? { decision } : {}) }, requestId);
    if (result.ok) { refresh(); return { ok: true as const }; }
    return { ok: false as const, message: result.message, uncertain: result.uncertain };
  };
  const followUp = (question: QuestionView) => async ({ body, recipientIds, requestId }: { body: string; recipientIds: string[]; requestId: string }) => {
    const result = await runBoardWrite("question_followup", { question_id: question.id, body, recipient_ids: recipientIds }, requestId);
    if (result.ok) { refresh(); return { ok: true as const }; }
    return { ok: false as const, message: result.message, uncertain: result.uncertain };
  };

  let askOpen = $state(false);
  let askBody = $state("");
  let askTo = $state<string[]>([]);
  let askBusy = $state(false);
  let askError = $state<string | null>(null);
  let askErrors = $state<Record<string, string>>({});
  let askId = $state<string | null>(null);
  const recipients = $derived((members ?? []).filter((member) => member.id !== me));
  async function ask(event: SubmitEvent) {
    event.preventDefault();
    if (!card || askBusy) return;
    if (!askBody.trim() || !askTo.length) {
      askErrors = { ...(askBody.trim() ? {} : { body: "Write the question." }), ...(askTo.length ? {} : { recipient_ids: "Choose who answers." }) };
      askError = "The question is not complete.";
      return;
    }
    askId ??= newRequestId();
    askBusy = true;
    const result = await runBoardWrite("question_ask", { slug, card: card.id, body: askBody.trim(), recipient_ids: askTo }, askId);
    askBusy = false;
    if (result.ok) { askOpen = false; askBody = ""; askTo = []; askId = null; askError = null; askErrors = {}; refresh(); return; }
    askErrors = fieldErrorMap(result.error?.field_errors);
    askError = result.message;
    if (!result.uncertain) askId = null;
  }

  // ── comments ──
  let commentBody = $state("");
  let commentBusy = $state(false);
  let commentError = $state<string | null>(null);
  let commentId = $state<string | null>(null);
  async function comment(event: SubmitEvent) {
    event.preventDefault();
    if (!card || commentBusy || !commentBody.trim()) return;
    commentId ??= newRequestId();
    commentBusy = true;
    const result = await runBoardWrite("board_comment_add", { slug, card: card.id, body: commentBody.trim() }, commentId);
    commentBusy = false;
    if (result.ok) { commentBody = ""; commentId = null; commentError = null; refresh(); return; }
    commentError = result.message;
    if (!result.uncertain) commentId = null;
  }

  // ── history ──
  let older = $state<FeedEvent[]>([]);
  let olderCursor = $state<string | null | undefined>(undefined);
  let olderBusy = $state(false);
  $effect(() => {
    void card?.id;
    untrack(() => { older = []; olderCursor = undefined; });
  });
  const history = $derived([...(card?.history?.events ?? []), ...older]);
  const historyCursor = $derived(olderCursor === undefined ? (card?.history?.next_cursor ?? null) : olderCursor);
  async function loadOlder() {
    if (!card || !historyCursor || olderBusy) return;
    olderBusy = true;
    try {
      const page = await fetchCardHistory(slug, card.id, historyCursor);
      const next = page.cards[0]?.history;
      older = [...older, ...(next?.events ?? [])];
      olderCursor = next?.next_cursor ?? null;
    } finally {
      olderBusy = false;
    }
  }
  const EVENT_WORDS: Record<string, string> = {
    "card.created": "Created the card", "card.updated": "Changed the card", "card.moved": "Moved the card", "card.reordered": "Reordered the card",
    "card.archived": "Archived the card", "card.restored": "Restored the card", "card.imported": "Imported the card",
    "claim.acquired": "Took the lease", "claim.released": "Released the lease", "claim.expired": "Lease lapsed", "claim.taken_over": "Took the lease over",
    "evidence.added": "Recorded evidence", "comment.added": "Commented", "comment.edited": "Edited a comment",
    "question.created": "Asked a question", "question.answered": "Answered a question", "question.followup": "Followed up", "question.closed": "Closed a question",
  };
  function eventWords(event: FeedEvent): string {
    const base = EVENT_WORDS[event.type] ?? event.type;
    if (event.type === "card.moved" && typeof event.data.to === "string") {
      const lane = board?.columns.find((column) => column.key === event.data.to)?.title ?? event.data.to;
      return `Moved the card to ${lane}`;
    }
    return base;
  }

  function requestClose() {
    if (saveBusy || moveBusy) return;
    if (dirty && !window.confirm(`Discard your changes to card #${card?.number ?? ""}?`)) return;
    onClose();
  }
</script>

<DraftGuard {dirty} preserveOnSamePath />
<Sheet.Root bind:open={() => open, (next) => { if (!next) requestClose(); }}>
  <Sheet.Content side="right" class="w-full overflow-y-auto sm:max-w-2xl">
    {#if detail.isPending && open}
      <Sheet.Header><Sheet.Title>Card {cardRef ? `#${cardRef}` : ""}</Sheet.Title></Sheet.Header>
      <StateBlock state="loading" message="Loading the card" rows={6} />
    {:else if detail.isError}
      <Sheet.Header><Sheet.Title>Card {cardRef ? `#${cardRef}` : ""}</Sheet.Title></Sheet.Header>
      <StateBlock state="error" cause={detail.error} message={`Could not load the card: ${detail.error.message}`} onRetry={() => void detail.refetch()} />
    {:else if !card}
      <Sheet.Header><Sheet.Title>Card not found</Sheet.Title></Sheet.Header>
      <StateBlock state="empty" message="That card is not on this board" description="It may have been moved to another board or the link is wrong." />
    {:else}
      <Sheet.Header>
        <Sheet.Title class="break-words pr-8"><span class="tabular-nums text-muted-foreground">#{card.number}</span> {card.title}</Sheet.Title>
        <Sheet.Description>
          {card.archived ? "Archived" : card.column_title} · Revision {card.revision}{#if board?.template === "evidence"} · Version {card.cycle} of this card{/if}
        </Sheet.Description>
      </Sheet.Header>

      <div class="mt-4 space-y-6">
        {#if forMe.length}
          <section aria-labelledby="card-needs-you" class="space-y-2">
            <h3 id="card-needs-you" class="flex items-center gap-1.5 text-body font-semibold text-warning-muted-foreground"><WarningIcon class="h-4 w-4" aria-hidden="true" />Needs you</h3>
            {#each forMe as question (question.id)}
              <QuestionThread {question} {me} {nameOf} answering headingLevel={4} onReply={replyTo(question)} />
            {/each}
          </section>
        {/if}

        {#if !card.archived && moves.length}
          <section aria-labelledby="card-next" class="space-y-2">
            <h3 id="card-next" class="text-body font-semibold">Next step</h3>
            {#if allowedMoves.length}
              <div class="flex flex-wrap gap-2">
                {#each allowedMoves.slice(0, 4) as action (action.to)}
                  <Button size="sm" variant="outline" disabled={moveBusy} onclick={() => void applyMove(action)}>{action.label === "Move" ? `Move to ${board?.columns.find((column) => column.key === action.to)?.title ?? action.to}` : action.label}</Button>
                {/each}
              </div>
              <div class="flex flex-wrap items-end gap-2">
                <div class="grid min-w-[min(14rem,100%)] gap-1">
                  <label for="card-move-target" class="text-body-sm font-medium">Move to…</label>
                  <SimpleSelect
                    id="card-move-target"
                    value={moveTarget}
                    onValueChange={(value) => (moveTarget = value)}
                    placeholder="Choose a lane"
                    options={allowedMoves.map((action) => ({ value: action.to, label: `${board?.columns.find((column) => column.key === action.to)?.title ?? action.to}${action.label !== "Move" ? ` (${action.label})` : ""}` }))}
                  />
                </div>
                <Button size="sm" disabled={!moveTarget || moveBusy} onclick={moveSelected}>Move</Button>
                {#if mayCorrect}<Button size="sm" variant="ghost" onclick={() => { dialogAction = null; dialogCorrection = true; dialogOpen = true; }}>Correct lane…</Button>{/if}
              </div>
            {/if}
            {#if blockedMoves.length}
              <ul class="space-y-1 text-body-sm text-muted-foreground" aria-label="Steps not possible yet">
                {#each blockedMoves as action (action.to)}
                  <li><span class="text-foreground">{action.label}</span>: {action.missing.map((miss) => miss.next_step ?? miss.message).join(" ")}</li>
                {/each}
              </ul>
            {/if}
            {#if moveError}<p role="alert" class="text-body-sm text-destructive">{moveError}</p>{/if}
            {#each allowedMoves.flatMap((action) => action.advisories) as advisory (advisory.code + advisory.message)}
              <p class="text-body-sm text-muted-foreground">{advisory.message}</p>
            {/each}
          </section>
        {/if}

        <section aria-labelledby="card-questions" class="space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 id="card-questions" class="text-body font-semibold">Questions</h3>
            {#if card.permissions.can_ask_question && !askOpen}<Button size="sm" variant="outline" onclick={() => (askOpen = true)}>Ask a question</Button>{/if}
          </div>
          {#if askOpen}
            <form class="space-y-3 rounded-lg border border-border p-3" onsubmit={ask} novalidate>
              {#if askError}<p role="alert" class="text-body-sm text-destructive">{askError}</p>{/if}
              <fieldset class="space-y-1" aria-describedby={askErrors.recipient_ids ? "ask-to-error" : undefined}>
                <legend class="text-body-sm font-medium">Who answers</legend>
                {#if !recipients.length}<p class="text-body-sm text-muted-foreground">Nobody else takes part in this board yet.</p>{/if}
                {#each recipients as member (member.id)}
                  <div class="flex items-center gap-2">
                    <Checkbox id={`ask-${member.id}`} checked={askTo.includes(member.id)} onCheckedChange={(value) => (askTo = value ? [...askTo, member.id] : askTo.filter((id) => id !== member.id))} />
                    <label for={`ask-${member.id}`} class="text-body-sm">{member.name}{member.kind === "agent" ? " · agent" : ""}</label>
                  </div>
                {/each}
                {#if askErrors.recipient_ids}<p id="ask-to-error" class="text-body-sm text-destructive">{askErrors.recipient_ids}</p>{/if}
              </fieldset>
              <FormField id="ask-body" label="Question" error={askErrors.body} required>
                {#snippet children(control)}<Textarea id="ask-body" rows={3} bind:value={askBody} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
              </FormField>
              <div class="flex gap-2">
                <Button size="sm" type="submit" disabled={askBusy}>{askBusy ? "Asking…" : "Ask question"}</Button>
                <Button size="sm" variant="ghost" type="button" onclick={() => { askOpen = false; askError = null; askErrors = {}; }}>Cancel</Button>
              </div>
            </form>
          {/if}
          {#if questions.isError}
            <StateBlock state="error" cause={questions.error} message={`Could not load the questions: ${questions.error.message}`} onRetry={() => void questions.refetch()} />
          {:else if questions.isPending}
            <StateBlock state="loading" message="Loading the questions" rows={2} />
          {:else if !others.length && !forMe.length}
            <p class="text-body-sm text-muted-foreground">No questions about this card.</p>
          {:else}
            {#each others as question (question.id)}
              <QuestionThread {question} {me} {nameOf} headingLevel={4} onReply={replyTo(question)} onClose={closeQuestion(question)} onFollowUp={followUp(question)} people={members ?? []} />
            {/each}
          {/if}
        </section>

        <section aria-labelledby="card-details" class="space-y-3">
          <h3 id="card-details" class="text-body font-semibold">Details</h3>
          {#if conflict}
            <div role="alert" class="space-y-2 rounded-md border border-border p-3 text-body-sm">
              <p class="flex items-start gap-1.5"><WarningIcon class="mt-0.5 h-4 w-4 shrink-0 text-warning-muted-foreground" aria-hidden="true" />Changed by {conflict.by ? nameOf(conflict.by) : "someone else"}{conflict.at ? ` at ${formatTime(conflict.at)}` : ""} while you edited. Your changes are not saved yet.</p>
              <div class="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onclick={() => void showTheirs()}>Show their version</Button>
                <Button size="sm" variant="outline" onclick={() => void keepMine()}>Keep mine</Button>
              </div>
            </div>
          {/if}
          <form class="space-y-3" onsubmit={save} novalidate>
            {#if saveError}<p role="alert" class="text-body-sm text-destructive">{saveError}{saveUncertain ? " Try again: the change is not made twice." : ""}</p>{/if}
            {#each formFields as field (field.key)}
              {@const can = editable.has(field.key)}
              <FormField id={`card-${field.key}`} label={field.label} error={saveErrors[field.key]}>
                {#snippet children(control)}
                  {#if field.type === "card_type"}
                    <SimpleSelect id={`card-${field.key}`} options={[...CARD_TYPE_OPTIONS]} value={values[field.key] ?? ""} onValueChange={(value) => (values[field.key] = value)} disabled={!can} aria-describedby={control.describedBy} />
                  {:else if field.type === "prio"}
                    <SimpleSelect id={`card-${field.key}`} options={[...PRIO_OPTIONS]} value={values[field.key] ?? "normal"} onValueChange={(value) => (values[field.key] = value)} disabled={!can} aria-describedby={control.describedBy} />
                  {:else if field.type === "markdown"}
                    <Textarea id={`card-${field.key}`} rows={field.key === "description" ? 5 : 3} bind:value={values[field.key]} readonly={!can} aria-describedby={control.describedBy} aria-invalid={control.invalid} />
                  {:else}
                    <Input id={`card-${field.key}`} bind:value={values[field.key]} readonly={!can} aria-describedby={control.describedBy} aria-invalid={control.invalid} />
                  {/if}
                {/snippet}
              </FormField>
            {/each}
            {#if manages}
              <FormField id="card-labels" label="Labels" hint="Names separated by commas." error={saveErrors.labels}>
                {#snippet children(control)}<Input id="card-labels" bind:value={labels} aria-describedby={control.describedBy} />{/snippet}
              </FormField>
              {#if free}
                <FormField id="card-due" label="Due" error={saveErrors.due_at}>
                  {#snippet children(control)}<Input id="card-due" type="datetime-local" bind:value={dueAt} aria-describedby={control.describedBy} />{/snippet}
                </FormField>
                <FormField id="card-depends" label="Depends on" hint="Card numbers this one waits on, like #2, #3." error={saveErrors.depends_on}>
                  {#snippet children(control)}<Input id="card-depends" bind:value={dependsOn} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
                </FormField>
                <FormField id="card-blocked" label="Blocked because" error={saveErrors.blocked_reason}>
                  {#snippet children(control)}<Input id="card-blocked" bind:value={blockedReason} aria-describedby={control.describedBy} />{/snippet}
                </FormField>
              {/if}
            {:else if card.labels.length || card.depends_on.length}
              <p class="text-body-sm text-muted-foreground">{#if card.labels.length}Labels: {card.labels.join(", ")}{/if}{#if card.depends_on.length} · Depends on {listText(card.depends_on)}{/if}</p>
            {/if}
            {#if editable.size || manages}
              <div class="flex flex-wrap items-center gap-2">
                <Button type="submit" size="sm" disabled={!dirty || saveBusy || conflict !== null}>{saveBusy ? "Saving…" : "Save card"}</Button>
                {#if saved && !dirty}<span class="text-body-sm text-muted-foreground" role="status">Saved</span>{:else if dirty}<span class="text-body-sm text-muted-foreground">Unsaved changes</span>{/if}
              </div>
            {:else}
              <p class="text-body-sm text-muted-foreground">You may read this card but not change its fields.</p>
            {/if}
          </form>
        </section>

        <section aria-labelledby="card-evidence" class="space-y-2">
          <h3 id="card-evidence" class="text-body font-semibold">{free ? "Verifications and decisions" : "Evidence"}</h3>
          <EvidenceList evidence={card.evidence ?? []} template={board?.template ?? "free"} cycle={card.cycle} {nameOf} />
        </section>

        <section aria-labelledby="card-comments" class="space-y-2">
          <h3 id="card-comments" class="text-body font-semibold">Comments</h3>
          {#each card.comments?.comments ?? [] as entry (entry.id)}
            <MessageFrame id={`comment-${entry.id}`} name={nameOf(entry.author_id)} createdAt={entry.created_at} operator={entry.author_id === me} class="my-2">
              <MessageContent text={entry.body ?? entry.body_preview ?? ""} />
            </MessageFrame>
          {:else}
            <p class="text-body-sm text-muted-foreground">No comments yet.</p>
          {/each}
          {#if card.permissions.can_comment}
            <form class="space-y-2" onsubmit={comment}>
              <label for="card-comment" class="text-body-sm font-medium">Add a comment</label>
              <Textarea id="card-comment" rows={2} bind:value={commentBody} />
              {#if commentError}<p role="alert" class="text-body-sm text-destructive">{commentError}</p>{/if}
              <Button size="sm" type="submit" variant="outline" disabled={commentBusy || !commentBody.trim()}>{commentBusy ? "Sending…" : "Comment"}</Button>
            </form>
          {/if}
        </section>

        <section aria-labelledby="card-lease" class="space-y-2">
          <h3 id="card-lease" class="text-body font-semibold">Lease</h3>
          <LeaseBox {slug} cardId={card.id} cardNumber={card.number} lease={card.lease_detail ?? null} {me} {canManage} {nameOf} onChanged={refresh} />
        </section>

        <section aria-labelledby="card-history" class="space-y-2">
          <h3 id="card-history" class="text-body font-semibold">History</h3>
          {#if history.length}
            <ol class="space-y-1 text-body-sm">
              {#each history as event (event.id)}
                <li class="flex flex-wrap gap-x-2">
                  <span class="font-medium">{nameOf(event.actor_id ?? "system")}</span>
                  <span>{eventWords(event)}</span>
                  <span class="text-muted-foreground"><Timestamp value={event.created_at} />{#if event.card_revision} · revision {event.card_revision}{/if}</span>
                </li>
              {/each}
            </ol>
            {#if historyCursor}<Button size="sm" variant="ghost" disabled={olderBusy} onclick={() => void loadOlder()}>{olderBusy ? "Loading…" : "Load older"}</Button>{/if}
          {:else}
            <p class="text-body-sm text-muted-foreground">No history yet.</p>
          {/if}
        </section>

        <section aria-labelledby="card-changelog" class="space-y-2">
          <h3 id="card-changelog" class="text-body font-semibold">Changelog</h3>
          <!-- The changelog's table scrolls in its own region on a narrow sheet (ACC-4), never the sheet itself. -->
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div class="min-w-0 max-w-full overflow-x-auto" role="region" aria-label="Changelog of this card" tabindex="0">
            {#key card.id}<ChangelogTimeline {slug} cardId={card.id} />{/key}
          </div>
        </section>

        <Collapsible.Root>
          <Collapsible.Trigger class="min-h-8 text-body-sm font-medium text-muted-foreground hover:text-foreground">Technical details</Collapsible.Trigger>
          <Collapsible.Content>
            <dl class="mt-2 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 text-body-sm">
              <dt class="text-muted-foreground">Card id</dt><dd class="break-all font-mono">{card.id}</dd>
              <dt class="text-muted-foreground">Created</dt><dd><Timestamp value={card.created_at} absolute /> by {nameOf(card.created_by ?? "system")}</dd>
              <dt class="text-muted-foreground">Lease generation</dt><dd class="tabular-nums">{card.lease_generation}</dd>
              {#if card.source}<dt class="text-muted-foreground">Imported from</dt><dd>{card.source.kind === "coco_v1" ? "The earlier board" : card.source.kind}{card.source.number ? ` (#${card.source.number})` : ""}</dd>{/if}
            </dl>
            {#if card.original && typeof card.original.description === "string" && card.original.description !== card.description}
              <p class="mt-2 text-body-sm font-medium">Original report</p>
              <MessageContent text={String(card.original.description)} />
            {/if}
          </Collapsible.Content>
        </Collapsible.Root>

        {#if archive || restore}
          <section aria-labelledby="card-danger" class="space-y-2 border-t border-border pt-4">
            <h3 id="card-danger" class="text-body font-semibold">Archive</h3>
            {#if archive}
              <Button size="sm" variant="outline" onclick={() => { archiveOpen = true; archiveError = null; }}>Archive card…</Button>
            {:else if restore}
              <Button size="sm" variant="outline" disabled={moveBusy} onclick={() => restore && void applyMove(restore)}>Restore card</Button>
            {/if}
          </section>
        {/if}
      </div>
    {/if}
  </Sheet.Content>
</Sheet.Root>

<TransitionDialog bind:open={dialogOpen} {slug} {card} action={dialogAction} correction={dialogCorrection} columns={board?.columns ?? []} {nameOf} onDone={() => { moveTarget = ""; refresh(); }} />

<ConfirmDialog
  bind:open={archiveOpen}
  title={card ? `Archive card #${card.number} “${card.title}”?` : "Archive card?"}
  description="The card leaves the board for everyone and its lease ends. It stays searchable in the archive with its history, and a manager can restore it."
  confirmLabel="Archive card"
  busyLabel="Archiving…"
  destructive
  busy={archiveBusy}
  error={archiveError}
  onConfirm={archiveCard}
>
  <label for="archive-reason" class="text-body-sm font-medium">Reason (optional)</label>
  <Textarea id="archive-reason" rows={2} bind:value={archiveReason} />
</ConfirmDialog>
