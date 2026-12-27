<script lang="ts">
  /**
   * One card beside the board: what needs you, its next step, what it is about with its facts, the
   * conversation, and folded below it the record (BRD-3). Everything is read first and edited where it
   * stands; the save bar is only there while something is unsaved. The server decides every right:
   * `permissions` names the fields this person may change, `allowed_actions` the moves.
   */
  import { tick, untrack } from "svelte";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import Pencil from "@lucide/svelte/icons/pencil";
  import Plus from "@lucide/svelte/icons/plus";
  import { DraftGuard, Fact, Facts, IconAction, MoreOptions, SaveState, StateBlock, StatusDot } from "#lib/components/page/index.ts";
  import ChangelogTimeline from "#lib/components/projects/changelog/ChangelogTimeline.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import FormField from "#lib/components/ui/form-field/FormField.svelte";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { boardKeys, fetchCardDetail, fetchQuestions, runBoardWrite, type BoardMember, type BoardView, type CardDetail, type CardSummary, type QuestionView } from "#lib/api/board.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { formatTime } from "#lib/utils/format.ts";
  import BoardText from "./BoardText.svelte";
  import CardFacts from "./CardFacts.svelte";
  import CardHistory from "./CardHistory.svelte";
  import CardMoves from "./CardMoves.svelte";
  import CardTalk from "./CardTalk.svelte";
  import CardText from "./CardText.svelte";
  import EvidenceList from "./EvidenceList.svelte";
  import QuestionThread from "./QuestionThread.svelte";
  import { CARD_FIELDS, eventWords, principalName } from "./board-model.ts";
  import { CardDraft } from "./card-draft.svelte.ts";

  type Props = {
    slug: string;
    /** The card's number or UUID from `?card=`; null closes the sheet. */
    cardRef: string | null;
    /** What the board already knows about it, shown while the rest loads. */
    known?: CardSummary;
    board: BoardView | undefined;
    members: readonly BoardMember[] | undefined;
    me: string | null;
    canManage: boolean;
    hrefOf: (card: Pick<CardSummary, "number">) => string;
    onClose: () => void;
  };
  let { slug, cardRef, known, board, members, me, canManage, hrefOf, onClose }: Props = $props();

  const qc = useQueryClient();
  const nameOf = (id: string) => principalName(id, members, me);
  const open = $derived(cardRef !== null);
  const free = $derived(board?.template !== "evidence");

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
  const running = $derived(threads.filter((question) => question.state === "open" && !forMe.includes(question)));
  const settled = $derived(threads.filter((question) => question.state !== "open"));

  function refresh() {
    void qc.invalidateQueries({ queryKey: boardKeys.all });
    void qc.invalidateQueries({ queryKey: ["board-inbox"] });
  }

  const draft = new CardDraft({
    slug: () => slug,
    free: () => free,
    nameOf,
    reread: async () => (await detail.refetch()).data ?? null,
    onSaved: (update) => {
      qc.setQueryData(boardKeys.card(slug, cardRef ?? ""), (previous: CardDetail | null | undefined) => (previous ? { ...previous, ...update } : previous));
      refresh();
    },
  });
  $effect(() => {
    const current = card;
    if (current) untrack(() => draft.follow(current));
  });

  const TEXTS = CARD_FIELDS.filter((field) => field.type === "markdown");
  const shown = $derived(TEXTS.filter((field) => draft.values[field.key] || draft.editing.has(field.key)));
  const addable = $derived(TEXTS.filter((field) => draft.editable.has(field.key) && !shown.includes(field)));
  async function edit(key: string) {
    draft.editing.add(key);
    await tick();
    setTimeout(() => document.getElementById(`card-${key}`)?.focus(), 60);
  }

  const answer = (op: "question_reply" | "question_close" | "question_followup", question: QuestionView, input: Record<string, unknown>, requestId: string) =>
    runBoardWrite(op, { question_id: question.id, ...input }, requestId).then((result) => {
      if (result.ok) { refresh(); return { ok: true as const }; }
      return { ok: false as const, message: result.message, uncertain: result.uncertain };
    });

  // The confirmation leaves by itself.
  $effect(() => {
    if (!draft.saved) return;
    const timer = setTimeout(() => (draft.saved = false), 2_000);
    return () => clearTimeout(timer);
  });

  async function requestClose() {
    if (draft.busy) return;
    if (draft.dirty && !(await askDiscard(`Discard your changes to card #${card?.number ?? ""}?`))) return;
    if (card) draft.undo(card);
    onClose();
  }
</script>

{#snippet thread(question: QuestionView, answering = false)}
  <QuestionThread
    {question}
    {me}
    {nameOf}
    {answering}
    headingLevel={4}
    people={members ?? []}
    onReply={({ body, choiceId, requestId }) => answer("question_reply", question, { ...(body ? { body } : {}), ...(choiceId ? { choice_id: choiceId } : {}) }, requestId)}
    onClose={({ note, requestId, decision }) => answer("question_close", question, { ...(note ? { note } : {}), ...(decision ? { decision } : {}) }, requestId)}
    onFollowUp={({ body, recipientIds, requestId }) => answer("question_followup", question, { body, recipient_ids: recipientIds }, requestId)}
  />
{/snippet}

<DraftGuard dirty={draft.dirty} preserveOnSamePath />
<Sheet.Root bind:open={() => open, (next) => { if (!next) requestClose(); }}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-6 sm:max-w-3xl" focusSelf>
    {#if !card}
      <Sheet.Header>
        {#if known}<Sheet.Description>#{known.number} · {known.column_title}</Sheet.Description>{/if}
        <Sheet.Title>{known?.title ?? (detail.isPending || detail.isError ? `Card #${cardRef}` : "Card not found")}</Sheet.Title>
      </Sheet.Header>
      {#if detail.isError}<StateBlock state="error" cause={detail.error} message={`Could not load the card: ${detail.error.message}`} onRetry={() => void detail.refetch()} />
      {:else if detail.isPending}<StateBlock state="loading" message="Loading the card" rows={6} />
      {:else}<StateBlock state="empty" message="This card is not on the board" description="It may have moved to another board, or the link is wrong." />{/if}
    {:else}
      <Sheet.Header>
        <Sheet.Description class="tabular-nums">#{card.number} · {card.archived ? "Archived" : card.column_title}{#if !free}{" · "}Version {card.cycle} of this card{/if}</Sheet.Description>
        <div class="flex flex-wrap items-start gap-1" data-row>
          <Sheet.Title class={draft.editing.has("title") ? "sr-only" : "min-w-[min(100%,5rem)] max-w-fit flex-1 [overflow-wrap:anywhere]"}>{card.title}</Sheet.Title>
          {#if draft.editing.has("title")}
            <FormField id="card-title" label="Title" error={draft.errors.title} class="flex-1">
              {#snippet children(control)}<Textarea id="card-title" class="field-sizing-content min-h-10 font-medium pointer-coarse:min-h-11" rows={1} maxlength={300} bind:value={draft.values.title} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
            </FormField>
          {:else if draft.editable.has("title")}
            <div class="row-actions -mt-1"><IconAction label="Edit title" size="sm" onclick={() => void edit("title")}><Pencil aria-hidden="true" /></IconAction></div>
          {/if}
        </div>
      </Sheet.Header>

      {#if detail.isRefetchError}<StateBlock state="stale" cause={detail.error} message={`Could not refresh the card: ${detail.error?.message}`} onRetry={() => void detail.refetch()} />{/if}
      {#if forMe.length}
        <section aria-labelledby="card-needs-you" class="space-y-4 rounded-xl bg-warning-muted/60 p-4">
          <h3 id="card-needs-you" class="flex items-center gap-2 text-body-sm font-semibold text-warning-muted-foreground"><StatusDot state="attention" />Waiting for you</h3>
          {#each forMe as question (question.id)}{@render thread(question, true)}{/each}
        </section>
      {/if}

      <CardMoves {slug} {card} {board} {canManage} {nameOf} onChanged={refresh} waiting={forMe.length > 0} />

      <div class="grid gap-x-8 gap-y-6 md:grid-cols-[minmax(0,1fr)_14.5rem]">
        <section aria-label="Details" class="min-w-0 space-y-5">
          {#each shown as field (field.key)}<CardText {draft} {field} plain={field.key === "description"} />{/each}
          {#if addable.length}
            <div class="flex flex-wrap items-center gap-2">
              {#if !draft.values.description && !draft.editing.has("description") && draft.editable.has("description")}<Button variant="outline" size="sm" onclick={() => void edit("description")}>Add a description</Button>{/if}
              <DropdownMenu.Root>
                <DropdownMenu.Trigger>
                  {#snippet child({ props })}<Button {...props} variant="ghost" size="sm" class="-ml-2 text-muted-foreground"><Plus class="h-4 w-4" aria-hidden="true" /> Add details</Button>{/snippet}
                </DropdownMenu.Trigger>
                <DropdownMenu.Content align="start" class="w-60">
                  {#each addable.filter((field) => field.key !== "description") as field (field.key)}<DropdownMenu.Item onclick={() => void edit(field.key)}>{field.label}</DropdownMenu.Item>{/each}
                </DropdownMenu.Content>
              </DropdownMenu.Root>
            </div>
          {/if}
        </section>
        <CardFacts {slug} {card} {draft} {members} {me} {canManage} {free} {nameOf} hrefOf={(number) => hrefOf({ number })} onChanged={refresh} />
      </div>

      {#if questions.isError}<StateBlock state="error" cause={questions.error} message={`Could not load the questions: ${questions.error.message}`} onRetry={() => void questions.refetch()} />{/if}
      {#if running.length}
        <section aria-labelledby="card-questions" class="space-y-5 border-t pt-6">
          <h3 id="card-questions" class="text-h3">Questions</h3>
          {#each running as question (question.id)}{@render thread(question)}{/each}
        </section>
      {/if}
      <div class="border-t pt-6"><CardTalk {slug} {card} {members} {me} {nameOf} onChanged={refresh} /></div>

      <div class="space-y-1 border-t pt-4 *:has-[[aria-expanded=true]]:pb-5">
        {#if settled.length}<MoreOptions label="Answered questions" summary={String(settled.length)}>{#each settled as question (question.id)}{@render thread(question)}{/each}</MoreOptions>{/if}
        <MoreOptions label={free ? "Checks and decisions" : "Evidence"} summary={String(card.evidence?.length || "None")}><EvidenceList evidence={card.evidence ?? []} template={board?.template ?? "free"} cycle={card.cycle} {nameOf} /></MoreOptions>
        <MoreOptions label="Changelog">{#key card.id}<ChangelogTimeline {slug} cardId={card.id} />{/key}</MoreOptions>
        <MoreOptions label="History" summary={card.history?.events[0] ? `${nameOf(card.history.events[0].actor_id ?? "system")} ${eventWords(card.history.events[0], board?.columns ?? [])}` : undefined}><CardHistory {slug} {card} columns={board?.columns ?? []} {nameOf} /></MoreOptions>
        <MoreOptions label="Technical details">
          <Facts>
            <Fact label="Revision" value={card.revision} />
            <Fact label="Lease generation" value={card.lease_generation} />
            {#if card.source}<Fact label="Imported from" value={`${card.source.kind === "coco_v1" ? "The previous board" : card.source.kind}${card.source.number ? ` (#${card.source.number})` : ""}`} />{/if}
            <Fact label="Card id"><span class="flex min-w-0 items-center gap-1"><span class="min-w-0 break-all font-mono text-body-sm">{card.id}</span><CopyButton value={card.id} variant="ghost" size="icon-sm" aria-label="Copy card id" toastMessage="Card id copied" /></span></Fact>
          </Facts>
          {#if typeof card.original?.description === "string" && card.original.description !== card.description}
            <div><h4 class="mb-1 text-body-sm font-medium text-muted-foreground">As first reported</h4><BoardText text={card.original.description} /></div>
          {/if}
        </MoreOptions>
      </div>

      {#if draft.dirty || draft.editing.size || draft.saved}
        <Sheet.Footer class="animate-arrive justify-between">
          {#if draft.conflict}
            <p role="alert" class="min-w-0 flex-1 basis-64 text-body-sm text-warning">Changed by {draft.conflict.by ? nameOf(draft.conflict.by) : "someone else"}{draft.conflict.at ? ` at ${formatTime(draft.conflict.at, { zone: false })}` : ""} while you edited.</p>
            <div class="flex flex-wrap gap-2">
              <Button variant="outline" onclick={() => void draft.showTheirs()}>Show their version</Button>
              <Button onclick={() => void draft.keepMine()}>Keep mine</Button>
            </div>
          {:else}
            <div class="min-w-0 flex-1 basis-40">{#if draft.error}<p role="alert" class="text-body-sm text-destructive">{draft.error}</p>{:else}<SaveState pending={draft.busy} dirty={draft.dirty} saved={draft.saved} />{/if}</div>
            {#if draft.dirty || draft.editing.size}
              <div class="flex flex-wrap gap-2">
                <Button variant="outline" disabled={draft.busy} onclick={() => draft.undo(card)}>{draft.dirty ? "Undo changes" : "Cancel"}</Button>
                <Button disabled={draft.busy || !draft.dirty} onclick={() => void draft.save()}>{draft.busy ? "Saving…" : "Save card"}</Button>
              </div>
            {/if}
          {/if}
        </Sheet.Footer>
      {/if}
    {/if}
  </Sheet.Content>
</Sheet.Root>
