<script lang="ts">
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { authorizationQuery, authorizationMutation } from "#lib/api/settings.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { DataTable } from "#lib/components/page/index.ts";
  import PolicyRow from "./PolicyRow.svelte";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ConfirmGate, isConfirmCancelled } from "#lib/components/ui/confirm-gate.svelte.ts";
  const query = authorizationQuery();
  const mutation = authorizationMutation();
  const canManage = $derived($authStore.can("security.manage_authorization"));
  // A background refresh of data that is already loaded must not lock the control: the fleet
  // pushes `settings.changed` often, and locking on every refetch makes the page flicker.
  const disabled = $derived(!canManage || !query.isSuccess || mutation.isPending);
  const wouldDeny = $derived(query.data?.would_deny ?? []);
  // Strict refuses requests that work today, so it asks once (D-2); back to compatible is one click.
  const gate = new ConfirmGate<"strict">();
  function choose(value: string): void {
    if (value !== "strict") return void mutation.mutate("compatible");
    gate.ask("strict").catch((err) => { if (!isConfirmCancelled(err)) throw err; });
  }
</script>

<PolicyRow
  id="authorization"
  label="Role checks"
  controlId="authorization-mode"
  help="How strictly the server checks each role's capabilities on protected routes."
  details="Compatible mode preserves legacy role rules and records requests strict mode would refuse. Strict mode requires the capability assigned to each route. Recorded requests are evidence of past activity, not a guarantee about future access."
>
  {#snippet control()}
    <SimpleSelect
      id="authorization-mode"
      aria-label="Role checks mode"
      value={query.data?.mode ?? "compatible"}
      {disabled}
      onValueChange={choose}
      options={[{ value: "compatible", label: "Compatible: legacy role rules" }, { value: "strict", label: "Strict: enforce capabilities" }]}
    />
  {/snippet}
  <p role="status" class="text-body-sm text-muted-foreground">
    {#if query.isPending}Loading current setting…
    {:else if query.isError}<span class="text-destructive">Could not load setting: {query.error.message}</span>
    {:else if mutation.isPending}Saving…
    {:else if mutation.isError}<span class="text-destructive">Save failed: {mutation.error.message}. The saved mode is unchanged.</span>
    {:else}Current mode: {query.data?.mode}{#if mutation.isSuccess} · Saved{/if}{/if}
  </p>
  {#if query.isError}<Button variant="outline" size="sm" class="mt-1" onclick={() => void query.refetch()}>Retry loading</Button>{/if}
  {#if query.isSuccess && query.data.mode === "compatible"}
    <p class="mt-1 text-body-sm">
      {#if !wouldDeny.length}No request in the recorded window would be refused.
      {:else}<strong>{wouldDeny.length} conflicting request {wouldDeny.length === 1 ? "pattern" : "patterns"} recorded.</strong> Strict mode would refuse these requests. Review the affected role assignments first.{/if}
    </p>
  {/if}
  {#if wouldDeny.length}
    <details class="mt-2 text-body-sm" open>
      <summary class="w-fit cursor-pointer font-medium">Requests strict mode would refuse</summary>
      <div class="mt-2">
        <DataTable items={wouldDeny} key={(record) => record.role + record.capability + record.route} caption="Authorization evidence">
          {#snippet head()}
            <Table.Head>Role</Table.Head><Table.Head>Required capability</Table.Head><Table.Head>Route</Table.Head><Table.Head>Last seen</Table.Head>
          {/snippet}
          {#snippet row(record)}
            <Table.Row>
              <Table.Cell>{record.role}</Table.Cell>
              <Table.Cell><code class="break-all font-mono text-caption">{record.capability}</code></Table.Cell>
              <Table.Cell><code class="break-all font-mono text-caption">{record.route}</code></Table.Cell>
              <Table.Cell class="text-body-sm">{formatDateTime(record.last_seen)}</Table.Cell>
            </Table.Row>
          {/snippet}
        </DataTable>
      </div>
    </details>
  {/if}
  {#if !canManage}<p class="mt-1 text-caption text-muted-foreground">Read only. Requires security.manage_authorization.</p>{/if}
</PolicyRow>

<ConfirmDialog
  bind:open={gate.open}
  title="Switch role checks to strict?"
  description={wouldDeny.length
    ? `Strict mode would refuse ${wouldDeny.length} recorded request ${wouldDeny.length === 1 ? "pattern" : "patterns"} at once (listed on this page): those roles lose access until they are given the capability. Switching back to compatible is one click.`
    : "Every protected route then needs its capability. No request in the recorded window would be refused, but a role that has not been active recently can still lose access. Switching back to compatible is one click."}
  confirmLabel="Switch to strict"
  busyLabel="Switching…"
  busy={gate.busy}
  error={gate.error}
  onConfirm={() => gate.confirm(() => mutation.mutateAsync("strict"), "Could not switch to strict")}
  onClose={() => gate.cancel()}
/>
