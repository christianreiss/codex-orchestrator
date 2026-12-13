<script lang="ts">
  /**
   * Correct a key's credit estimate by hand: enter what the provider console
   * shows as left, or as spent this cycle. It replaces this server's estimate
   * for the current cycle and is audited on the server. A refusal stays in the
   * dialog (INT-5).
   */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { providerKeysApi, providerKeysQueryKey } from "#lib/api/provider-keys.ts";
  import type { ProviderKey, ProviderKeysValue } from "#lib/api/types.ts";
  import { formatCents, keyErrorText, parseDollars, resetDay } from "./provider-key-model";

  type Props = { open: boolean; target: ProviderKey | null; providerLabel: string };
  let { open = $bindable(false), target, providerLabel }: Props = $props();

  const qc = useQueryClient();
  let mode = $state<"remaining" | "spent">("remaining");
  let amount = $state("");
  let fieldError = $state<string | null>(null);
  let error = $state<string | null>(null);
  let busy = $state(false);

  const credit = $derived(target?.credit ?? null);
  const modes = [
    { value: "remaining", label: "Credit left" },
    { value: "spent", label: "Spent this cycle" },
  ];

  $effect(() => {
    if (!open) return;
    untrack(() => {
      mode = "remaining";
      amount = credit ? (credit.remaining_cents / 100).toFixed(2) : "";
      fieldError = null;
      error = null;
      busy = false;
    });
  });

  async function save(): Promise<void> {
    if (!target || !credit) return;
    error = null;
    const cents = parseDollars(amount);
    if (cents === null) {
      fieldError = "Enter an amount in US dollars, for example 143.50.";
      return;
    }
    if (cents > credit.amount_cents && mode === "remaining") {
      fieldError = `At most the monthly credit, ${formatCents(credit.amount_cents)}.`;
      return;
    }
    fieldError = null;
    busy = true;
    try {
      const record = await providerKeysApi.correctCredit(target.id, mode === "spent" ? { spent_cents: cents } : { remaining_cents: cents });
      qc.setQueryData<ProviderKeysValue>(providerKeysQueryKey, (data) => data && { ...data, keys: data.keys.map((k) => (k.id === record.id ? record : k)) });
      void qc.invalidateQueries({ queryKey: providerKeysQueryKey });
      toast.success(`${record.label}: credit corrected`);
      open = false;
    } catch (err) {
      error = keyErrorText(err instanceof ApiError ? err : { message: err instanceof Error ? err.message : undefined }, providerLabel);
    } finally {
      busy = false;
    }
  }
</script>

<ConfirmDialog
  bind:open
  size="md"
  title={target ? `Correct credit of ${target.label}` : "Correct credit"}
  description={credit ? `This server estimates ${formatCents(credit.remaining_cents)} of ${formatCents(credit.amount_cents)} left until ${resetDay(credit.next_reset_at)}. Enter what your ${providerLabel} console shows; it replaces the estimate for this cycle.` : undefined}
  confirmLabel="Save correction"
  busyLabel="Saving…"
  {busy}
  {error}
  onConfirm={save}
>
  <div class="grid gap-4">
    <div class="space-y-1.5">
      <Label for="credit-correction-mode">What you enter</Label>
      <SimpleSelect id="credit-correction-mode" class="w-full" options={modes} value={mode} onValueChange={(value) => (mode = value === "spent" ? "spent" : "remaining")} />
    </div>
    <FormField id="credit-correction-amount" label="Amount (USD)" required error={fieldError ?? undefined} hint="Usage outside this gateway, batches and price changes are only seen through a correction.">
      {#snippet children(f)}
        <Input id="credit-correction-amount" inputmode="decimal" autocomplete="off" bind:value={amount} aria-describedby={f.describedBy} aria-invalid={f.invalid} />
      {/snippet}
    </FormField>
  </div>
</ConfirmDialog>
