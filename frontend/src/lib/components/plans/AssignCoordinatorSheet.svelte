<script lang="ts">
  /** Puts another agent in charge of a plan (plans.manage); it takes over when it next works on it. A lost answer repeats the same request. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { agentMessagingAddressesQuery } from "#lib/api/agentMessaging.ts";
  import { plansApi } from "#lib/api/plans.ts";
  import { newRequestId } from "#lib/components/board/board-model.ts";
  import AgentSelect from "#lib/components/schedules/AgentSelect.svelte";
  import { StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import { planWrite, refusal } from "./plans-actions.ts";

  type Props = { open: boolean; planId: string; currentAddressId: string | null };
  let { open = $bindable(), planId, currentAddressId }: Props = $props();

  const client = useQueryClient();
  const canPick = $derived($authStore.can("agent_messaging.read"));
  const addresses = agentMessagingAddressesQuery(() => open && canPick);
  const agents = $derived((addresses.data?.addresses ?? []).filter((address) => address.enabled && address.id !== currentAddressId));
  let target = $state("");
  let reason = $state("");
  let request: { fingerprint: string; id: string } | null = null;
  let busy = $state(false);
  let error = $state<string | null>(null);
  /** Sent without an agent. */
  let asked = $state(false);
  $effect(() => {
    if (!open) return;
    asked = false;
    target = "";
    reason = "";
    request = null;
    error = null;
  });

  async function assign(form: HTMLFormElement): Promise<void> {
    if (busy) return;
    if (!target) { asked = true; return focusInvalid(form); }
    const choice = { address_id: target, ...(reason.trim() ? { reason: reason.trim() } : {}) };
    const fingerprint = JSON.stringify(choice);
    if (request?.fingerprint !== fingerprint) request = { fingerprint, id: newRequestId() };
    const body = { request_id: request.id, ...choice };
    busy = true;
    error = null;
    const result = await planWrite(() => plansApi.assign(planId, body));
    busy = false;
    if (!result.ok) { error = refusal(result); return; }
    open = false;
    await Promise.all([["plan"], ["plans"]].map((queryKey) => client.invalidateQueries({ queryKey })));
  }
</script>

<Sheet.Root bind:open>
  <Sheet.Content class="flex w-full flex-col sm:max-w-md">
    <Sheet.Header><Sheet.Title>Assign coordinator</Sheet.Title><Sheet.Description>The agent takes over when it next works on this plan.</Sheet.Description></Sheet.Header>
    {#if !canPick}<StateBlock state="denied" capability="agent_messaging.read" />
    {:else}
      <form id="plan-assign" class="flex flex-1 flex-col gap-5 pb-5" novalidate onsubmit={(event) => { event.preventDefault(); void assign(event.currentTarget); }}>
        <FormField id="assign-agent" label="Agent" required error={asked && !target ? "Choose an agent." : undefined}>
          {#snippet children({ describedBy, invalid })}<AgentSelect id="assign-agent" label="Agent" by="id" bind:value={target} {agents} {describedBy} {invalid} placeholder={addresses.isPending ? "Loading agents…" : "Choose an agent"} />{/snippet}
        </FormField>
        {#if addresses.isError}<p role="alert" class="text-body-sm text-destructive">Could not load the agents: {addresses.error.message}</p>{/if}
        <FormField id="assign-reason" label="Reason (optional)">
          {#snippet children(control)}<Input id="assign-reason" bind:value={reason} maxlength={1000} aria-describedby={control.describedBy} />{/snippet}
        </FormField>
        {#if error}<p role="alert" class="text-body-sm text-destructive">{error}</p>{/if}
      </form>
      <Sheet.Footer>
        <Button variant="outline" onclick={() => (open = false)}>Cancel</Button>
        <Button type="submit" form="plan-assign" disabled={busy}>{busy ? "Assigning…" : "Assign coordinator"}</Button>
      </Sheet.Footer>
    {/if}
  </Sheet.Content>
</Sheet.Root>
