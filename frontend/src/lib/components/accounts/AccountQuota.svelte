<script lang="ts">
  /**
   * One account's own quota rules: warnings and resuming (the shared editor), and the reserve, the share of
   * its quota the fleet leaves for the operator's own use. The reserve is saved on its own.
   */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import QuotaPolicyEditor from "#lib/components/settings/QuotaPolicyEditor.svelte";
  import { DraftGuard, EditorForm, ReadOnly, SettingsRow } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { accountsApi, accountsKeys, type ProviderAccount } from "#lib/api/accounts.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { configuredReserve } from "./account-state";

  let { account, dirty = $bindable(false) }: { account: ProviderAccount; dirty?: boolean } = $props();

  const MAX = 50;
  const qc = useQueryClient();
  const canManage = $derived($authStore.can("auth.manage"));
  let saved = $state<number | null>(null);
  let edited = $state<number | null>(null);
  const current = $derived(saved ?? configuredReserve(account));
  const draft = $derived(edited ?? current);
  const issue = $derived(!Number.isInteger(draft) || draft < 0 || draft > MAX ? `A whole number from 0 to ${MAX}.` : "");
  let rulesDirty = $state(false);
  $effect(() => { dirty = rulesDirty || draft !== current; });
  const save = createMutation(() => ({
    mutationFn: (percent: number) => accountsApi.update(account.id, { reserve_percent: percent }),
    onSuccess: async (_result: unknown, percent: number) => {
      saved = percent;
      await qc.invalidateQueries({ queryKey: accountsKeys.all() });
    },
  }));
</script>

<DraftGuard dirty={draft !== current} preserveOnSamePath />
<QuotaPolicyEditor engine={account.engine} accountId={account.id} bind:dirty={rulesDirty} />
<div class="-mx-4 -mb-2 border-t pt-1">
  <SettingsRow label="Reserve" description="Kept for your own use, such as the provider's web chat." value={current ? `${current}%` : "None"} dirty={draft !== current} testId="account-reserve-form">
    {#snippet info()}<p>The web chat uses the same quota. Sessions move to other accounts, and new ones start elsewhere, that many points earlier.</p>{/snippet}
    {#if !canManage}<ReadOnly needs="auth.manage" />{/if}
    <EditorForm
      label="Reserve" saveLabel="Save reserve" savedLabel={`Reserve saved: ${saved ?? current}%.`}
      onSave={() => save.mutate(draft)} onReset={() => { edited = null; save.reset(); }}
      dirty={draft !== current} valid={!issue} disabled={!canManage} pending={save.isPending} saved={saved !== null} error={save.error}
    >
      <FormField id="account-reserve" label="Reserve (% of quota)" hint={`From 0 to ${MAX}. 0 keeps nothing back.`} error={issue || undefined}>
        {#snippet children(field)}
          <Input id="account-reserve" class="w-24" type="number" min={0} max={MAX} step={1} required disabled={!canManage || save.isPending} value={draft} oninput={(event) => (edited = event.currentTarget.valueAsNumber)} aria-describedby={field.describedBy} aria-invalid={field.invalid} />
        {/snippet}
      </FormField>
    </EditorForm>
  </SettingsRow>
</div>
