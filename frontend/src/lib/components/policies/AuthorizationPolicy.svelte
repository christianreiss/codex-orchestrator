<script lang="ts">
  /** Compatible or strict role checks. Reading needs the same capability as changing, so only roles that hold it get this row (`AgentsTab`). */
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { authorizationQuery, authorizationMutation } from "#lib/api/settings.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { DataTable, rowReport, SettingsRow } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ConfirmGate, isConfirmCancelled } from "#lib/components/ui/confirm-gate.svelte.ts";
  import { policyTerm } from "./policy-terms";
  const query = authorizationQuery();
  const mutation = authorizationMutation();
  // A background refresh of data that is already loaded must not lock the control: the fleet
  // pushes `settings.changed` often, and locking on every refetch makes the page flicker.
  const disabled = $derived(!query.isSuccess || mutation.isPending);
  const wouldDeny = $derived(query.data?.would_deny ?? []);
  let showEvidence = $state(false);
  // Strict refuses requests that work today, so it asks once (D-2); back to compatible is one click.
  const gate = new ConfirmGate<"strict">();
  function choose(value: string): void {
    if (value !== "strict") return void mutation.mutate("compatible");
    gate.ask("strict").catch((err) => { if (!isConfirmCancelled(err)) throw err; });
  }
</script>

<SettingsRow
  id="authorization" label="Role checks" labelFor="authorization-mode" descriptionId="authorization-help"
  description="How strictly each role's permissions are checked."
  {...rowReport(mutation, query, gate.open)}
  open={showEvidence && wouldDeny.length > 0}
>
  {#snippet info()}
    <p><strong class="font-medium">Compatible</strong> keeps the older role rules and records what strict would refuse.</p>
    <p><strong class="font-medium">Strict</strong> asks for the exact permission on every request.</p>
    <p class="text-muted-foreground">Also called {policyTerm("authorization")}.</p>
  {/snippet}
  {#snippet note()}
    {#if query.isSuccess && query.data.mode === "compatible" && wouldDeny.length}
      <p class="flex flex-wrap items-center gap-x-2 text-body-sm">
        Strict would refuse {wouldDeny.length} recorded {wouldDeny.length === 1 ? "request" : "requests"}.
        <Button variant="link" size="sm" class="relative z-10 h-auto min-h-6 px-0" aria-expanded={showEvidence} aria-controls="authorization-evidence" onclick={() => (showEvidence = !showEvidence)}>{showEvidence ? "Hide" : "Show"} them</Button>
      </p>
    {/if}
  {/snippet}
  {#snippet control()}
    <SimpleSelect
      id="authorization-mode"
      aria-label="Role checks mode"
      aria-describedby="authorization-help"
      value={query.data?.mode ?? ""}
      placeholder={query.isPending ? "Loading…" : "Not available"}
      {disabled}
      onValueChange={choose}
      options={[{ value: "compatible", label: "Compatible" }, { value: "strict", label: "Strict" }]}
    />
  {/snippet}
  <div id="authorization-evidence">
    <DataTable items={wouldDeny} key={(record) => record.role + record.capability + record.route} caption="Requests strict mode would refuse">
      {#snippet head()}
        <Table.Head>Role</Table.Head><Table.Head>Missing permission</Table.Head><Table.Head>Request</Table.Head><Table.Head>Last seen</Table.Head>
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
</SettingsRow>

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
