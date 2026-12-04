<script lang="ts">
  /**
   * API credit: per billing org, what the organisation spent in the current
   * cycle (read hourly through the provider's Admin API) against the monthly
   * credit its plan includes. The provider reports no remaining credit, so the
   * remainder is an estimate over the whole organisation (INT-6: an unread org
   * says so instead of showing zero).
   */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Plus from "@lucide/svelte/icons/plus";
  import Pencil from "@lucide/svelte/icons/pencil";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import Wallet from "@lucide/svelte/icons/wallet";
  import * as Table from "$lib/components/ui/table";
  import { Badge } from "$lib/components/ui/badge";
  import { Button } from "$lib/components/ui/button";
  import ConfirmDialog from "$lib/components/ui/confirm-dialog.svelte";
  import { DataTable, Section, StateBlock, Timestamp } from "$lib/components/page";
  import RowActions from "$lib/components/data-table/RowActions.svelte";
  import UsageMeter from "$lib/components/dashboard/UsageMeter.svelte";
  import ProviderBillingDialog from "./ProviderBillingDialog.svelte";
  import { VERIFICATION } from "./provider-key-model";
  import { ApiError } from "$lib/api/client";
  import { errorText } from "$lib/api/access-denied";
  import {
    BILLING_PROVIDER_LABEL,
    billingErrorText,
    cycleElapsedPercent,
    formatUsd,
    providerBillingApi,
    providerBillingQuery,
    providerBillingQueryKey,
    type BillingOrg,
  } from "$lib/api/provider-billing";

  type Props = { canManage: boolean };
  let { canManage }: Props = $props();

  const qc = useQueryClient();
  const query = providerBillingQuery();
  const orgs = $derived($query.data?.orgs ?? []);

  let dialogOpen = $state(false);
  let editing = $state<BillingOrg | null>(null);
  let deleteTarget = $state<BillingOrg | null>(null);
  let deleteOpen = $state(false);
  let deleteError = $state<string | null>(null);
  let refreshing = $state<Set<number>>(new Set());

  const cycleEnd = (org: BillingOrg) => new Date(Date.parse(org.period_end) - 1).toISOString().slice(0, 10);

  function replace(record: BillingOrg): void {
    qc.setQueryData<{ orgs: BillingOrg[] }>(providerBillingQueryKey, (current) => current && { orgs: current.orgs.map((o) => (o.id === record.id ? record : o)) });
  }

  async function refresh(org: BillingOrg): Promise<void> {
    if (refreshing.has(org.id)) return;
    refreshing = new Set([...refreshing, org.id]);
    try {
      const record = await providerBillingApi.refresh(org.id);
      replace(record);
      if (record.error_reason) toast.error(`${record.label}: reading failed`, { description: billingErrorText(record.error_reason) ?? undefined });
      else toast.success(`${record.label} read`);
    } catch (err) {
      toast.error(`Could not read ${org.label}`, { description: (err instanceof ApiError ? err.message : errorText(err)) ?? undefined });
    } finally {
      const next = new Set(refreshing);
      next.delete(org.id);
      refreshing = next;
      void qc.invalidateQueries({ queryKey: providerBillingQueryKey });
    }
  }

  const deleteMutation = createMutation<unknown, Error, BillingOrg>({
    mutationFn: (org) => providerBillingApi.remove(org.id),
    onMutate: () => {
      deleteError = null;
    },
    onSuccess: (_data, org) => {
      toast.success(`${org.label} deleted`);
      deleteOpen = false;
      deleteTarget = null;
    },
    onError: (err) => {
      deleteError = (err instanceof ApiError ? err.message : errorText(err)) ?? "Deleting failed.";
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: providerBillingQueryKey }),
  });
</script>

<Section
  id="provider-billing"
  title="API credit"
  description="Monthly API credit that comes with ChatGPT Pro / Business and Claude Max / Team, against what the organisation spent this cycle. Read hourly through the provider's Admin API; the provider reports no remaining credit, so the remainder is an estimate that counts all of the organisation's usage."
>
  {#snippet actions()}
    {#if canManage}<Button variant="outline" onclick={() => { editing = null; dialogOpen = true; }}><Plus class="h-4 w-4" />Add billing org</Button>{/if}
  {/snippet}

  {#if $query.isPending}
    <StateBlock state="loading" />
  {:else if $query.isError && !$query.data}
    <StateBlock state="error" cause={$query.error} message={`Could not load API credit: ${errorText($query.error)}`} onRetry={() => void $query.refetch()} />
  {:else}
    <DataTable
      reflow
      items={orgs}
      key={(o) => o.id}
      caption="API credit by billing org"
      emptyIcon={Wallet}
      emptyTitle="No billing org"
      emptyDescription="Add the OpenAI or Anthropic organisation that receives your plan's API credit, with an Admin API key, to see how much of it is spent."
    >
      {#snippet emptyAction()}
        {#if canManage}<Button variant="outline" onclick={() => { editing = null; dialogOpen = true; }}><Plus class="h-4 w-4" />Add billing org</Button>{/if}
      {/snippet}
      {#snippet head()}
        <Table.Head>Org</Table.Head>
        <Table.Head class="min-w-56">Spent this cycle</Table.Head>
        <Table.Head>Remaining</Table.Head>
        <Table.Head>Cycle</Table.Head>
        <Table.Head>Status</Table.Head>
        {#if canManage}<Table.Head class="w-12"><span class="sr-only">Actions</span></Table.Head>{/if}
      {/snippet}
      {#snippet row(org)}
        {@const verdict = VERIFICATION[org.verification_state]}
        <Table.Row data-org-id={org.id}>
          <Table.Cell class="min-w-32 break-words [overflow-wrap:anywhere]">
            <div class="font-medium">{org.label}</div>
            <div class="text-caption text-muted-foreground">{BILLING_PROVIDER_LABEL[org.provider]}{#if org.admin_key_hint} · <code class="font-mono">{org.admin_key_hint}</code>{/if}</div>
          </Table.Cell>
          <Table.Cell class="min-w-56">
            {#if org.spent_usd === null}
              <span class="text-body-sm text-muted-foreground">{org.key_configured ? "Not read yet" : "No Admin API key"}</span>
            {:else if org.used_percent !== null}
              <UsageMeter
                inline
                usedPercent={org.used_percent}
                elapsedPercent={cycleElapsedPercent(org)}
                label={`${org.label} credit used`}
                valueLabel={`${formatUsd(org.spent_usd)} of ${formatUsd(org.budget_usd)}`}
              />
            {:else}
              <span class="tabular-nums text-body-sm">{formatUsd(org.spent_usd)}</span>
              <div class="text-caption text-muted-foreground">No credit entered</div>
            {/if}
          </Table.Cell>
          <Table.Cell class="whitespace-nowrap tabular-nums text-body-sm">
            <span class="text-muted-foreground sm:hidden">Remaining:&nbsp;</span>
            {#if org.remaining_usd === null}
              <span class="text-muted-foreground">—</span>
            {:else}
              <span class={org.remaining_usd < 0 ? "text-destructive" : ""}>{formatUsd(org.remaining_usd)}</span>
              {#if org.remaining_usd < 0}<div class="text-caption text-destructive">Over the credit</div>{/if}
            {/if}
          </Table.Cell>
          <Table.Cell class="whitespace-nowrap text-body-sm">
            <span class="text-muted-foreground sm:hidden">Cycle:&nbsp;</span>{org.period_start.slice(0, 10)} – {cycleEnd(org)}
            <div class="text-caption text-muted-foreground">Starts on day {org.cycle_day} (UTC)</div>
          </Table.Cell>
          <Table.Cell class="min-w-36">
            {#if org.key_configured}
              {#if refreshing.has(org.id)}
                <span role="status" class="text-caption text-muted-foreground">Reading…</span>
              {:else}
                <Badge variant={verdict.tone}>{verdict.label}</Badge>
              {/if}
            {:else}
              <Badge variant="outline">No key</Badge>
            {/if}
            <div class="mt-0.5 text-caption text-muted-foreground">
              {#if org.checked_at}<span>read <Timestamp value={org.checked_at} /></span>{/if}
              {#if org.error_reason}<div class={org.verification_state === "invalid" ? "text-destructive" : "text-warning"}>{billingErrorText(org.error_reason)}</div>{/if}
            </div>
          </Table.Cell>
          {#if canManage}
            <Table.Cell class="w-12 text-right max-sm:absolute max-sm:right-1 max-sm:top-1 max-sm:w-auto">
              <RowActions
                label={`Actions for ${org.label}`}
                actions={[
                  ...(org.key_configured ? [{ label: "Read now", icon: RefreshCw, disabled: refreshing.has(org.id), onClick: () => void refresh(org) }] : []),
                  { label: "Edit", icon: Pencil, onClick: () => { editing = org; dialogOpen = true; } },
                  { label: "Delete", icon: Trash2, destructive: true, onClick: () => { deleteError = null; deleteTarget = org; deleteOpen = true; } },
                ]}
              />
            </Table.Cell>
          {/if}
        </Table.Row>
      {/snippet}
    </DataTable>
  {/if}
</Section>

{#if canManage}
  <ProviderBillingDialog bind:open={dialogOpen} {editing} />
{/if}

<ConfirmDialog
  bind:open={deleteOpen}
  size="md"
  title={deleteTarget ? `Delete ${deleteTarget.label}?` : "Delete billing org?"}
  description={deleteTarget ? "Its Admin API key and last reading are removed from this server. Your provider account keeps the key." : undefined}
  confirmLabel="Delete"
  busyLabel="Deleting…"
  destructive
  busy={$deleteMutation.isPending}
  error={deleteError}
  onConfirm={() => { if (deleteTarget) $deleteMutation.mutate(deleteTarget); }}
  onClose={() => { deleteTarget = null; deleteError = null; }}
/>
