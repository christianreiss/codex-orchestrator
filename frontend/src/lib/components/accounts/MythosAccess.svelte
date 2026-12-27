<script lang="ts">
  /**
   * Whether a Claude account may serve Mythos. Anthropic's model list decides once it was read for the
   * present sign-in; until then the operator does, with a switch that saves at once.
   */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { ReadOnly, rowReport, SettingsRow, Timestamp } from "#lib/components/page/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { accountsApi, accountsKeys, type ProviderAccount } from "#lib/api/accounts.ts";
  import { authStore } from "#lib/stores/auth.ts";

  let { account }: { account: ProviderAccount } = $props();

  const qc = useQueryClient();
  const canManage = $derived($authStore.can("auth.manage"));
  let saved = $state<boolean | null>(null);
  const verified = $derived(saved ?? account.cvp_verified === true);
  // The flag follows the reading. One it does not follow yet (its write failed) leaves the switch to the operator.
  const detected = $derived(account.cvp_detection && account.cvp_detection.served === (account.cvp_verified === true) ? account.cvp_detection : null);
  const model = (id: string) => id.replace(/^claude-mythos-/, "Mythos ").replace(/-/g, ".");
  const save = createMutation(() => ({
    mutationFn: (on: boolean) => accountsApi.update(account.id, { cvp_verified: on }),
    onSuccess: async (_result: unknown, on: boolean) => {
      saved = on;
      await qc.invalidateQueries({ queryKey: accountsKeys.all() });
      // Opening or closing the Mythos gate changes what the model pickers offer.
      await qc.invalidateQueries({ queryKey: ["settings"] });
    },
  }));
</script>

{#if !canManage && !detected}<ReadOnly needs="auth.manage" />{/if}
<SettingsRow class="-mx-4 -mb-2" label="CVP-verified" labelFor="account-cvp" {...rowReport(save)} testId="account-cvp-form">
  {#snippet info()}
    <p>Anthropic grants Mythos to an organization through its Cyber Verification Program (CVP); on a Team plan that covers every member.</p>
    <p>With a verified account the fleet offers the Mythos models and sends their sessions only to verified accounts.</p>
  {/snippet}
  {#snippet note()}
    <p id="account-cvp-note" class="text-body-sm text-muted-foreground" data-testid={detected ? "account-cvp-detected" : undefined}>
      {#if detected}{detected.served ? `Serves ${detected.mythos_models.map(model).join(" and ")}` : "Serves no Mythos model"}, says Anthropic's model list, read <Timestamp value={detected.checked_at} />. “Verify” reads it again.
      {:else if verified}Without a verified account the model pickers hide Mythos, and a stored Mythos default runs as Fable 5.2.
      {:else}Anthropic's model list has not been read for this sign-in yet, so you decide.{/if}
    </p>
  {/snippet}
  {#snippet control()}<Switch id="account-cvp" bind:checked={() => verified, () => {}} disabled={!canManage || save.isPending || !!detected} aria-describedby="account-cvp-note" onCheckedChange={(on) => save.mutate(on)} />{/snippet}
</SettingsRow>
