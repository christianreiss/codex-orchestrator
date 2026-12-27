<script lang="ts">
  /** What is known about a card besides its texts: who holds it, its type and priority, labels, dates and what it waits on. Only what is set; the pencil opens all of them. */
  import { tick } from "svelte";
  import Pencil from "@lucide/svelte/icons/pencil";
  import { Fact, Facts, IconAction, Timestamp } from "#lib/components/page/index.ts";
  import FormField from "#lib/components/ui/form-field/FormField.svelte";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import type { BoardMember, CardDetail } from "#lib/api/board.ts";
  import { cn } from "#lib/utils/cn.ts";
  import LeaseBox from "./LeaseBox.svelte";
  import { CARD_TYPE_OPTIONS, PRIO_OPTIONS, prioWord } from "./board-model.ts";
  import type { CardDraft } from "./card-draft.svelte.ts";

  type Props = {
    slug: string;
    card: CardDetail;
    draft: CardDraft;
    members: readonly BoardMember[] | undefined;
    me: string | null;
    canManage: boolean;
    /** A free board: cards may wait on each other and be blocked. */
    free: boolean;
    nameOf: (id: string) => string;
    hrefOf: (number: number) => string;
    onChanged: () => void;
  };
  let { slug, card, draft, members, me, canManage, free, nameOf, hrefOf, onChanged }: Props = $props();

  const editing = $derived(draft.editing.has("facts"));
  const mayEdit = $derived(draft.manages || ["card_type", "prio", "affected_version", "fixed_in"].some((key) => draft.editable.has(key)));
  const type = $derived(CARD_TYPE_OPTIONS.find((option) => option.value && option.value === card.card_type)?.label);
  const overdue = $derived(!!card.due_at && Date.parse(card.due_at) < Date.now());
  const narrow = "[--fact-label:5.5rem] gap-x-3 py-1.5 text-body-sm";

  async function edit() {
    draft.editing.add("facts");
    await tick();
    document.querySelector<HTMLElement>("#card-facts :is(input, button[role=combobox], [aria-haspopup=listbox])")?.focus();
  }
</script>

<section id="card-facts" aria-labelledby="card-facts-name" class={cn("min-w-0", editing ? "space-y-3" : "space-y-1")} data-row>
  <div class="flex h-6 items-center justify-between gap-2">
    <h3 id="card-facts-name" class="text-body-sm font-medium text-muted-foreground">Facts</h3>
    {#if mayEdit && !editing}<div class="row-actions"><IconAction label="Edit facts" size="sm" onclick={() => void edit()}><Pencil aria-hidden="true" /></IconAction></div>{/if}
  </div>
  {#if editing}
    {#if draft.editable.has("card_type")}
      <FormField id="card-card_type" label="Type" error={draft.errors.card_type}>
        {#snippet children(control)}<SimpleSelect id="card-card_type" class="w-full" options={CARD_TYPE_OPTIONS} value={draft.values.card_type ?? ""} onValueChange={(value) => (draft.values.card_type = value)} aria-describedby={control.describedBy} />{/snippet}
      </FormField>
    {/if}
    {#if draft.editable.has("prio")}
      <FormField id="card-prio" label="Priority" error={draft.errors.prio}>
        {#snippet children(control)}<SimpleSelect id="card-prio" class="w-full" options={PRIO_OPTIONS} value={draft.values.prio ?? "normal"} onValueChange={(value) => (draft.values.prio = value)} aria-describedby={control.describedBy} />{/snippet}
      </FormField>
    {/if}
    {#if draft.manages}
      <FormField id="card-labels" label="Labels" hint="Separated by commas" error={draft.errors.labels}>
        {#snippet children(control)}<Input id="card-labels" bind:value={draft.labels} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
      </FormField>
      {#if free}
        <FormField id="card-due" label="Due" error={draft.errors.due_at}>
          {#snippet children(control)}<Input id="card-due" type="datetime-local" bind:value={draft.due} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
        </FormField>
        <FormField id="card-depends" label="Waits on" hint="Card numbers, like #2, #3" error={draft.errors.depends_on}>
          {#snippet children(control)}<Input id="card-depends" bind:value={draft.dependsOn} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
        </FormField>
        <FormField id="card-blocked" label="Blocked because" error={draft.errors.blocked_reason}>
          {#snippet children(control)}<Input id="card-blocked" bind:value={draft.blocked} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
        </FormField>
      {/if}
    {/if}
    {#each [{ key: "affected_version", label: "Affected version" }, { key: "fixed_in", label: "Fixed in" }] as field (field.key)}
      {#if draft.editable.has(field.key)}
        <FormField id="card-{field.key}" label={field.label} error={draft.errors[field.key]}>
          {#snippet children(control)}<Input id="card-{field.key}" bind:value={draft.values[field.key]} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
        </FormField>
      {/if}
    {/each}
  {:else}
    <Facts>
      <Fact label="Holder" class={narrow}><LeaseBox {slug} cardId={card.id} cardNumber={card.number} lease={card.lease_detail ?? null} {members} {me} {canManage} {nameOf} {onChanged} /></Fact>
      {#if card.due_at}<Fact label="Due" class={narrow}><Timestamp value={card.due_at} compact class={overdue ? "font-medium" : undefined} /></Fact>{/if}
      {#if prioWord(card.prio)}<Fact label="Priority" class={narrow} value={prioWord(card.prio)} />{/if}
      {#if type}<Fact label="Type" class={narrow} value={type} />{/if}
      {#if card.area}<Fact label="Area" class={narrow} value={card.area} />{/if}
      {#if card.labels.length}<Fact label="Labels" class={narrow} value={card.labels.join(", ")} />{/if}
      {#if card.depends_on.length}
        <Fact label="Waits on" class={narrow}>{#each card.depends_on as number, i (number)}{#if i}{", "}{/if}<a class="link" href={hrefOf(number)}>#{number}</a>{#if !card.waits_on.includes(number)}{" (done)"}{/if}{/each}</Fact>
      {/if}
      {#if card.blocked_reason}<Fact label="Blocked" class={narrow} value={card.blocked_reason} />{/if}
      {#if card.affected_version}<Fact label="Affects" class={narrow} value={card.affected_version} />{/if}
      {#if card.fixed_in}<Fact label="Fixed in" class={narrow} value={card.fixed_in} />{/if}
      <Fact label="Created" class={narrow}><Timestamp value={card.created_at} compact /> by {nameOf(card.created_by ?? "system")}</Fact>
    </Facts>
  {/if}
</section>
