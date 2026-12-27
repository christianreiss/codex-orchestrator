<script lang="ts">
  /** A new card in the intake lane: a title is enough, the rest can follow in the card. An uncertain try keeps its request id, so trying again never makes two cards. */
  import { DraftGuard, MoreOptions } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import FormField from "#lib/components/ui/form-field/FormField.svelte";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { runBoardWrite, type CardDetail } from "#lib/api/board.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import { CARD_TYPE_OPTIONS, PRIO_OPTIONS, fieldErrorMap, newRequestId } from "./board-model.ts";

  type Props = { open: boolean; slug: string; onCreated: (card: CardDetail) => void };
  let { open = $bindable(), slug, onCreated }: Props = $props();

  const EMPTY = { title: "", description: "", card_type: "", prio: "normal" };
  let draft = $state({ ...EMPTY });
  let busy = $state(false);
  let error = $state<string | null>(null);
  let errors = $state<Record<string, string>>({});
  let requestId: string | null = null;
  const dirty = $derived(JSON.stringify(draft) !== JSON.stringify(EMPTY));
  const chosen = $derived([CARD_TYPE_OPTIONS.find((option) => option.value && option.value === draft.card_type)?.label, draft.prio !== "normal" && PRIO_OPTIONS.find((option) => option.value === draft.prio)?.label].filter(Boolean).join(", "));

  function clear(): void { draft = { ...EMPTY }; error = null; errors = {}; requestId = null; }
  async function setOpen(next: boolean): Promise<void> {
    if (!next && (busy || (dirty && !(await askDiscard("Discard the new card?"))))) return;
    if (!next) clear();
    open = next;
  }

  async function create(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (!draft.title.trim()) { errors = { title: "Give the card a title." }; error = null; void focusInvalid(event.currentTarget as HTMLFormElement); return; }
    requestId ??= newRequestId();
    busy = true;
    const result = await runBoardWrite<CardDetail>("board_card_create", {
      slug,
      title: draft.title.trim(),
      ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
      ...(draft.card_type ? { card_type: draft.card_type } : {}),
      ...(draft.prio !== "normal" ? { prio: draft.prio } : {}),
    }, requestId);
    busy = false;
    if (result.ok) { clear(); open = false; onCreated(result.value.result); return; }
    errors = fieldErrorMap(result.error?.field_errors);
    error = result.message;
    if (!result.uncertain) requestId = null;
  }
</script>

<DraftGuard dirty={open && dirty} />
<Sheet.Root bind:open={() => open, setOpen}>
  <Sheet.Content side="right" class="flex w-full flex-col sm:max-w-md">
    <Sheet.Header><Sheet.Title>New card</Sheet.Title></Sheet.Header>
    <form class="flex min-h-0 flex-1 flex-col gap-4" onsubmit={create} novalidate>
      <FormField id="new-card-title" label="Title" error={errors.title} required>
        {#snippet children(control)}<Input id="new-card-title" bind:value={draft.title} maxlength={300} autocomplete="off" aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
      </FormField>
      <FormField id="new-card-description" label="Description" error={errors.description}>
        {#snippet children(control)}<Textarea id="new-card-description" bind:value={draft.description} rows={5} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
      </FormField>
      <MoreOptions summary={chosen || undefined}>
        <div class="grid grid-cols-2 gap-4">
          <FormField id="new-card-type" label="Type" error={errors.card_type}>
            {#snippet children()}<SimpleSelect id="new-card-type" class="w-full" options={CARD_TYPE_OPTIONS} value={draft.card_type} onValueChange={(value) => (draft.card_type = value)} />{/snippet}
          </FormField>
          <FormField id="new-card-prio" label="Priority" error={errors.prio}>
            {#snippet children()}<SimpleSelect id="new-card-prio" class="w-full" options={PRIO_OPTIONS} value={draft.prio} onValueChange={(value) => (draft.prio = value)} />{/snippet}
          </FormField>
        </div>
      </MoreOptions>
      {#if error}<p role="alert" class="text-body-sm text-destructive">{error}</p>{/if}
      <Sheet.Footer><Button variant="outline" type="button" onclick={() => void setOpen(false)}>Cancel</Button><Button type="submit" disabled={busy}>{busy ? "Creating…" : "Create card"}</Button></Sheet.Footer>
    </form>
  </Sheet.Content>
</Sheet.Root>
