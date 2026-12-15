<script lang="ts">
  /**
   * Assign recovery coordination to an agent address (`POST …/coordinator`,
   * plans.manage). The picked agent then takes it with its own `plan_coordinate`.
   * The request id is kept while the same choice is retried.
   */
  import { useQueryClient } from "@tanstack/svelte-query";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { agentMessagingAddressesQuery } from "#lib/api/agentMessaging.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { plansApi } from "#lib/api/plans.ts";
  import { newRequestId } from "#lib/components/board/board-model.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { planWrite } from "./plans-actions.ts";

  type Props = { open: boolean; planId: string; currentAddressId: string | null };
  let { open = $bindable(), planId, currentAddressId }: Props = $props();

  const qc = useQueryClient();
  const addresses = agentMessagingAddressesQuery(() => open && $authStore.can("agent_messaging.read"));
  const options = $derived(
    (addresses.data?.addresses ?? [])
      .filter((address) => address.enabled && address.id !== currentAddressId)
      .map((address) => ({ value: address.id, label: `${address.name || address.alias || address.username} · ${engineLabel(address.engine)}${address.fqdn ? ` · ${address.fqdn}` : ""}` })),
  );
  let addressId = $state("");
  let reason = $state("");
  let requestId = $state<string | null>(null);
  let busy = $state(false);
  let error = $state<string | null>(null);

  $effect(() => {
    if (open) { addressId = ""; reason = ""; requestId = null; error = null; }
  });

  async function assign() {
    if (!addressId || busy) return;
    requestId ??= newRequestId();
    busy = true;
    error = null;
    const result = await planWrite(() => plansApi.assign(planId, { request_id: requestId!, address_id: addressId, ...(reason.trim() ? { reason: reason.trim() } : {}) }));
    busy = false;
    if (result.ok) {
      requestId = null;
      open = false;
      await qc.invalidateQueries({ queryKey: ["plan"] });
      await qc.invalidateQueries({ queryKey: ["plans"] });
    } else error = result.uncertain ? `${result.message} Try again: the same request is sent, so it cannot apply twice.` : result.message;
  }
</script>

<Sheet.Root bind:open>
  <Sheet.Content side="right" class="space-y-4">
    <Sheet.Header class="text-left">
      <Sheet.Title>Assign coordinator</Sheet.Title>
      <Sheet.Description>Coordination moves to the agent you pick and its hand-offs end. The agent takes over when it next works on the plan.</Sheet.Description>
    </Sheet.Header>
    {#if !$authStore.can("agent_messaging.read")}
      <p class="text-body-sm text-muted-foreground">Choosing an agent needs agent_messaging.read.</p>
    {:else if addresses.isPending}
      <p class="text-body-sm text-muted-foreground" role="status">Loading agents…</p>
    {:else if addresses.isError}
      <p class="text-body-sm text-destructive" role="alert">Could not load agents: {addresses.error.message}</p>
    {:else}
      <FormField id="assign-agent" label="Agent" required>
        {#snippet children(control)}<SimpleSelect id="assign-agent" bind:value={addressId} {options} placeholder="Choose an agent" aria-describedby={control.describedBy} class="w-full" />{/snippet}
      </FormField>
      <FormField id="assign-reason" label="Reason" hint="Optional. It goes into the plan's journal.">
        {#snippet children(control)}<Input id="assign-reason" bind:value={reason} maxlength={1000} aria-describedby={control.describedBy} />{/snippet}
      </FormField>
      {#if error}<p role="alert" class="text-body-sm text-destructive">{error}</p>{/if}
      <div class="flex flex-wrap gap-2">
        <Button onclick={assign} disabled={!addressId || busy}>{busy ? "Assigning…" : "Assign coordinator"}</Button>
        <Button variant="outline" onclick={() => (open = false)}>Cancel</Button>
      </div>
    {/if}
  </Sheet.Content>
</Sheet.Root>
