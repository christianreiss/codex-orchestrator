<script lang="ts">
  /**
   * A move that needs more than a click: the card fields its rule still misses, the step's own details
   * (release version, feedback, reason …), or a manager's correction outside the rules with its reason.
   * One request carries all of it, so the fields and the move are saved together or not at all.
   */
  import { untrack } from "svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import FormField from "#lib/components/ui/form-field/FormField.svelte";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { runBoardWrite, type AllowedAction, type BoardColumn, type CardDetail, type FieldError } from "#lib/api/board.ts";
  import { CARD_FIELDS, CARD_TYPE_OPTIONS, PARAM_FIELDS, conflictOf, fieldErrorMap, missingCardFields, newRequestId, refusalSentence } from "./board-model.ts";

  type Props = {
    open: boolean;
    slug: string;
    card: CardDetail | null;
    /** The rule to apply; null with `correction` lets a manager choose any lane. */
    action: AllowedAction | null;
    correction?: boolean;
    columns?: readonly BoardColumn[];
    nameOf?: (id: string) => string;
    onDone: (card: CardDetail) => void;
  };
  let { open = $bindable(), slug, card, action, correction = false, columns = [], nameOf, onDone }: Props = $props();

  let params = $state<Record<string, string | boolean>>({});
  let fields = $state<Record<string, string>>({});
  let target = $state("");
  let requestId: string | null = null;
  /** The card as it stood when the dialog opened: somebody's change in between is refused, not written over. */
  let revision = 0;
  let busy = $state(false);
  let refusal = $state<string | null>(null);
  /** What the rule asks for: known before the first try, or what the server answered to one. */
  let needs = $state<readonly FieldError[]>([]);

  const missingFields = $derived(action ? missingCardFields(action.missing) : []);
  const paramKeys = $derived(correction ? ["reason"] : (action?.params ?? []).map((spec) => spec.key).filter((key) => key in PARAM_FIELDS));
  const requiredParams = $derived(new Set((action?.params ?? []).filter((spec) => spec.required === true).map((spec) => spec.key)));
  const texts = $derived(fieldErrorMap(needs));
  /** Checks and approvals are recorded by whoever does that step, not in this dialog. */
  const elsewhere = $derived(needs.filter((need) => { const key = need.field.replace(/^(patch|params)\./, ""); return key !== "target" && !missingFields.includes(key) && !paramKeys.includes(key); }));

  // A new dialog is a new intent: fresh inputs and a fresh request id. A refresh of the card while it is open is not one.
  $effect(() => {
    if (!open) return;
    untrack(() => {
      params = {};
      fields = Object.fromEntries(missingFields.map((key) => [key, card && card[key as keyof CardDetail] != null ? String(card[key as keyof CardDetail]) : ""]));
      target = "";
      requestId = newRequestId();
      revision = card?.revision ?? 0;
      refusal = null;
      needs = action?.missing ?? [];
    });
  });

  const title = $derived(correction ? `Correct the lane of #${card?.number ?? ""}` : `${action?.label ?? "Move"}: #${card?.number ?? ""}`);
  const lanes = $derived(columns.filter((column) => column.key !== card?.column).map((column) => ({ value: column.key, label: column.title })));
  /** A need is a quiet hint until the server has refused a try. */
  const told = (key: string, hint?: string) => (refusal ? { hint, error: texts[key] } : { hint: texts[key] ?? hint });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!card || busy) return;
    const to = correction ? target : action?.to;
    if (!to) { refusal = "Choose the lane to move the card to."; needs = [{ field: "target", reason: "required", message: "Choose a lane." }]; return; }
    const sent: Record<string, unknown> = {};
    for (const key of paramKeys) {
      const value = params[key];
      if (typeof value === "boolean") sent[key] = value;
      else if (value?.trim()) sent[key] = value.trim();
    }
    const patch = Object.fromEntries(Object.entries(fields).filter(([, value]) => value.trim()));
    busy = true;
    refusal = null;
    const result = await runBoardWrite<CardDetail>("board_card_transition", {
      slug,
      card: card.id,
      expected_revision: revision,
      to,
      ...(Object.keys(sent).length ? { params: sent } : {}),
      ...(Object.keys(patch).length ? { patch } : {}),
      ...(correction ? { correction: true } : {}),
    }, requestId ?? newRequestId());
    busy = false;
    if (result.ok) { requestId = null; open = false; onDone(result.value.result); return; }
    needs = result.error?.field_errors ?? [];
    const conflict = conflictOf(result.error);
    // Sent again after this sentence, the move is made knowing of the change.
    if (conflict) revision = conflict.currentRevision;
    refusal = conflict
      ? `${conflict.by && nameOf ? nameOf(conflict.by) : "Somebody"} changed this card meanwhile. Look at it first, or send this again.`
      : (refusalSentence(result.error, nameOf) ?? result.message) + (result.uncertain ? " Try again: the move is not made twice." : "");
    // A refusal is a new decision; an unconfirmed send keeps its id so the retry cannot move twice.
    if (!result.uncertain) requestId = newRequestId();
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content size="lg">
    <Dialog.Header>
      <Dialog.Title>{title}</Dialog.Title>
      <Dialog.Description>{correction ? "Outside the board's rules, so it needs a reason." : card?.title}</Dialog.Description>
    </Dialog.Header>
    <form class="space-y-4" onsubmit={submit} novalidate>
      {#if refusal}<p role="alert" class="rounded-lg bg-destructive-muted px-4 py-3 text-body-sm text-destructive-muted-foreground">{refusal}</p>
      {:else if needs.length}<p class="text-body-sm font-medium">This step still needs:</p>{/if}
      {#if elsewhere.length}
        <div class="space-y-1 text-body-sm">
          <ul class="list-disc space-y-1 pl-5">{#each elsewhere as need (need.field + need.message)}<li>{need.message}{need.next_step ? ` ${need.next_step}` : ""}</li>{/each}</ul>
          <p class="text-muted-foreground">Whoever does that step records it on the card.</p>
        </div>
      {/if}

      {#if correction}
        <FormField id="transition-target" label="Move to" error={texts.target} required>
          {#snippet children()}<SimpleSelect id="transition-target" class="w-full" options={lanes} value={target} onValueChange={(value) => (target = value)} placeholder="Choose a lane" />{/snippet}
        </FormField>
      {/if}
      {#each missingFields as key (key)}
        {@const spec = CARD_FIELDS.find((field) => field.key === key)!}
        <FormField id="transition-{key}" label={spec.label} {...told(key)} required>
          {#snippet children(control)}
            {#if spec.type === "card_type"}<SimpleSelect id="transition-{key}" class="w-full" options={CARD_TYPE_OPTIONS.filter((option) => option.value)} value={fields[key] ?? ""} onValueChange={(value) => (fields[key] = value)} placeholder="Choose a type" aria-describedby={control.describedBy} />
            {:else if spec.type === "markdown"}<Textarea id="transition-{key}" rows={4} bind:value={fields[key]} aria-describedby={control.describedBy} aria-invalid={control.invalid} />
            {:else}<Input id="transition-{key}" bind:value={fields[key]} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/if}
          {/snippet}
        </FormField>
      {/each}
      {#each paramKeys as key (key)}
        {@const spec = PARAM_FIELDS[key]!}
        {#if spec.type === "check"}
          <div>
            <div class="flex items-start gap-2">
              <Checkbox id="transition-{key}" checked={params[key] === true} onCheckedChange={(value) => (params[key] = value === true)} aria-describedby="transition-{key}-hint" />
              <label for="transition-{key}" class="text-body font-medium">{spec.label}</label>
            </div>
            <p id="transition-{key}-hint" class="pl-6 text-body-sm text-muted-foreground">{spec.hint}</p>
            {#if refusal && texts[key]}<p class="pl-6 text-body-sm text-destructive">{texts[key]}</p>{/if}
          </div>
        {:else}
          <FormField id="transition-{key}" label={spec.label} {...told(key, spec.hint)} required={correction || requiredParams.has(key)}>
            {#snippet children(control)}
              {#if spec.type === "long"}<Textarea id="transition-{key}" rows={3} value={String(params[key] ?? "")} oninput={(event) => (params[key] = event.currentTarget.value)} aria-describedby={control.describedBy} aria-invalid={control.invalid} />
              {:else}<Input id="transition-{key}" value={String(params[key] ?? "")} oninput={(event) => (params[key] = event.currentTarget.value)} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/if}
            {/snippet}
          </FormField>
        {/if}
      {/each}

      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => (open = false)} disabled={busy}>Cancel</Button>
        <Button type="submit" disabled={busy}>{busy ? "Moving…" : correction ? "Correct lane" : (action?.label ?? "Move card")}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
