<script lang="ts">
  /**
   * Where a card goes next: its lane's next step is the one button, every other move sits in "Move to…"
   * (the way without dragging, ACC-1). What a step still needs is said in words. A step that asks for
   * more than the click opens the transition dialog; outside the rules a manager can only correct, with
   * a reason. While something speaks against the step (a question for you, a full lane) its button is quiet.
   */
  import Archive from "@lucide/svelte/icons/archive";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import FormField from "#lib/components/ui/form-field/FormField.svelte";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { runBoardWrite, type AllowedAction, type BoardView, type CardDetail } from "#lib/api/board.ts";
  import TransitionDialog from "./TransitionDialog.svelte";
  import { newRequestId, nextStep, refusalSentence } from "./board-model.ts";

  type Props = { slug: string; card: CardDetail; board: BoardView | undefined; canManage: boolean; nameOf: (id: string) => string; onChanged: () => void; /** A question on this card waits for the operator: answering it comes first. */ waiting?: boolean };
  let { slug, card, board, canManage, nameOf, onChanged, waiting = false }: Props = $props();

  const columns = $derived(board?.columns ?? []);
  const actions = $derived(card.allowed_actions ?? []);
  const rules = $derived(actions.filter((action) => action.to !== "archive" && action.to !== "restore" && !action.correction));
  const possible = $derived(rules.filter((action) => action.allowed));
  const missing = $derived(rules.filter((action) => !action.allowed));
  const next = $derived(card.archived ? null : nextStep(columns, card.column, possible));
  const others = $derived(possible.filter((action) => action !== next));
  const mayCorrect = $derived(canManage || actions.some((action) => action.correction && action.allowed));
  const archive = $derived(actions.find((action) => action.to === "archive" && action.allowed && !action.correction));
  const restore = $derived(actions.find((action) => action.to === "restore" && action.allowed && !action.correction));
  const lane = (key: string) => columns.find((column) => column.key === key)?.title ?? key;
  const words = (action: AllowedAction) => (action.label === "Move" ? `Move to ${lane(action.to)}` : action.label);

  let busy = $state(false);
  let error = $state<string | null>(null);
  /** One request id per target, kept while the server has not answered it. */
  let intent: { to: string; id: string } | null = null;
  let dialogOpen = $state(false);
  let dialogAction = $state<AllowedAction | null>(null);
  let dialogCorrection = $state(false);

  function ask(action: AllowedAction | null) {
    dialogAction = action;
    dialogCorrection = action === null;
    dialogOpen = true;
  }
  async function apply(action: AllowedAction) {
    if (busy) return;
    if (action.params.length) return ask(action);
    if (intent?.to !== action.to) intent = { to: action.to, id: newRequestId() };
    busy = true;
    const result = await runBoardWrite<CardDetail>("board_card_transition", { slug, card: card.id, expected_revision: card.revision, to: action.to }, intent.id);
    busy = false;
    if (result.ok) { intent = null; error = null; onChanged(); return; }
    // The rule wants more than the click: the dialog asks for it.
    if (result.error?.field_errors?.length) { intent = null; ask({ ...action, missing: result.error.field_errors }); return; }
    error = refusalSentence(result.error, nameOf) ?? result.message;
    if (!result.uncertain) intent = null;
  }

  let archiveOpen = $state(false);
  let reason = $state("");
  let archiving = $state(false);
  let archiveError = $state<string | null>(null);
  let archiveId: string | null = null;
  async function archiveCard() {
    archiveId ??= newRequestId();
    archiving = true;
    const result = await runBoardWrite("board_card_transition", { slug, card: card.id, expected_revision: card.revision, to: "archive", ...(reason.trim() ? { params: { reason: reason.trim() } } : {}) }, archiveId);
    archiving = false;
    if (result.ok) { archiveOpen = false; reason = ""; archiveId = null; onChanged(); return; }
    archiveError = refusalSentence(result.error, nameOf) ?? result.message;
    if (!result.uncertain) archiveId = null;
  }
</script>

{#if next || others.length || missing.length || archive || restore || (mayCorrect && !card.archived)}
  <section aria-label="Next step" class="space-y-2">
    <div class="flex flex-wrap items-center gap-2">
      {#if restore}<Button disabled={busy} onclick={() => void apply(restore)}>Restore card</Button>{/if}
      {#if next}<Button variant={waiting || next.advisories.length ? "outline" : "default"} disabled={busy} onclick={() => void apply(next)}>{words(next)}</Button>{/if}
      {#if !card.archived && (others.length || mayCorrect || archive)}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            {#snippet child({ props })}<Button {...props} variant="outline" disabled={busy}>Move to… <ChevronDown class="h-4 w-4 text-muted-foreground" aria-hidden="true" /></Button>{/snippet}
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="start" class="w-64 max-w-[calc(100vw-2rem)]">
            {#each others as action (action.rule + action.to)}
              <DropdownMenu.Item onclick={() => void apply(action)}>
                <span class="min-w-0">{action.label === "Move" ? lane(action.to) : action.label}{#each action.advisories as advisory (advisory.code)}<span class="block text-body-sm text-muted-foreground">{advisory.message}</span>{/each}</span>
              </DropdownMenu.Item>
            {/each}
            {#if others.length && (mayCorrect || archive)}<DropdownMenu.Separator />{/if}
            {#if mayCorrect}<DropdownMenu.Item onclick={() => ask(null)}>Correct lane…</DropdownMenu.Item>{/if}
            {#if archive}<DropdownMenu.Item onclick={() => { archiveOpen = true; archiveError = null; }}><Archive aria-hidden="true" /> Archive card…</DropdownMenu.Item>{/if}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      {/if}
    </div>
    {#each next?.advisories ?? [] as advisory (advisory.code + advisory.message)}<p class="text-body-sm text-muted-foreground">{advisory.message}</p>{/each}
    {#if missing.length}
      <ul class="space-y-1 text-body-sm text-muted-foreground" aria-label="Steps not possible yet">
        {#each missing as action (action.rule + action.to)}<li><span class="text-foreground">{words(action)}</span>{" is not possible yet: "}{action.missing.map((miss) => miss.message).join(" ")}</li>{/each}
      </ul>
    {/if}
    {#if error}<p role="alert" class="text-body-sm text-destructive">{error}</p>{/if}
  </section>
{/if}

<TransitionDialog bind:open={dialogOpen} {slug} {card} action={dialogAction} correction={dialogCorrection} {columns} {nameOf} onDone={onChanged} />

<ConfirmDialog
  bind:open={archiveOpen}
  title={`Archive card #${card.number} “${card.title}”?`}
  description="It leaves the board and its lease ends. A manager can restore it from the archive."
  confirmLabel="Archive card"
  busyLabel="Archiving…"
  destructive
  busy={archiving}
  error={archiveError}
  onConfirm={archiveCard}
>
  <FormField id="archive-reason" label="Reason (optional)">
    {#snippet children()}<Textarea id="archive-reason" rows={2} bind:value={reason} />{/snippet}
  </FormField>
</ConfirmDialog>
