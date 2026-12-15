<script lang="ts">
  /**
   * One question thread: the question, its answers and follow-ups, each
   * recipient's state word (Pending, Answered, Closed), handling points under
   * an answer, and the actions the server offers this principal (`me`).
   *
   * Presentational and reusable: no slug, card or query inside. The board's card
   * sheet, the Questions page and card #2's plan page pass a question view and
   * callbacks. Each callback receives the request id of its intent; the thread
   * keeps that id while the same intent is retried after an unconfirmed outcome,
   * and the reply draft survives a reload in sessionStorage.
   */
  import { untrack } from "svelte";
  import { DangerIcon, WarningIcon } from "#lib/verdict/tone-icons.ts";
  import MessageFrame from "#lib/components/portal/MessageFrame.svelte";
  import MessageContent from "#lib/components/portal/MessageContent.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { draftKey, inlineChoices, newRequestId, recipientWord } from "./board-model";
  import type { QuestionView } from "#lib/api/board.ts";

  type Outcome = { ok: true } | { ok: false; message: string; uncertain?: boolean };
  type Props = {
    question: QuestionView;
    /** The signed-in principal, for the draft key and "You". */
    me: string | null;
    /** A principal's display name. */
    nameOf: (id: string) => string;
    /** Show the reply composer open (a question waiting for this principal's answer). */
    answering?: boolean;
    /** Heading level of the question line; the page decides the outline. */
    headingLevel?: 3 | 4;
    onReply?: (input: { body: string; choiceId: string | null; requestId: string }) => Promise<Outcome>;
    /** Close, or with `decision` record that the author decided it themselves (outcome decided). */
    onClose?: (input: { note: string; requestId: string; decision?: { choice_id?: string; text: string; rationale: string } }) => Promise<Outcome>;
    /** Ask named recipients again in the same thread; only they become pending. */
    onFollowUp?: (input: { body: string; recipientIds: string[]; requestId: string }) => Promise<Outcome>;
    /** Who a follow-up may address (the board's members). */
    people?: readonly { id: string; name: string }[];
    onMarkRead?: (messageIds: string[]) => Promise<Outcome>;
    /** Shown while the full thread loads (the inbox carries only the opening preview). */
    loadingThread?: boolean;
    /** Unread answer ids this view shows (the Questions page's New answers); Mark read marks exactly these. */
    unreadIds?: readonly string[];
  };
  let { question, me, nameOf, answering = false, headingLevel = 3, onReply, onClose, onFollowUp, people = [], onMarkRead, unreadIds = [], loadingThread = false }: Props = $props();

  const key = $derived(draftKey(question.id, me));
  let body = $state("");
  let requestId = $state<string | null>(null);
  let sending = $state(false);
  let outcome = $state<Outcome | null>(null);
  let closing = $state(false);
  /** Close with a decision of the author's own (needs `can_decide`), not just close. */
  let deciding = $state(false);
  let decisionText = $state("");
  let decisionWhy = $state("");
  let decisionChoice = $state("");
  let following = $state(false);
  let followBody = $state("");
  let followTo = $state<string[]>([]);
  let followId = $state<string | null>(null);
  let closeNote = $state("");
  let closeId = $state<string | null>(null);
  let marking = $state(false);

  // The draft belongs to this question: restore it when the thread mounts or changes.
  $effect(() => {
    const k = key;
    untrack(() => {
      try { body = sessionStorage.getItem(k) ?? ""; } catch { body = ""; }
    });
  });
  function remember(next: string) {
    body = next;
    try { if (next) sessionStorage.setItem(key, next); else sessionStorage.removeItem(key); } catch { /* storage full or off: the draft stays in memory */ }
  }

  const choices = $derived(inlineChoices(question));
  const textAllowed = $derived(question.answer_mode !== "choice");
  const canAnswer = $derived(question.state === "open" && (question.me.can_answer || question.me.can_reply));
  const pending = $derived(question.recipients.filter((recipient) => recipient.status === "pending"));
  const kindWord = $derived(question.kind === "decision" ? "Decision" : "Question");
  const outcomeWords = $derived.by(() => {
    const outcome = question.outcome;
    if (question.state === "open" || !outcome) return question.state === "open" ? null : "Closed";
    const choice = question.choices.find((entry) => entry.id === outcome.choice_id)?.label;
    if (outcome.kind === "decided") return `Decided${choice ? `: ${choice}` : ""}${outcome.note ? ` · ${outcome.note}` : ""}`;
    if (outcome.kind === "answered") return `Answered${choice ? `: ${choice}` : ""}`;
    return `Closed${outcome.note ? ` · ${outcome.note}` : ""}`;
  });
  const messages = $derived(question.messages ?? []);
  const recommended = $derived(question.recommended ? question.choices.find((entry) => entry.id === question.recommended?.choice_id) : undefined);

  async function send(choiceId: string | null) {
    if (!onReply || sending) return;
    const text = body.trim();
    if (!choiceId && !text) {
      outcome = { ok: false, message: "Write an answer or choose one." };
      return;
    }
    requestId ??= newRequestId();
    sending = true;
    outcome = null;
    try {
      const result = await onReply({ body: text, choiceId, requestId });
      outcome = result;
      if (result.ok) {
        remember("");
        requestId = null;
      }
    } finally {
      sending = false;
    }
  }

  async function close() {
    if (!onClose || sending) return;
    closeId ??= newRequestId();
    sending = true;
    try {
      if (deciding && (!decisionText.trim() || !decisionWhy.trim())) {
        outcome = { ok: false, message: "A decision needs what you decided and why." };
        return;
      }
      const decision = deciding ? { ...(decisionChoice ? { choice_id: decisionChoice } : {}), text: decisionText.trim(), rationale: decisionWhy.trim() } : undefined;
      const result = await onClose({ note: closeNote.trim(), requestId: closeId, ...(decision ? { decision } : {}) });
      outcome = result;
      if (result.ok) { closing = false; deciding = false; closeNote = ""; decisionText = ""; decisionWhy = ""; closeId = null; }
    } finally {
      sending = false;
    }
  }

  async function followUp() {
    if (!onFollowUp || sending) return;
    if (!followBody.trim() || !followTo.length) {
      outcome = { ok: false, message: "A follow-up needs a text and whom to ask." };
      return;
    }
    followId ??= newRequestId();
    sending = true;
    try {
      const result = await onFollowUp({ body: followBody.trim(), recipientIds: followTo, requestId: followId });
      outcome = result;
      if (result.ok) { following = false; followBody = ""; followTo = []; followId = null; }
    } finally {
      sending = false;
    }
  }

  async function markRead() {
    if (!onMarkRead || marking || !unreadIds.length) return;
    marking = true;
    try { outcome = await onMarkRead([...unreadIds]); } finally { marking = false; }
  }

  // The composer's own textarea id per thread, so several threads on a page keep their labels apart.
  const composerId = $derived(`reply-${question.id}`);
  const headingId = $derived(`question-${question.id}`);
</script>

<section class="min-w-0 space-y-2 rounded-lg border border-border bg-card p-3" aria-labelledby={headingId}>
  <header class="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
    <svelte:element this={`h${headingLevel}`} id={headingId} class="text-body font-semibold">
      {kindWord} from {nameOf(question.author_id)}
    </svelte:element>
    {#if outcomeWords}<span class="text-body-sm text-muted-foreground">{outcomeWords}</span>{/if}
  </header>

  {#if question.recipients.length}
    <ul class="flex flex-wrap gap-x-3 gap-y-1 text-body-sm" aria-label="Who is asked">
      {#each question.recipients as recipient (recipient.id)}
        <li>
          <span>{nameOf(recipient.id)}</span>
          <span class="text-muted-foreground">· {recipientWord(recipient.status)}</span>
        </li>
      {/each}
    </ul>
  {/if}

  <div class="space-y-1">
    {#if !messages.length && question.body_preview}
      <MessageFrame id={`message-${question.id}`} name={nameOf(question.author_id)} createdAt={question.created_at} operator={question.author_id === me} class="my-2">
        <MessageContent text={question.body_preview} />
        {#if loadingThread}<p class="text-caption text-muted-foreground">Loading the whole thread…</p>{/if}
      </MessageFrame>
    {/if}
    {#each messages as message (message.id)}
      <MessageFrame id={`message-${message.id}`} name={nameOf(message.author_id)} createdAt={message.created_at} operator={message.author_id === me} class="my-2">
        {#snippet meta()}
          {#if message.kind !== "question"}<span class="ml-2 text-caption font-normal text-muted-foreground">{message.kind === "followup" ? "Follow-up" : message.kind === "close" ? "Closed" : "Answer"}</span>{/if}
          {#if message.unread_for_me}<Badge variant="outline" class="ml-2">New</Badge>{/if}
        {/snippet}
        {#if message.choice_id}
          <p class="text-body-sm font-medium">Chose: {question.choices.find((entry) => entry.id === message.choice_id)?.label ?? message.choice_id}</p>
        {/if}
        {#if message.body}<MessageContent text={message.body} />{/if}
        {#if message.handling?.points.length}
          <ul class="mt-2 space-y-1 border-l-2 border-border pl-3 text-body-sm" aria-label="How the answer is handled">
            {#each message.handling.points as point (point.id)}
              <li>
                <span class="font-medium">{point.status === "in_progress" ? "In progress" : point.status === "resolved" ? "Resolved" : point.status === "waiting_on_other" ? "Waiting on someone else" : "Needs a decision"}</span>
                <span class="text-muted-foreground">· {point.summary}</span>
                {#if point.answer}<span class="block text-muted-foreground">Decided: {point.answer}</span>{/if}
              </li>
            {/each}
          </ul>
        {/if}
      </MessageFrame>
    {/each}
  </div>

  {#if recommended && question.state === "open"}
    <p class="text-body-sm text-muted-foreground">Recommended: {recommended.label}{question.recommended?.reason ? ` · ${question.recommended.reason}` : ""}</p>
  {/if}

  {#if canAnswer && onReply && (answering || question.me.my_status === "pending")}
    <div class="space-y-2" role="group" aria-label="Your answer">
      {#if choices.length}
        <div class="flex flex-wrap gap-2">
          {#each choices as choice (choice.id)}
            <Button size="sm" variant={choice.id === question.recommended?.choice_id ? "default" : "outline"} disabled={sending} onclick={() => void send(choice.id)}>{choice.label}</Button>
          {/each}
        </div>
      {/if}
      {#if textAllowed}
        <label for={composerId} class="text-body-sm font-medium">{choices.length ? "Or answer in words" : "Your answer"}</label>
        <Textarea id={composerId} rows={3} value={body} oninput={(event) => remember((event.currentTarget as HTMLTextAreaElement).value)} disabled={sending} />
        <div class="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={sending || !body.trim()} onclick={() => void send(null)}>{sending ? "Sending…" : "Send answer"}</Button>
        </div>
      {/if}
    </div>
  {:else if question.state === "open" && pending.length && !question.me.is_recipient}
    <p class="text-body-sm text-muted-foreground">Waiting for {pending.map((recipient) => nameOf(recipient.id)).join(", ")}</p>
  {/if}

  {#if unreadIds.length && onMarkRead}
    <Button size="sm" variant="outline" disabled={marking} onclick={() => void markRead()}>{marking ? "Marking…" : `Mark ${unreadIds.length === 1 ? "answer" : `${unreadIds.length} answers`} read`}</Button>
  {/if}

  {#if following}
    <div class="space-y-2" role="group" aria-label="Follow up">
      <fieldset class="space-y-1">
        <legend class="text-body-sm font-medium">Ask again</legend>
        {#each people.filter((person) => person.id !== me) as person (person.id)}
          <div class="flex items-center gap-2">
            <Checkbox id={`follow-${question.id}-${person.id}`} checked={followTo.includes(person.id)} onCheckedChange={(value) => (followTo = value ? [...followTo, person.id] : followTo.filter((id) => id !== person.id))} />
            <label for={`follow-${question.id}-${person.id}`} class="text-body-sm">{person.name}</label>
          </div>
        {/each}
      </fieldset>
      <label for={`follow-body-${question.id}`} class="text-body-sm font-medium">Follow-up</label>
      <Textarea id={`follow-body-${question.id}`} rows={2} bind:value={followBody} disabled={sending} />
      <div class="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={sending} onclick={() => void followUp()}>Send follow-up</Button>
        <Button size="sm" variant="ghost" disabled={sending} onclick={() => { following = false; followId = null; }}>Cancel</Button>
      </div>
    </div>
  {:else if closing}
    <div class="space-y-2" role="group" aria-label={deciding ? "Decide the question" : "Close the question"}>
      {#if deciding}
        {#if question.choices.length}
          <label for={`decide-choice-${question.id}`} class="text-body-sm font-medium">Choice (optional)</label>
          <SimpleSelect id={`decide-choice-${question.id}`} options={[{ value: "", label: "No choice" }, ...question.choices.map((choice) => ({ value: choice.id, label: choice.label }))]} value={decisionChoice} onValueChange={(value) => (decisionChoice = value)} />
        {/if}
        <label for={`decide-text-${question.id}`} class="text-body-sm font-medium">What you decided</label>
        <Textarea id={`decide-text-${question.id}`} rows={2} bind:value={decisionText} disabled={sending} />
        <label for={`decide-why-${question.id}`} class="text-body-sm font-medium">Why</label>
        <Textarea id={`decide-why-${question.id}`} rows={2} bind:value={decisionWhy} disabled={sending} />
      {:else}
        <label for={`close-${question.id}`} class="text-body-sm font-medium">Note (optional)</label>
        <Textarea id={`close-${question.id}`} rows={2} bind:value={closeNote} disabled={sending} />
      {/if}
      <div class="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={sending} onclick={() => void close()}>{deciding ? "Record decision" : "Close question"}</Button>
        <Button size="sm" variant="ghost" disabled={sending} onclick={() => { closing = false; deciding = false; closeId = null; }}>Cancel</Button>
      </div>
    </div>
  {:else if question.state === "open" && ((question.me.can_follow_up && onFollowUp) || (question.me.can_close && onClose))}
    <div class="flex flex-wrap gap-2">
      {#if question.me.can_follow_up && onFollowUp}<Button size="sm" variant="ghost" onclick={() => (following = true)}>Follow up…</Button>{/if}
      {#if question.me.can_decide && onClose}<Button size="sm" variant="ghost" onclick={() => { closing = true; deciding = true; }}>Decide…</Button>{/if}
      {#if question.me.can_close && onClose}<Button size="sm" variant="ghost" onclick={() => { closing = true; deciding = false; }}>Close question…</Button>{/if}
    </div>
  {/if}

  {#if outcome && !outcome.ok}
    <p role="alert" class="flex items-start gap-1.5 text-body-sm {outcome.uncertain ? 'text-warning-muted-foreground' : 'text-destructive'}">
      {#if outcome.uncertain}<WarningIcon class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />{:else}<DangerIcon class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />{/if}
      <span>{outcome.message}{outcome.uncertain ? " Try again: the same answer is not sent twice." : ""}</span>
    </p>
  {:else if outcome?.ok}
    <p class="text-body-sm text-muted-foreground" role="status">Sent.</p>
  {/if}
</section>
