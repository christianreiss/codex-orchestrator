<script lang="ts">
  /** What people and agents say about a card, and the two ways to say something: a comment, or a question that waits for named people. */
  import { tick } from "svelte";
  import { DraftGuard, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import FormField from "#lib/components/ui/form-field/FormField.svelte";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { runBoardWrite, type BoardMember, type CardDetail } from "#lib/api/board.ts";
  import BoardPerson from "./BoardPerson.svelte";
  import BoardText from "./BoardText.svelte";
  import { fieldErrorMap, newRequestId } from "./board-model.ts";

  type Props = { slug: string; card: CardDetail; members: readonly BoardMember[] | undefined; me: string | null; nameOf: (id: string) => string; onChanged: () => void };
  let { slug, card, members, me, nameOf, onChanged }: Props = $props();

  const comments = $derived(card.comments?.comments ?? []);
  const others = $derived((members ?? []).filter((member) => member.id !== me));

  let body = $state("");
  let sending = $state(false);
  let error = $state<string | null>(null);
  let commentId: string | null = null;
  async function comment(event: SubmitEvent) {
    event.preventDefault();
    if (sending || !body.trim()) return;
    commentId ??= newRequestId();
    sending = true;
    const result = await runBoardWrite("board_comment_add", { slug, card: card.id, body: body.trim() }, commentId);
    sending = false;
    if (result.ok) { body = ""; commentId = null; error = null; onChanged(); return; }
    error = result.message;
    if (!result.uncertain) commentId = null;
  }

  let asking = $state(false);
  let question = $state("");
  let to = $state<string[]>([]);
  let askError = $state<string | null>(null);
  let askErrors = $state<Record<string, string>>({});
  let askId: string | null = null;
  async function startAsking() {
    asking = true;
    // What was typed as a comment becomes the question.
    if (!question) { question = body; body = ""; }
    await tick();
    document.getElementById("ask-body")?.focus();
  }
  async function ask(event: SubmitEvent) {
    event.preventDefault();
    if (sending) return;
    askErrors = { ...(question.trim() ? {} : { body: "Write the question." }), ...(to.length ? {} : { recipient_ids: "Choose who answers." }) };
    askError = null;
    if (Object.keys(askErrors).length) return;
    askId ??= newRequestId();
    sending = true;
    const result = await runBoardWrite("question_ask", { slug, card: card.id, body: question.trim(), recipient_ids: to }, askId);
    sending = false;
    if (result.ok) { asking = false; question = ""; to = []; askId = null; onChanged(); return; }
    askErrors = fieldErrorMap(result.error?.field_errors);
    askError = result.message;
    if (!result.uncertain) askId = null;
  }
</script>

<DraftGuard dirty={(asking ? question : body).trim() !== ""} />
{#if comments.length || card.permissions.can_comment || card.permissions.can_ask_question}
  <section aria-labelledby="card-comments" class="space-y-4">
    <h3 id="card-comments" class="text-h3">Comments</h3>
    {#each comments as entry (entry.id)}
      <article class="flex min-w-0 gap-3" id="comment-{entry.id}">
        <BoardPerson id={entry.author_id} {members} />
        <div class="min-w-0 flex-1 space-y-0.5">
          <p class="flex min-h-6 flex-wrap items-center gap-x-2 text-body-sm text-muted-foreground"><span class="text-body font-medium text-foreground">{nameOf(entry.author_id)}</span><Timestamp value={entry.created_at} />{#if entry.edited_at}<span>edited</span>{/if}</p>
          <BoardText text={entry.body ?? entry.body_preview ?? ""} />
        </div>
      </article>
    {/each}
    {#if asking}
      <form class="space-y-4" onsubmit={ask} novalidate aria-label="Ask a question">
        <FormField id="ask-body" label="Question" error={askErrors.body} required>
          {#snippet children(control)}<Textarea id="ask-body" class="field-sizing-content" rows={3} bind:value={question} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
        </FormField>
        <fieldset aria-describedby={askErrors.recipient_ids ? "ask-to-error" : undefined}>
          <legend class="mb-1.5 text-body font-medium">Who answers</legend>
          {#if others.length}
            <div class="flex max-h-48 flex-wrap gap-x-5 gap-y-2.5 overflow-y-auto p-0.5">
              {#each others as member (member.id)}
                <div class="flex items-center gap-2">
                  <Checkbox id="ask-{member.id}" checked={to.includes(member.id)} onCheckedChange={(value) => (to = value ? [...to, member.id] : to.filter((id) => id !== member.id))} />
                  <label for="ask-{member.id}" class="text-body">{member.name}{#if member.kind === "agent"}<span class="text-muted-foreground">{" · agent"}</span>{/if}</label>
                </div>
              {/each}
            </div>
          {:else}<p class="text-body-sm text-muted-foreground">Nobody else takes part in this board yet.</p>{/if}
          {#if askErrors.recipient_ids}<p id="ask-to-error" class="mt-1.5 text-body-sm text-destructive">{askErrors.recipient_ids}</p>{/if}
        </fieldset>
        {#if askError}<p role="alert" class="text-body-sm text-destructive">{askError}</p>{/if}
        <div class="flex flex-wrap gap-2">
          <Button size="sm" type="submit" disabled={sending}>{sending ? "Asking…" : "Ask question"}</Button>
          <Button size="sm" variant="ghost" type="button" disabled={sending} onclick={() => { asking = false; askError = null; askErrors = {}; }}>Cancel</Button>
        </div>
      </form>
    {:else}
      <form class="space-y-2" onsubmit={comment}>
        {#if card.permissions.can_comment}
          <Label for="card-comment" class="sr-only">Add a comment</Label>
          <Textarea id="card-comment" class="field-sizing-content min-h-10 pointer-coarse:min-h-11" rows={1} placeholder="Add a comment" bind:value={body} />
        {/if}
        {#if error}<p role="alert" class="text-body-sm text-destructive">{error}</p>{/if}
        <div class="flex flex-wrap gap-2">
          {#if card.permissions.can_comment}<Button size="sm" variant="outline" type="submit" disabled={sending || !body.trim()}>{sending ? "Sending…" : "Comment"}</Button>{/if}
          {#if card.permissions.can_ask_question}<Button size="sm" variant="ghost" type="button" disabled={sending} onclick={() => void startAsking()}>Ask a question</Button>{/if}
        </div>
      </form>
    {/if}
  </section>
{/if}
