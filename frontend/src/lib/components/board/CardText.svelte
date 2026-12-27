<script lang="ts">
  /** One text of a card: read as prose, edited right where it stands. Escape leaves a text nobody changed. */
  import { tick } from "svelte";
  import Pencil from "@lucide/svelte/icons/pencil";
  import { IconAction } from "#lib/components/page/index.ts";
  import FormField from "#lib/components/ui/form-field/FormField.svelte";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import BoardText from "./BoardText.svelte";
  import type { CardDraft } from "./card-draft.svelte.ts";

  type Props = { draft: CardDraft; field: { key: string; label: string }; /** The text speaks for itself; its name is only read aloud. */ plain?: boolean };
  let { draft, field, plain = false }: Props = $props();
  const id = $derived(`card-${field.key}`);
  const text = $derived(draft.values[field.key] ?? "");

  async function edit() {
    draft.editing.add(field.key);
    await tick();
    document.getElementById(id)?.focus();
  }
</script>

{#if draft.editing.has(field.key)}
  <FormField {id} label={field.label} error={draft.errors[field.key]}>
    {#snippet children(control)}
      <Textarea
        {id}
        class="field-sizing-content max-h-[60vh] min-h-24"
        bind:value={draft.values[field.key]}
        aria-describedby={control.describedBy}
        aria-invalid={control.invalid}
        onkeydown={(event) => { if (event.key === "Escape" && !(field.key in draft.patch)) { event.stopPropagation(); draft.editing.delete(field.key); } }}
      />
    {/snippet}
  </FormField>
{:else}
  <section class="relative pr-10" aria-labelledby="{id}-name" data-row>
    <h4 id="{id}-name" class={plain ? "sr-only" : "mb-0.5 text-body-sm font-medium text-muted-foreground"}>{field.label}</h4>
    <BoardText {text} />
    {#if draft.editable.has(field.key)}<div class="row-actions absolute -top-1.5 right-0"><IconAction label="Edit {field.label}" size="sm" onclick={() => void edit()}><Pencil aria-hidden="true" /></IconAction></div>{/if}
  </section>
{/if}
