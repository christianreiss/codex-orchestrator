<script lang="ts">
  /**
   * Sessions stopped at a provider usage limit (`GET /admin/quota-stops`): what the automatic
   * recovery (account policy, quota policy auto-resume) left to the operator. Each open stop can
   * be resumed once, from here when the server can (a live Claude session, or a resident daemon
   * for an ended one), otherwise by the command shown for its host. "Mark handled" closes it.
   */
  import { base } from "$app/paths";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { quotaStopsApi, quotaStopsKeys, quotaStopsQuery, type QuotaStop } from "$lib/api/quota-stops";
  import { authStore } from "$lib/stores/auth";
  import * as Table from "$lib/components/ui/table";
  import { Badge } from "$lib/components/ui/badge";
  import ConfirmDialog from "$lib/components/ui/confirm-dialog.svelte";
  import { CopyButton } from "$lib/components/ui/copy-button";
  import RowActions, { type RowAction } from "$lib/components/data-table/RowActions.svelte";
  import { Section, DataTable, Timestamp } from "$lib/components/page";
  import { isOpenStop, quotaStopResumePlan, quotaStopStateText, quotaStopWindowText } from "./quota-stops";

  const canRead = $derived($authStore.can("agent_messaging.read"));
  const canManage = $derived($authStore.can("agent_messaging.manage"));
  const query = quotaStopsQuery(() => canRead);
  const qc = useQueryClient();

  let resuming = $state<QuotaStop | null>(null);
  let dismissing = $state<QuotaStop | null>(null);
  let error = $state<string | null>(null);
  // One request id per opened dialog: a retried click is the same resume, never a second one.
  let requestId = $state("");

  const resume = createMutation({
    mutationFn: (stop: QuotaStop) => quotaStopsApi.resume(stop.id, { expected_version: stop.version, client_request_id: requestId }),
    onMutate: () => { error = null; },
    onSuccess: (result) => {
      resuming = null;
      toast.success(result.switch_requested ? "Resume armed; the account switch was requested too" : "Resume armed");
    },
    onError: (failure) => { error = failure.message; },
    onSettled: () => { void qc.invalidateQueries({ queryKey: quotaStopsKeys.all() }); },
  });
  const dismiss = createMutation({
    mutationFn: (stop: QuotaStop) => quotaStopsApi.dismiss(stop.id, { expected_version: stop.version }),
    onMutate: () => { error = null; },
    onSuccess: () => { dismissing = null; toast.success("Marked handled"); },
    onError: (failure) => { error = failure.message; },
    onSettled: () => { void qc.invalidateQueries({ queryKey: quotaStopsKeys.all() }); },
  });

  const stops = $derived($query.data?.stops ?? []);
  const openCount = $derived(stops.filter(isOpenStop).length);
  const plan = $derived(resuming ? quotaStopResumePlan(resuming) : null);
  const agentName = (stop: QuotaStop) => stop.agent.launch_name ?? stop.native_session_id.slice(0, 8);
  function stopActions(stop: QuotaStop): RowAction[] {
    const live = stop.state === "open" || stop.state === "recovering";
    return [
      ...(isOpenStop(stop) ? [{ label: stop.resume?.mode === "manual" ? "Show resume command…" : "Resume…", onClick: () => { error = null; requestId = crypto.randomUUID(); resuming = stop; } }] : []),
      ...(live ? [{ label: "Mark handled", onClick: () => { error = null; dismissing = stop; } }] : []),
    ];
  }
</script>

{#if canRead}
  <Section
    id="quota-stops"
    title="Sessions stopped at a usage limit"
    description="Turns the provider ended at a usage limit. The account policy and automatic resume handle most; a stop they leave waits here."
  >
    {#snippet actions()}
      {#if openCount > 0}<Badge variant="warning">{openCount} waiting</Badge>{/if}
    {/snippet}
    {#if $query.data && stops.length === 0}
      <!-- Nothing to act on: one line, not an empty table. -->
      <p class="text-body-sm text-muted-foreground" data-testid="quota-stops-empty">None right now. A session appears here when a turn fails at a provider usage limit.</p>
    {:else}
    <DataTable
      reflow
      items={stops}
      loading={$query.isPending}
      error={$query.error ?? null}
      onRetry={() => $query.refetch()}
      key={(stop) => stop.id}
      emptyTitle="No stopped sessions"
      emptyDescription="A session appears here when a turn fails at a provider usage limit."
      caption="Sessions stopped at a usage limit"
    >
      {#snippet head()}
        <Table.Head>Agent</Table.Head>
        <Table.Head>Limit</Table.Head>
        <Table.Head>Stopped</Table.Head>
        <Table.Head>State</Table.Head>
        <Table.Head class="w-10"><span class="sr-only">Actions</span></Table.Head>
      {/snippet}
      {#snippet row(stop)}
        <Table.Row>
          <Table.Cell class="min-w-48 max-sm:pr-12">
            <div class="font-medium">{agentName(stop)}</div>
            <div class="text-caption text-muted-foreground">
              <a class="text-primary underline-offset-2 hover:underline" href={`${base}/hosts/${stop.host.id}`}>{stop.host.fqdn ?? `Host ${stop.host.id}`}</a>{#if stop.username}{" · "}{stop.username}{/if}
            </div>
            {#if stop.cwd}<div class="truncate text-caption text-muted-foreground" title={stop.cwd}>{stop.cwd}</div>{/if}
          </Table.Cell>
          <Table.Cell class="text-body-sm">
            <div>{quotaStopWindowText(stop)}</div>
            <div class="text-caption text-muted-foreground">
              {stop.account?.label ?? "No account recorded"}{#if stop.reset_at}{" · resets "}<Timestamp value={stop.reset_at} />{/if}
            </div>
          </Table.Cell>
          <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><span class="sm:hidden">Stopped:&nbsp;</span><Timestamp value={stop.stopped_at} /></Table.Cell>
          <Table.Cell class="text-body-sm">
            {quotaStopStateText(stop)}
            {#if stop.resolved_at && !isOpenStop(stop) && stop.state !== "recovering"}<div class="text-caption text-muted-foreground"><Timestamp value={stop.resolved_at} /></div>{/if}
          </Table.Cell>
          <Table.Cell class="w-10 text-right max-sm:absolute max-sm:right-1 max-sm:top-1 max-sm:w-auto">
            {#if canManage && stopActions(stop).length}<RowActions actions={stopActions(stop)} label={`Actions for ${agentName(stop)}`} />{/if}
          </Table.Cell>
        </Table.Row>
      {/snippet}
    </DataTable>
    {/if}
  </Section>
{/if}

<ConfirmDialog
  open={resuming !== null}
  size="md"
  title={resuming ? `Resume ${agentName(resuming)}?` : "Resume session?"}
  description={plan?.text}
  confirmLabel="Resume session"
  confirmDisabled={!plan?.remote}
  busy={$resume.isPending}
  {error}
  onConfirm={() => { if (resuming && plan?.remote) $resume.mutate(resuming); }}
  onClose={() => (resuming = null)}
>
  {#if resuming?.resume}
    <div class="grid gap-1.5">
      <span class="text-body-sm font-medium">{plan?.remote ? "Or resume it by hand on the host" : "Command"}</span>
      <div class="flex items-center gap-2">
        <code class="min-w-0 flex-1 truncate rounded-md bg-muted px-2 py-1 font-mono text-body-sm">{resuming.resume.command}</code>
        <CopyButton value={resuming.resume.command} label="Copy" size="sm" toastMessage="Command copied" />
      </div>
      <p class="text-caption text-muted-foreground">
        On {resuming.host.fqdn ?? `host ${resuming.host.id}`}{#if resuming.username}{" as "}{resuming.username}{/if}{#if resuming.cwd}{" in "}{resuming.cwd}{/if}.
      </p>
    </div>
  {/if}
</ConfirmDialog>

<ConfirmDialog
  open={dismissing !== null}
  title={dismissing ? `Mark ${agentName(dismissing)} handled?` : "Mark handled?"}
  description="The stop leaves the list of things waiting on you. A resume you started for it from here is ended; a message already handed to the session is not taken back."
  confirmLabel="Mark handled"
  busy={$dismiss.isPending}
  {error}
  onConfirm={() => { if (dismissing) $dismiss.mutate(dismissing); }}
  onClose={() => (dismissing = null)}
/>
