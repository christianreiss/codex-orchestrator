<script lang="ts">
  /**
   * One question: who asks, the question as text, and how to answer it, with a choice or in words on
   * demand. Below it, quietly, what came back. It holds no query: the card sheet, the Questions page and
   * a plan pass a question and callbacks. A callback gets the request id of its intent, kept while the
   * same intent is tried again; an answer in words survives a reload.
   */
  import { tick, untrack, type Snippet } from "svelte";
  import Check from "@lucide/svelte/icons/check";
  import Gavel from "@lucide/svelte/icons/gavel";
  import MessageCircleQuestionMark from "@lucide/svelte/icons/message-circle-question-mark";
  import RowActions, { type RowAction } from "#lib/components/data-table/RowActions.svelte";
  import { DraftGuard, MoreOptions, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import type { HandlingStatus, QuestionMessage, QuestionView } from "#lib/api/board.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import BoardPerson from "./BoardPerson.svelte";
  import BoardText from "./BoardText.svelte";
  import { answerChoices, draftKey, newRequestId } from "./board-model.ts";

  type Outcome = { ok: true } | { ok: false; message: string; uncertain?: boolean };
  type Props = {
    question: QuestionView;
    /** The signed-in principal, for the draft key and "You". */
    me: string | null;
    nameOf: (id: string) => string;
    /** The question waits for this principal's answer. */
    answering?: boolean;
    /** Heading level of the question line; the page decides the outline. */
    headingLevel?: 3 | 4;
    onReply?: (input: { body: string; choiceId: string | null; requestId: string }) => Promise<Outcome>;
    /** Close, or with `decision` record what the author decided themselves. */
    onClose?: (input: { note: string; requestId: string; decision?: { choice_id?: string; text: string; rationale: string } }) => Promise<Outcome>;
    /** Ask named recipients again in the same thread; only they become pending. */
    onFollowUp?: (input: { body: string; recipientIds: string[]; requestId: string }) => Promise<Outcome>;
    /** The board's members: whom a follow-up may address, and whose marks stand beside the names. */
    people?: readonly { id: string; name: string; engine?: string }[];
    onMarkRead?: (messageIds: string[]) => Promise<Outcome>;
    /** The full thread is still loading; the opening is here already. */
    loadingThread?: boolean;
    /** Unread answers this view shows; "Mark read" marks exactly these. */
    unreadIds?: readonly string[];
    /** What the question is about, on the line of its author: a link to the card. */
    about?: Snippet;
    /** A decision point under an answer, asked for right below the thread: not listed a second time. */
    pointId?: string;
    children?: Snippet;
  };
  let { question, me, nameOf, answering = false, headingLevel = 3, onReply, onClose, onFollowUp, people = [], onMarkRead, unreadIds = [], loadingThread = false, about, pointId, children }: Props = $props();

  const id = $derived(question.id);
  const key = $derived(draftKey(id, me));
  let mode = $state<"words" | "follow" | "close" | "decide" | null>(null);
  let busy = $state(false);
  let marking = $state(false);
  let outcome = $state<Outcome | null>(null);
  let answer = $state("");
  let note = $state("");
  let decided = $state({ text: "", why: "", choice: "" });
  let again = $state<{ body: string; to: string[] }>({ body: "", to: [] });
  /** One request id per intent, kept until the server has answered it. */
  const requests: Record<string, string> = {};

  // The draft belongs to this question: it comes back when the thread mounts or changes.
  $effect(() => {
    const k = key;
    untrack(() => {
      try { answer = sessionStorage.getItem(k) ?? ""; } catch { answer = ""; }
      mode = answer ? "words" : null;
    });
  });
  function remember(next: string) {
    answer = next;
    try { if (next) sessionStorage.setItem(key, next); else sessionStorage.removeItem(key); } catch { /* storage full or off: the draft stays in memory */ }
  }

  const open = $derived(question.state === "open");
  const mine = $derived(question.author_id === me);
  const author = $derived(nameOf(question.author_id));
  const title = $derived.by(() => {
    if (question.kind === "decision") return open && !mine ? `${author} needs a decision` : `${author} asked for a decision`;
    return open && !mine ? `${author} asks` : `${author} asked`;
  });
  const opening = $derived(question.messages?.find((message) => message.kind === "question"));
  const later = $derived((question.messages ?? []).filter((message) => message !== opening));
  const choiceLabel = (choiceId: string | null | undefined) => question.choices.find((choice) => choice.id === choiceId)?.label;
  const waitingFor = $derived(open ? question.recipients.filter((recipient) => recipient.status === "pending" && recipient.id !== me).map((recipient) => nameOf(recipient.id)) : []);
  const ending = $derived.by(() => {
    if (open) return null;
    const { kind, choice_id, note } = question.outcome ?? { kind: "closed" as const, choice_id: null, note: null };
    const word = kind === "decided" ? "Decided" : kind === "answered" ? "Answered" : "Closed";
    return `${word}${choiceLabel(choice_id) ? `: ${choiceLabel(choice_id)}` : ""}${note ? ` · ${note}` : ""}`;
  });

  const canAnswer = $derived(open && !!onReply && (question.me.can_answer || question.me.can_reply) && (answering || question.me.my_status === "pending"));
  const choices = $derived(answerChoices(question));
  const inWords = $derived(question.answer_mode !== "choice");
  /** What the author recommends: marked in its button, or said here where the answer is words only. */
  const recommended = $derived(choices.some((choice) => choice.id === question.recommended?.choice_id) ? undefined : choiceLabel(question.recommended?.choice_id));
  const advice = $derived([recommended && `Recommended: ${recommended}`, question.recommended?.reason].filter(Boolean).join(" · "));
  const waits = $derived(waitingFor.length ? `${question.me.my_status === "pending" ? "Also waiting for" : "Waiting for"} ${waitingFor.join(", ")}` : "");
  /** An answer in words comes back by itself; what is typed for the other three would be gone. */
  const unsent = $derived(mode === "follow" ? again.body : mode === "decide" ? decided.text + decided.why : mode === "close" ? note : "");

  const actions = $derived<RowAction[]>(open ? [
    ...(question.me.can_follow_up && onFollowUp ? [{ label: "Follow up…", icon: MessageCircleQuestionMark, onClick: () => show("follow") }] : []),
    ...(question.me.can_decide && onClose ? [{ label: "Decide it yourself…", icon: Gavel, onClick: () => show("decide") }] : []),
    ...(question.me.can_close && onClose ? [{ label: "Close question…", icon: Check, onClick: () => show("close") }] : []),
  ] : []);

  const said = (message: QuestionMessage) => {
    const to = message.target_ids.map(nameOf).join(", ");
    return message.kind === "followup" ? `asked ${to ? `${to} again` : "again"}` : message.kind === "close" ? "closed it" : message.kind === "reply" ? "replied" : "answered";
  };
  const RECIPIENT = { pending: "Pending", answered: "Answered", closed: "Not answered" };
  const POINT: Record<HandlingStatus, string> = { in_progress: "In progress", resolved: "Done", waiting_on_other: "Waits for someone else", needs_author_decision: "Needs a decision" };
  const points = (message: QuestionMessage) => (message.handling?.points ?? []).filter((point) => point.id !== pointId);

  /** Sent with something missing: each field says what, and the first one takes the focus (INT-2). */
  let asked = $state(false);
  let box = $state<HTMLElement | null>(null);
  function incomplete() {
    asked = true;
    outcome = null;
    void focusInvalid(box);
  }

  async function show(next: typeof mode) {
    mode = next;
    outcome = null;
    asked = false;
    // After the menu has given the focus back to its button.
    await tick();
    setTimeout(() => document.getElementById(`${next}-${id}`)?.focus(), 60);
  }

  async function run(intent: string, send: (requestId: string) => Promise<Outcome>, done: () => void) {
    if (busy) return;
    requests[intent] ??= newRequestId();
    busy = true;
    outcome = null;
    try {
      const result = await send(requests[intent]);
      outcome = result;
      if (result.ok) { delete requests[intent]; mode = null; done(); }
    } finally {
      busy = false;
    }
  }
  const reply = (choiceId: string | null) => {
    // Words that were put away again are not sent along with a choice.
    const body = mode === "words" ? answer.trim() : "";
    if (!onReply || (!choiceId && !body)) return;
    void run(`reply ${choiceId ?? ""}`, (requestId) => onReply({ body, choiceId, requestId }), () => remember(""));
  };
  const close = () => void run("close", (requestId) => onClose!({ note: note.trim(), requestId }), () => (note = ""));
  function decide() {
    if (!decided.text.trim() || !decided.why.trim()) { incomplete(); return; }
    const decision = { ...(decided.choice ? { choice_id: decided.choice } : {}), text: decided.text.trim(), rationale: decided.why.trim() };
    void run("decide", (requestId) => onClose!({ note: "", requestId, decision }), () => (decided = { text: "", why: "", choice: "" }));
  }
  function followUp() {
    if (!again.body.trim() || !again.to.length) { incomplete(); return; }
    void run("follow", (requestId) => onFollowUp!({ body: again.body.trim(), recipientIds: again.to, requestId }), () => (again = { body: "", to: [] }));
  }
  async function markRead() {
    if (!onMarkRead || marking || !unreadIds.length) return;
    marking = true;
    try { outcome = await onMarkRead([...unreadIds]); } finally { marking = false; }
  }
</script>

{#snippet buttons(label: string, send: () => void, ready = true)}
  <div class="flex flex-wrap gap-2">
    <Button size="sm" disabled={busy || !ready} onclick={send}>{busy ? "Sending…" : label}</Button>
    <Button size="sm" variant="ghost" disabled={busy} onclick={() => { mode = null; outcome = null; }}>Cancel</Button>
  </div>
{/snippet}

<DraftGuard dirty={unsent.trim() !== ""} />
<section bind:this={box} class="flex min-w-0 gap-3" aria-labelledby="question-{id}">
  <BoardPerson id={question.author_id} members={people} class="max-sm:hidden" />
  <div class="min-w-0 flex-1 space-y-3">
    <div class="space-y-1">
      <header class="flex min-w-0 items-start gap-2">
        <div class="flex min-h-6 min-w-0 flex-1 flex-wrap items-center gap-x-2 text-body-sm text-muted-foreground">
          <svelte:element this={`h${headingLevel}`} id="question-{id}" class="text-body font-semibold text-foreground">{title}</svelte:element>
          {@render about?.()}
          <Timestamp value={question.created_at} class={about ? "ml-auto" : undefined} />
        </div>
        {#if actions.length}<div class="-my-1 -mr-1.5"><RowActions label="Actions for this question" {actions} /></div>{/if}
      </header>
      <BoardText text={opening?.body ?? question.body_preview ?? ""} quiet={mine} />
      {#if loadingThread && !opening}<p class="text-body-sm text-muted-foreground" role="status">Loading the rest…</p>{/if}
    </div>

    {#each later as message (message.id)}
      <div class="flex min-w-0 gap-2.5" id="message-{message.id}">
        <BoardPerson id={message.author_id} members={people} class="h-5 w-5 [&_svg]:h-3 [&_svg]:w-3" />
        <div class="min-w-0 flex-1 space-y-0.5">
          <p class="text-body-sm text-muted-foreground"><span class="font-medium text-foreground">{nameOf(message.author_id)}</span> {said(message)} <Timestamp value={message.created_at} />{#if message.unread_for_me}{" · "}<span class="font-medium text-primary">New</span>{/if}</p>
          {#if message.choice_id}<p class="text-body font-medium">{choiceLabel(message.choice_id) ?? message.choice_id}</p>{/if}
          {#if message.body}<BoardText text={message.body} />{/if}
          {#if points(message).length}
            <ul class="pt-1 text-body-sm text-muted-foreground" aria-label="What became of the answer">
              {#each points(message) as point (point.id)}<li><span class="text-foreground">{POINT[point.status]}:</span> {point.summary}{#if point.answer}{" · "}Decided: {point.answer}{/if}</li>{/each}
            </ul>
          {/if}
        </div>
      </div>
    {/each}

    {#if ending}<p class="text-body-sm text-muted-foreground">{ending}</p>{/if}
    {#if question.recipients.length > 1}
      <MoreOptions label={waits || "Who was asked"} summary={`${question.recipients.filter((recipient) => recipient.status === "answered").length} of ${question.recipients.length} answered`}>
        <ul class="space-y-1 text-body-sm text-muted-foreground" aria-label="Who was asked">
          {#each question.recipients as recipient (recipient.id)}<li><span class="text-foreground">{nameOf(recipient.id)}</span>{" · "}{RECIPIENT[recipient.status]}</li>{/each}
        </ul>
      </MoreOptions>
    {:else if waits}<p class="text-body-sm text-muted-foreground">{waits}</p>{/if}

    {#if canAnswer}
      <div class="space-y-2" role="group" aria-label="Your answer">
        {#if choices.length || mode !== "words"}
          <div class="flex flex-wrap items-center gap-2">
            {#each choices as choice (choice.id)}
              <!-- Quiet words mark the recommended one: a tint would read as already chosen (VIS-4). -->
              <Button size="sm" variant="outline" class="h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left" disabled={busy} onclick={() => reply(choice.id)}>{choice.label}{#if choice.id === question.recommended?.choice_id}{" "}<span class="font-normal text-muted-foreground">recommended</span>{/if}</Button>
            {/each}
            {#if inWords && mode !== "words"}<Button size="sm" variant={choices.length ? "ghost" : "outline"} onclick={() => void show("words")}>{choices.length ? "Answer in words" : "Answer"}</Button>{/if}
          </div>
        {/if}
        {#if advice}<p class="text-body-sm text-muted-foreground">{advice}</p>{/if}
        {#if inWords && mode === "words"}
          <Label for="words-{id}" class="sr-only">Your answer</Label>
          <Textarea id="words-{id}" rows={3} placeholder="Your answer" value={answer} oninput={(event) => remember(event.currentTarget.value)} disabled={busy} />
          {@render buttons("Send answer", () => reply(null), !!answer.trim())}
        {/if}
      </div>
    {/if}

    {#if unreadIds.length && onMarkRead}<Button size="sm" variant="outline" disabled={marking} onclick={() => void markRead()}>{marking ? "Marking…" : `Mark ${unreadIds.length === 1 ? "answer" : `${unreadIds.length} answers`} read`}</Button>{/if}

    {#if mode === "follow"}
      <div class="space-y-3" role="group" aria-label="Follow up">
        <FormField id="follow-{id}" label="Follow-up" error={asked && !again.body.trim() ? "Write what you want to know." : undefined}>
          {#snippet children(field)}<Textarea id="follow-{id}" rows={2} bind:value={again.body} disabled={busy} aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}
        </FormField>
        <fieldset class="space-y-1.5">
          <legend class="mb-1.5 text-body-sm font-medium">Ask again</legend>
          <div class="flex flex-wrap gap-x-5 gap-y-2">
            {#each people.filter((person) => person.id !== me) as person (person.id)}
              <div class="flex items-center gap-2">
                <Checkbox id="follow-{id}-{person.id}" checked={again.to.includes(person.id)} onCheckedChange={(value) => (again.to = value ? [...again.to, person.id] : again.to.filter((other) => other !== person.id))} />
                <label for="follow-{id}-{person.id}" class="text-body-sm">{person.name}</label>
              </div>
            {/each}
          </div>
          {#if asked && !again.to.length}<p role="alert" class="text-body-sm text-destructive">Choose who to ask.</p>{/if}
        </fieldset>
        {@render buttons("Send follow-up", followUp)}
      </div>
    {:else if mode === "decide"}
      <div class="space-y-3" role="group" aria-label="Decide the question">
        {#if question.choices.length}
          <div class="space-y-1.5">
            <Label for="decide-choice-{id}">Choice</Label>
            <SimpleSelect id="decide-choice-{id}" class="w-full sm:w-72" options={[{ value: "", label: "None of them" }, ...question.choices.map((choice) => ({ value: choice.id, label: choice.label }))]} value={decided.choice} onValueChange={(value) => (decided.choice = value)} />
          </div>
        {/if}
        <FormField id="decide-{id}" label="What you decided" error={asked && !decided.text.trim() ? "Write what you decided." : undefined}>
          {#snippet children(field)}<Textarea id="decide-{id}" rows={2} bind:value={decided.text} disabled={busy} aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}
        </FormField>
        <FormField id="decide-why-{id}" label="Why" error={asked && !decided.why.trim() ? "Say why, for whoever reads it later." : undefined}>
          {#snippet children(field)}<Textarea id="decide-why-{id}" rows={2} bind:value={decided.why} disabled={busy} aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}
        </FormField>
        {@render buttons("Record decision", decide)}
      </div>
    {:else if mode === "close"}
      <div class="space-y-3" role="group" aria-label="Close the question">
        <div class="space-y-1.5"><Label for="close-{id}">Note (optional)</Label><Textarea id="close-{id}" rows={2} bind:value={note} disabled={busy} /></div>
        {@render buttons("Close question", close)}
      </div>
    {/if}

    {#if outcome && !outcome.ok}
      <p role="alert" class={cn("text-body-sm", outcome.uncertain ? "text-warning" : "text-destructive")}>{outcome.message}{outcome.uncertain ? " Try again: it is not sent twice." : ""}</p>
    {:else if outcome?.ok}<p class="text-body-sm text-muted-foreground" role="status">Sent.</p>{/if}

    {@render children?.()}
  </div>
</section>
