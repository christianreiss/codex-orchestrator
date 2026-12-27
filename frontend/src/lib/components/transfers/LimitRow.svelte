<script lang="ts">
  /** One limit of the pool: its value in words, and on demand a number with its unit. It saves only itself. */
  import { untrack } from "svelte";
  import { transferLimitsMutation, type TransferLimits } from "#lib/api/transfers.ts";
  import { DraftGuard, EditorForm, SettingsRow } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { fromUnit, inUnit, type Unit } from "./transfer-words";

  type Props = {
    name: keyof TransferLimits;
    label: string;
    description: string;
    /** What the number means, over its field. */
    field: string;
    stored: number;
    units: readonly Unit[];
    words: (value: number) => string;
    hint: string;
    /** What is wrong with a value, in words. */
    problem: (value: number) => string | null;
    disabled: boolean;
  };
  let { name, label, description, field, stored, units, words, hint, problem, disabled }: Props = $props();

  const mutation = transferLimitsMutation();
  let open = $state(false);
  let baseline = $state(untrack(() => stored));
  let amount = $state<number | null>(untrack(() => inUnit(stored, units).amount));
  let unit = $state(untrack(() => inUnit(stored, units).unit));
  const value = $derived(fromUnit(amount, unit, units));
  const dirty = $derived(value !== baseline);
  const conflict = $derived(dirty && stored !== baseline);
  const wrong = $derived(!dirty ? null : Number.isFinite(value) && value >= 0 ? problem(value) : "Enter a number.");
  function adopt(next: number) { baseline = next; ({ amount, unit } = inUnit(next, units)); }
  $effect(() => { const next = stored; untrack(() => { if (!dirty) adopt(next); }); });
  function save() { mutation.mutate({ [name]: value }, { onSuccess: (state) => adopt(state[name] ?? value) }); }
</script>

<DraftGuard {dirty} preserveOnSamePath />
<SettingsRow id={name} {label} {description} value={words(stored)} {dirty} bind:open>
  <EditorForm {label} onSave={save} onReset={() => { mutation.reset(); adopt(stored); }} {dirty} valid={!wrong} {conflict} {disabled} pending={mutation.isPending} saved={mutation.isSuccess} error={mutation.error}>
    <FormField id="{name}-amount" label={field} {hint} error={wrong ?? undefined}>
      {#snippet children({ describedBy, invalid })}
        <div class="flex items-center gap-2">
          <Input id="{name}-amount" class="w-28" type="number" min="0" step="any" bind:value={amount} {disabled} aria-invalid={invalid} aria-describedby={describedBy} oninput={() => mutation.reset()} />
          <SimpleSelect aria-label="Unit of {label.toLowerCase()}" class="min-w-28" bind:value={unit} {disabled} options={units.map((option) => ({ value: option.value, label: option.value }))} />
        </div>
      {/snippet}
    </FormField>
  </EditorForm>
</SettingsRow>
