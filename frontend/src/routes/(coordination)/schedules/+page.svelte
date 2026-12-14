<script lang="ts">
  import { toast } from "svelte-sonner";
  import { useQueryClient } from "@tanstack/svelte-query";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import Plus from "@lucide/svelte/icons/plus";
  import AlarmClock from "@lucide/svelte/icons/alarm-clock";
  import Pause from "@lucide/svelte/icons/pause";
  import Play from "@lucide/svelte/icons/play";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import Eye from "@lucide/svelte/icons/eye";
  import { DataTable, ListDetail, PageShell } from "#lib/components/page/index.ts";
  import RowActions, { type RowAction } from "#lib/components/data-table/RowActions.svelte";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import SegmentedControl from "#lib/components/page/SegmentedControl.svelte";
  import ScheduleDetailView from "#lib/components/schedules/ScheduleDetail.svelte";
  import ScheduleForm from "#lib/components/schedules/ScheduleForm.svelte";
  import { authStore } from "#lib/stores/auth.ts";
  import { resolve } from "$app/paths";
  import ModuleOffNotice from "#lib/components/feedback/ModuleOffNotice.svelte";
  import { actionFirst, pauseNote, scheduleAttention } from "#lib/components/schedules/schedule-state.ts";
  import { agentMessagingAddressesQuery, agentMessagingStateQuery } from "#lib/api/agentMessaging.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import HiddenEngineNote from "#lib/components/engines/HiddenEngineNote.svelte";
  import { scheduleKeys, scheduleMutation, scheduleQuery, schedulesQuery, type Schedule } from "#lib/api/schedules.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";

  const client = useQueryClient();
  let after = $state<string | undefined>();
  const listQuery = schedulesQuery(() => after);
  const addresses = agentMessagingAddressesQuery();
  // Wake-ups are fired by Messaging: with it off, nothing fires and no next wake is real.
  const messaging = agentMessagingStateQuery();
  const messagingOff = $derived(messaging.data?.enabled === false);
  let selected = $state("");
  const detailQuery = scheduleQuery(() => selected);
  const canManage = $derived($authStore.can("agent_messaging.manage"));

  let formDirty = $state(false);
  let panelOpen = $state(false);
  let editing = $state(false);
  let formKey = $state(0);
  let editTarget = $state<Schedule | null>(null);
  let deleteTarget = $state<Schedule | null>(null);

  const mutation = scheduleMutation(
    () => {
      formDirty = false;
      editing = false;
      panelOpen = false;
      toast.success("Saved");
    },
    (error) => toast.error(error.message),
  );
  const fleet = useFleetEngines();
  const everyAgent = $derived(addresses.data?.addresses ?? []);
  // Agents of a switched-off engine cannot be woken: not offered as a target, and wake-ups aimed at them are counted in a note.
  const agents = $derived(everyAgent.filter((agent) => $fleet.isEnabled(agent.engine)));
  const offAgents = $derived(new Set(everyAgent.filter((agent) => !$fleet.isEnabled(agent.engine)).map((agent) => agent.address)));
  // Wake-ups retired because their agent is gone stay one click away, not in the way.
  let show = $state<"active" | "all">("active");
  const all = $derived(listQuery.data?.schedules);
  const retired = $derived(all?.filter((row) => row.pause_reason === "agent_gone").length ?? 0);
  const shown = $derived(show === "all" ? all : all?.filter((row) => row.pause_reason !== "agent_gone"));
  const rows = $derived(shown ? actionFirst(shown.filter((row) => !offAgents.has(row.target))) : undefined);
  const hiddenWakeups = $derived((shown?.length ?? 0) - (rows?.length ?? 0));
  const addressOf = (target: string) => everyAgent.find((item) => item.address === target);
  const agentBack = (row: Schedule) => addressOf(row.target)?.presence === "listening";

  function agentLabel(address: string) {
    const agent = everyAgent.find((item) => item.address === address);
    return agent ? agent.name || agent.alias || agent.username : address;
  }
  function view(row: Schedule) {
    selected = row.id;
    editing = false;
    panelOpen = true;
  }
  function openForm(row: Schedule | null) {
    editTarget = row;
    formKey += 1;
    editing = true;
    panelOpen = true;
  }
  const togglePaused = (row: Schedule) => mutation.mutate({ method: "PATCH", id: row.id, body: { version: row.version, enabled: !row.enabled } });
  async function confirmDelete() {
    const row = deleteTarget;
    if (!row || mutation.isPending) return;
    try {
      await mutation.mutateAsync({ method: "DELETE", id: row.id, body: { version: row.version } });
      selected = "";
      deleteTarget = null;
    } catch { /* Mutation error remains in the confirmation for recovery. */ }
  }
  function actionsFor(row: Schedule): RowAction[] {
    const base: RowAction[] = [{ label: "View", icon: Eye, onClick: () => view(row) }];
    if (!canManage) return base;
    return [
      ...base,
      { label: row.enabled ? "Pause" : "Enable", icon: row.enabled ? Pause : Play, onClick: () => togglePaused(row), disabled: mutation.isPending },
      { label: "Delete schedule", icon: Trash2, destructive: true, onClick: () => { mutation.reset(); deleteTarget = row; }, disabled: mutation.isPending },
    ];
  }
  const timing = (row: Schedule) => (row.kind === "interval" ? `Every ${row.interval_minutes} min` : row.kind === "cron" ? row.cron : "Once");
  const title = $derived(editing ? (editTarget ? "Edit wake-up" : "New wake-up") : (detailQuery.data?.schedule.name ?? "Wake-up details"));
</script>

<PageShell title="Wake-ups" description="Prompts sent to an agent on a schedule, with optional recovery of the same session (wake/cron).">
  {#snippet actions()}
    <Button variant="outline" size="sm" onclick={() => client.invalidateQueries({ queryKey: scheduleKeys.all })}><RefreshCw class="h-4 w-4" /> Refresh</Button>
    {#if canManage}<Button onclick={() => openForm(null)}><Plus class="h-4 w-4" /> Create schedule</Button>{/if}
  {/snippet}

  {#if messagingOff}
    <ModuleOffNotice>
      Wake-ups do not fire while Messaging is off. <a class="underline" href={resolve("agent-messaging#service-state")}>Open Messaging settings</a>. You can still edit them.
    </ModuleOffNotice>
  {/if}

  <ListDetail dirty={editing && formDirty} bind:open={panelOpen} {title} description={editing ? "Choose an agent, prompt and wake time." : "Prompt and latest execution results."} onClose={() => (editing = false)}>
    {#snippet list()}
      {#if retired > 0}
        <div class="mb-3 flex flex-wrap items-center gap-3">
          <SegmentedControl
            label="Show wake-ups"
            value={show}
            options={[{ value: "active", label: "Active" }, { value: "all", label: `All (${retired} retired)`, hint: "Includes wake-ups paused because their agent is gone" }]}
            onChange={(value) => (show = value === "all" ? "all" : "active")}
          />
        </div>
      {/if}
      <HiddenEngineNote count={hiddenWakeups} />
      <DataTable
        items={rows}
        loading={listQuery.isPending}
        error={listQuery.error ?? null}
        onRetry={() => listQuery.refetch()}
        key={(row) => row.id}
        emptyTitle="No timed wake-ups yet"
        emptyDescription="Regular wake-ups wait for a receiver. Persistent recovery resumes the same session."
        emptyIcon={AlarmClock}
        caption="Wake-ups"
      >
        {#snippet head()}
          <Table.Head>Wake-up</Table.Head>
          <Table.Head>Target</Table.Head>
          <Table.Head>Timing</Table.Head>
          <Table.Head>Next wake</Table.Head>
          <Table.Head>Recovery</Table.Head>
          <Table.Head class="w-10"><span class="sr-only">Actions</span></Table.Head>
        {/snippet}
        {#snippet row(item)}
          <Table.Row class="cursor-pointer" onclick={() => view(item)}>
            <Table.Cell class="font-medium">
              <button type="button" class="text-left underline-offset-4 hover:underline" onclick={(event) => { event.stopPropagation(); view(item); }}>{item.name}</button>
              <span class="block"><Badge variant={item.enabled ? "success" : "secondary"}>{item.enabled ? "Enabled" : "Paused"}</Badge></span>
              {@const attention = scheduleAttention(item)}
              {#if attention}
                <span class="mt-1 block text-caption font-normal text-warning-muted-foreground">{attention.text}</span>
                {#if canManage}
                  <span class="mt-1 flex flex-wrap gap-2" onclick={(event) => event.stopPropagation()} role="presentation">
                    {#if attention.kind === "enable_again"}
                      <Button size="sm" variant="outline" disabled={mutation.isPending} onclick={() => togglePaused(item)}>Enable again</Button>
                    {:else if attention.kind === "host" && addressOf(item.target)}
                      <Button size="sm" variant="outline" href={resolve(`hosts/${addressOf(item.target)!.host_id}`)}>Open host</Button>
                    {:else if attention.kind === "edit"}
                      <Button size="sm" variant="outline" onclick={() => openForm(item)}>Edit wake-up</Button>
                    {/if}
                  </span>
                {/if}
              {/if}
            </Table.Cell>
            <Table.Cell class="max-w-48 break-words" title={item.target}>{agentLabel(item.target)}</Table.Cell>
            <Table.Cell>{timing(item)}<span class="block text-caption text-muted-foreground">{item.timezone}</span></Table.Cell>
            <Table.Cell>{#if messagingOff && item.enabled}<span class="text-muted-foreground">Not while Messaging is off</span>{:else}<Timestamp value={item.next_due_at} fallback="No further wake" />{/if}</Table.Cell>
            <Table.Cell>
              {item.persistent ? `On · ${item.progress_timeout_seconds}s timeout` : "Off"}
              {#if item.pause_reason}
                <p class="text-caption text-muted-foreground">
                  {pauseNote(item.pause_reason, agentBack(item))}{#if item.pause_reason === "agent_gone" && !agentBack(item) && item.updated_at}{" · since "}<Timestamp value={item.updated_at} />{/if}
                </p>
                {#if item.pause_reason === "agent_gone" && agentBack(item) && canManage}
                  <Button size="sm" variant="outline" disabled={mutation.isPending} onclick={() => togglePaused(item)}>Enable</Button>
                {/if}
              {/if}
            </Table.Cell>
            <Table.Cell onclick={(event: MouseEvent) => event.stopPropagation()}>
              <RowActions actions={actionsFor(item)} label={`Actions for ${item.name}`} />
            </Table.Cell>
          </Table.Row>
        {/snippet}
      </DataTable>
      {#if after || listQuery.data?.next_cursor}
        <div class="mt-3 flex gap-2">
          {#if after}<Button variant="outline" size="sm" onclick={() => (after = undefined)}>First page</Button>{/if}
          {#if listQuery.data?.next_cursor}<Button variant="outline" size="sm" onclick={() => (after = listQuery.data!.next_cursor!)}>Next page</Button>{/if}
        </div>
      {/if}
    {/snippet}
    {#snippet detail()}
      {#if editing && canManage}
        {#key formKey}
          <ScheduleForm bind:dirty={formDirty}
            schedule={editTarget}
            {agents}
            agentsError={addresses.error?.message}
            pending={mutation.isPending}
            onSubmit={(method, id, body) => mutation.mutate({ method, id, body })}
            onCancel={() => (panelOpen = false)}
          />
        {/key}
      {:else if selected}
        <ScheduleDetailView
          detail={detailQuery.data}
          error={detailQuery.error?.message}
          {agentLabel}
          {canManage}
          onEdit={() => detailQuery.data && openForm(detailQuery.data.schedule)}
        />
      {/if}
    {/snippet}
  </ListDetail>
</PageShell>

<ConfirmDialog
  open={deleteTarget !== null}
  onClose={() => (deleteTarget = null)}
  title="Delete this wake-up?"
  description={deleteTarget ? `"${deleteTarget.name}" stops waking its agent. This cannot be undone.` : ""}
  confirmLabel="Delete schedule"
  destructive
  busy={mutation.isPending}
  error={mutation.error?.message}
  onConfirm={confirmDelete}
/>
