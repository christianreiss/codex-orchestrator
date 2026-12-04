<script lang="ts">
  /**
   * Add or edit one billing org: a label, the organisation's Admin API key
   * (write-only, never prefilled), the monthly credit budget and the day the
   * cycle starts. Saving a new key reads the spend at once; the answer carries
   * the verdict, shown here before the dialog closes.
   */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import * as Dialog from "$lib/components/ui/dialog";
  import { Button } from "$lib/components/ui/button";
  import { Input } from "$lib/components/ui/input";
  import { Label } from "$lib/components/ui/label";
  import { FormField } from "$lib/components/ui/form-field";
  import { SimpleSelect } from "$lib/components/ui/select";
  import DraftGuard from "$lib/components/page/DraftGuard.svelte";
  import { ApiError } from "$lib/api/client";
  import {
    ADMIN_KEY_PREFIX,
    BILLING_PROVIDER_LABEL,
    billingErrorText,
    providerBillingApi,
    providerBillingQueryKey,
    type BillingOrg,
    type BillingOrgPayload,
    type BillingProvider,
  } from "$lib/api/provider-billing";

  type Props = { open: boolean; editing?: BillingOrg | null };
  let { open = $bindable(false), editing = null }: Props = $props();

  type Field = "label" | "admin_key" | "budget_usd" | "cycle_day";
  const qc = useQueryClient();
  let provider = $state<BillingProvider>("anthropic");
  let label = $state("");
  let keyValue = $state("");
  let removeKey = $state(false);
  let budget = $state("");
  let cycleDay = $state("1");
  let initial = $state("");
  let saving = $state(false);
  let errors = $state<Partial<Record<Field, string>>>({});
  let formError = $state<string | null>(null);
  let saved = $state<BillingOrg | null>(null);

  const providerName = $derived(BILLING_PROVIDER_LABEL[editing?.provider ?? provider]);
  const prefix = $derived(ADMIN_KEY_PREFIX[editing?.provider ?? provider]);
  const snapshot = () => JSON.stringify([provider, label, keyValue !== "", removeKey, budget, cycleDay]);
  const dirty = $derived(open && !saved && snapshot() !== initial);

  $effect(() => {
    if (!open) return;
    untrack(() => {
      provider = editing?.provider ?? "anthropic";
      label = editing?.label ?? "";
      keyValue = "";
      removeKey = false;
      budget = editing?.budget_usd === null || editing?.budget_usd === undefined ? "" : String(editing.budget_usd);
      cycleDay = String(editing?.cycle_day ?? 1);
      errors = {};
      formError = null;
      saved = null;
      saving = false;
      initial = snapshot();
    });
  });

  function setOpen(next: boolean): void {
    if (!next && (saving || (dirty && !window.confirm(editing ? `Discard changes to ${editing.label}?` : "Discard this billing org?")))) {
      open = true;
      return;
    }
    open = next;
    if (!next) keyValue = "";
  }

  function validate(): { budget: number | null; day: number } | null {
    const next: Partial<Record<Field, string>> = {};
    if (!label.trim()) next.label = "Name the org, for example the subscription it belongs to.";
    else if (label.trim().length > 255) next.label = "At most 255 characters.";
    const key = keyValue.trim();
    if (key && !key.startsWith(prefix)) next.admin_key = `An organisation Admin API key starts with ${prefix}. An ordinary API key cannot read costs.`;
    const budgetValue = budget.trim() === "" ? null : Number(budget);
    if (budgetValue !== null && (!Number.isFinite(budgetValue) || budgetValue < 0 || budgetValue > 1_000_000))
      next.budget_usd = "Enter an amount in US dollars, or leave it empty.";
    const day = Number(cycleDay);
    if (!Number.isInteger(day) || day < 1 || day > 31) next.cycle_day = "A day from 1 to 31.";
    errors = next;
    return Object.keys(next).length ? null : { budget: budgetValue, day };
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving) return;
    formError = null;
    const values = validate();
    if (!values) return;
    saving = true;
    try {
      let record: BillingOrg;
      if (editing) {
        const patch: BillingOrgPayload = {};
        if (label.trim() !== editing.label) patch.label = label.trim();
        if (keyValue.trim()) patch.admin_key = keyValue.trim();
        else if (removeKey) patch.admin_key = null;
        if (values.budget !== editing.budget_usd) patch.budget_usd = values.budget;
        if (values.day !== editing.cycle_day) patch.cycle_day = values.day;
        record = await providerBillingApi.update(editing.id, patch);
      } else {
        record = await providerBillingApi.create({
          provider,
          label: label.trim(),
          ...(keyValue.trim() ? { admin_key: keyValue.trim() } : {}),
          budget_usd: values.budget,
          cycle_day: values.day,
        });
      }
      keyValue = "";
      void qc.invalidateQueries({ queryKey: providerBillingQueryKey });
      if (record.key_configured && (record.checked_at !== editing?.checked_at || !editing)) {
        saved = record;
        return;
      }
      toast.success(`Saved ${record.label}`);
      open = false;
    } catch (err) {
      const error = err instanceof ApiError ? err : null;
      const text = error?.message ?? (err instanceof Error ? err.message : "Saving failed.");
      const param = (error as { param?: string } | null)?.param;
      if (error?.code === "admin_key_required" || param === "admin_key") errors = { admin_key: text };
      else if (param === "label" || param === "budget_usd" || param === "cycle_day") errors = { [param]: text };
      else formError = text;
    } finally {
      saving = false;
    }
  }

  const verdict = $derived.by(() => {
    if (!saved) return "";
    if (saved.verification_state === "valid")
      return `Saved and read: ${providerName} reports ${saved.spent_usd === null ? "no spend" : `$${saved.spent_usd.toFixed(2)}`} in the current cycle.`;
    const why = billingErrorText(saved.error_reason);
    if (saved.verification_state === "invalid")
      return `Saved, but ${providerName} refused the key${why ? `: ${why}` : ""}. It is not read again until you replace it.`;
    return `Saved, but the first reading failed${why ? `: ${why}` : ""}. It is tried again automatically.`;
  });
</script>

<DraftGuard {dirty} />
<Dialog.Root bind:open={() => open, setOpen}>
  <Dialog.Content size="lg">
    <form onsubmit={submit} class="flex min-w-0 flex-col gap-4" novalidate>
      <Dialog.Header>
        <Dialog.Title>{editing ? `Edit ${editing.label}` : "Add billing org"}</Dialog.Title>
        <Dialog.Description>
          Reads what the organisation spent this cycle through the provider's Admin API and compares it with the monthly credit of your plan. The key stays on this server and is never shown again.
        </Dialog.Description>
      </Dialog.Header>

      {#if saved}
        <p role="status" class={saved.verification_state === "valid" ? "text-body-sm text-muted-foreground" : saved.verification_state === "invalid" ? "text-body-sm text-destructive" : "text-body-sm text-warning"}>{verdict}</p>
      {:else}
        <fieldset disabled={saving} class="grid min-w-0 gap-4">
          {#if editing}
            <div class="space-y-1.5">
              <p class="text-body-sm font-semibold">Provider</p>
              <p class="text-body">{providerName}</p>
            </div>
          {:else}
            <div class="space-y-1.5">
              <Label for="billing-provider">Provider</Label>
              <SimpleSelect
                id="billing-provider"
                class="w-full"
                bind:value={provider}
                options={[{ value: "anthropic", label: "Anthropic" }, { value: "openai", label: "OpenAI" }]}
              />
            </div>
          {/if}

          <FormField id="billing-label" label="Name" required error={errors.label} hint="For example the subscription whose credit this is.">
            {#snippet children(f)}
              <Input id="billing-label" bind:value={label} maxlength={255} autocomplete="off" aria-describedby={f.describedBy} aria-invalid={f.invalid} />
            {/snippet}
          </FormField>

          <FormField
            id="billing-key"
            label={editing?.key_configured ? "New Admin API key" : "Admin API key"}
            error={errors.admin_key}
            hint={editing?.key_configured
              ? `Leave empty to keep the stored key (${editing.admin_key_hint}).`
              : `An organisation Admin API key (${prefix}…) from the ${providerName} console. It can manage the organisation, not only read costs. Without one, nothing is read.`}
          >
            {#snippet children(f)}
              <Input
                id="billing-key"
                type="password"
                autocomplete="new-password"
                spellcheck={false}
                autocapitalize="off"
                class="font-mono"
                bind:value={keyValue}
                aria-describedby={f.describedBy}
                aria-invalid={f.invalid}
              />
            {/snippet}
          </FormField>
          {#if editing?.key_configured}
            <label class="flex items-center gap-2 text-body-sm">
              <input type="checkbox" bind:checked={removeKey} disabled={keyValue !== ""} />
              Remove the stored key (stops reading)
            </label>
          {/if}

          <div class="grid gap-4 sm:grid-cols-2">
            <FormField id="billing-budget" label="Monthly credit (USD)" error={errors.budget_usd} hint="The API credit your plan includes. Empty: show the spend only.">
              {#snippet children(f)}
                <Input id="billing-budget" type="text" inputmode="decimal" autocomplete="off" bind:value={budget} aria-describedby={f.describedBy} aria-invalid={f.invalid} />
              {/snippet}
            </FormField>
            <FormField id="billing-cycle" label="Cycle starts on day" error={errors.cycle_day} hint="Day of the month (UTC); 29–31 means the last day in shorter months.">
              {#snippet children(f)}
                <Input id="billing-cycle" type="text" inputmode="numeric" autocomplete="off" bind:value={cycleDay} aria-describedby={f.describedBy} aria-invalid={f.invalid} />
              {/snippet}
            </FormField>
          </div>
        </fieldset>
        {#if formError}<p role="alert" class="text-body-sm text-destructive">{formError}</p>{/if}
      {/if}

      <Dialog.Footer>
        {#if saved}
          <Button type="button" onclick={() => setOpen(false)}>Done</Button>
        {:else}
          <Button type="button" variant="outline" disabled={saving} onclick={() => setOpen(false)}>Cancel</Button>
          <Button type="submit" disabled={saving || (!!editing && !dirty)}>{saving ? "Saving…" : editing ? "Save" : "Add org"}</Button>
        {/if}
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
