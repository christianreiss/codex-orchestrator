<script lang="ts">
  /**
   * Moving a card when the move needs more than a click: the rule's parameters
   * (release version, "Production confirmed", feedback, finding, reason, note),
   * the card fields the rule still misses, or a manager's correction outside the
   * rules with its reason. One `board_card_transition` carries the parameters
   * and the missing fields as its patch, so the move and the fields commit
   * together or not at all. A refusal comes back as an error summary on top and
   * each field's error at the field (GOV.UK pattern, INT-2).
   */
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import FormField from "#lib/components/ui/form-field/FormField.svelte";
  import { DangerIcon } from "#lib/verdict/tone-icons.ts";
  import { CARD_FIELDS, CARD_TYPE_OPTIONS, PARAM_FIELDS, fieldErrorMap, missingCardFields, newRequestId, refusalSentence } from "./board-model";
  import { runBoardWrite, type AllowedAction, type BoardColumn, type CardDetail, type FieldError } from "#lib/api/board.ts";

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
  let requestId = $state<string | null>(null);
  let busy = $state(false);
  let summary = $state<string | null>(null);
  let errors = $state<Record<string, string>>({});
  let errorList = $state<FieldError[]>([]);
  let uncertain = $state(false);

  const missingFields = $derived(action ? missingCardFields(action.missing) : []);
  const paramKeys = $derived.by(() => {
    if (correction) return ["reason"];
    return (action?.params ?? []).map((spec) => spec.key).filter((key) => key in PARAM_FIELDS);
  });
  const requiredParams = $derived(new Set((action?.params ?? []).filter((spec) => spec.required === true).map((spec) => spec.key)));

  // A new dialog is a new intent: fresh inputs and a fresh request id.
  $effect(() => {
    if (!open) return;
    params = {};
    fields = Object.fromEntries(missingFields.map((key) => [key, card && card[key as keyof CardDetail] != null ? String(card[key as keyof CardDetail]) : ""]));
    target = action?.to ?? "";
    requestId = newRequestId();
    summary = null;
    errors = {};
    errorList = [];
    uncertain = false;
    if (action?.missing.length) {
      // Say up front what the rule still needs; the fields below take the answers.
      errorList = action.missing;
      errors = fieldErrorMap(action.missing);
    }
  });

  const title = $derived(correction ? `Correct the lane of #${card?.number ?? ""}` : `${action?.label ?? "Move"}: #${card?.number ?? ""}`);
  const targetOptions = $derived(columns.filter((column) => column.key !== card?.column).map((column) => ({ value: column.key, label: column.title })));

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!card || busy) return;
    const to = correction ? target : action?.to;
    if (!to) {
      summary = "Choose the lane to move the card to.";
      errors = { target: "Choose a lane." };
      return;
    }
    const sentParams: Record<string, unknown> = {};
    for (const key of paramKeys) {
      const value = params[key];
      if (typeof value === "boolean") sentParams[key] = value;
      else if (typeof value === "string" && value.trim()) sentParams[key] = value.trim();
    }
    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) if (value.trim()) patch[key] = value;
    busy = true;
    summary = null;
    uncertain = false;
    const result = await runBoardWrite<CardDetail>(
      "board_card_transition",
      {
        slug,
        card: card.id,
        expected_revision: card.revision,
        to,
        ...(Object.keys(sentParams).length ? { params: sentParams } : {}),
        ...(Object.keys(patch).length ? { patch } : {}),
        ...(correction ? { correction: true } : {}),
      },
      requestId ?? newRequestId(),
    );
    busy = false;
    if (result.ok) {
      requestId = null;
      open = false;
      onDone(result.value.result);
      return;
    }
    uncertain = result.uncertain;
    errorList = result.error?.field_errors ?? [];
    errors = fieldErrorMap(errorList);
    summary = refusalSentence(result.error, nameOf) ?? result.message;
    // A refusal is a new decision; an unconfirmed send keeps its id so the retry cannot move twice.
    if (!result.uncertain) requestId = newRequestId();
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content size="lg">
    <Dialog.Header>
      <Dialog.Title>{title}</Dialog.Title>
      <Dialog.Description>
        {#if correction}A correction moves the card outside the board's rules. Say why; the reason stays in the card's history.{:else}{card?.title}{/if}
      </Dialog.Description>
    </Dialog.Header>
    <form class="space-y-4" onsubmit={submit} novalidate>
      {#if summary}
        <div role="alert" class="space-y-1 rounded-md border border-destructive/40 bg-destructive-muted p-3 text-body-sm text-destructive-muted-foreground" tabindex="-1">
          <p class="flex items-start gap-1.5 font-medium"><DangerIcon class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />{summary}{uncertain ? " Try again: the move is not made twice." : ""}</p>
          {#if errorList.length}
            <ul class="list-disc pl-5">
              {#each errorList as error (error.field + error.message)}
                {@const field = error.field.replace(/^(patch|params)\./, "")}
                <li><a class="underline" href={`#transition-${field}`}>{error.message}</a>{#if error.next_step} {error.next_step}{/if}</li>
              {/each}
            </ul>
          {/if}
        </div>
      {:else if errorList.length}
        <div class="space-y-1 rounded-md border border-border p-3 text-body-sm">
          <p class="font-medium">This step still needs:</p>
          {#if errorList.some((error) => !CARD_FIELDS.some((field) => field.key === error.field.replace(/^(patch|params)\./, "")) && !error.field.startsWith("params."))}
            <p class="text-muted-foreground">Evidence (a verification, the release, an acceptance or QA) is recorded by the agent or manager doing that step; this dialog fills only the card fields and the step's own details.</p>
          {/if}
          <ul class="list-disc pl-5">
            {#each errorList as error (error.field + error.message)}<li>{error.message}{#if error.next_step} {error.next_step}{/if}</li>{/each}
          </ul>
        </div>
      {/if}

      {#if correction}
        <FormField id="transition-target" label="Move to" error={errors.target} required>
          {#snippet children()}<SimpleSelect id="transition-target" options={targetOptions} value={target} onValueChange={(value) => (target = value)} placeholder="Choose a lane" />{/snippet}
        </FormField>
      {/if}

      {#each missingFields as key (key)}
        {@const spec = CARD_FIELDS.find((field) => field.key === key)}
        {#if spec}
          <FormField id={`transition-${key}`} label={spec.label} error={errors[key]} required>
            {#snippet children(control)}
              {#if spec.type === "card_type"}
                <SimpleSelect id={`transition-${key}`} options={[...CARD_TYPE_OPTIONS].filter((option) => option.value)} value={fields[key] ?? ""} onValueChange={(value) => (fields[key] = value)} placeholder="Choose a type" aria-describedby={control.describedBy} />
              {:else if spec.type === "markdown"}
                <Textarea id={`transition-${key}`} rows={4} bind:value={fields[key]} aria-describedby={control.describedBy} aria-invalid={control.invalid} />
              {:else}
                <Input id={`transition-${key}`} bind:value={fields[key]} aria-describedby={control.describedBy} aria-invalid={control.invalid} />
              {/if}
            {/snippet}
          </FormField>
        {/if}
      {/each}

      {#each paramKeys as key (key)}
        {@const spec = PARAM_FIELDS[key]!}
        {#if spec.type === "check"}
          <div class="space-y-1">
            <div class="flex items-start gap-2">
              <Checkbox id={`transition-${key}`} checked={params[key] === true} onCheckedChange={(value) => (params[key] = value === true)} aria-describedby={`transition-${key}-hint`} />
              <label for={`transition-${key}`} class="text-body font-medium">{spec.label}</label>
            </div>
            <p id={`transition-${key}-hint`} class="text-body-sm text-muted-foreground">{spec.hint}</p>
            {#if errors[key]}<p class="text-body-sm text-destructive">{errors[key]}</p>{/if}
          </div>
        {:else}
          <FormField id={`transition-${key}`} label={spec.label} hint={spec.hint} error={errors[key]} required={correction || requiredParams.has(key)}>
            {#snippet children(control)}
              {#if spec.type === "long"}
                <Textarea id={`transition-${key}`} rows={3} value={String(params[key] ?? "")} oninput={(event) => (params[key] = (event.currentTarget as HTMLTextAreaElement).value)} aria-describedby={control.describedBy} aria-invalid={control.invalid} />
              {:else}
                <Input id={`transition-${key}`} value={String(params[key] ?? "")} oninput={(event) => (params[key] = (event.currentTarget as HTMLInputElement).value)} aria-describedby={control.describedBy} aria-invalid={control.invalid} />
              {/if}
            {/snippet}
          </FormField>
        {/if}
      {/each}

      <Dialog.Footer>
        <Button type="button" variant="ghost" onclick={() => (open = false)} disabled={busy}>Cancel</Button>
        <Button type="submit" disabled={busy}>{busy ? "Moving…" : correction ? "Correct lane" : (action?.label ?? "Move card")}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
