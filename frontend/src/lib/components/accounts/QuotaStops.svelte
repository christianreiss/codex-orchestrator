<script lang="ts">
  /**
   * Sessions stopped at a provider usage limit (`GET /admin/quota-stops`) that the operator can act
   * on from here: the server lists only stops a resume can continue (a live session with its
   * receiver, or an ended one a resident daemon brings back) and resumes already running. A stop
   * whose agent is gone, or that only a command on the host could resume, is not listed. Nothing
   * to act on: no section at all. Only open stops are listed, the same ones Overview counts; stops a
   * resume is already carrying on heal themselves and are one muted line. "Mark handled" closes a stop.
   */
  import { resolve } from "$app/paths";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { quotaStopsApi, quotaStopsKeys, quotaStopsQuery, type QuotaStop } from "#lib/api/quota-stops.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { ENGINE_META } from "#lib/constants/engines.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import RowActions, { type RowAction } from "#lib/components/data-table/RowActions.svelte";
  import { Section, DataTable, Timestamp } from "#lib/components/page/index.ts";
  import { loadFailure } from "#lib/api/access-denied.ts";
  import { isOpenStop, quotaStopResumePlan, quotaStopSessionText, quotaStopStateText, quotaStopWindowText } from "./quota-stops";

  const canRead = $derived($authStore.can("agent_messaging.read"));
  const canManage = $derived($authStore.can("agent_messaging.manage"));
  const query = quotaStopsQuery(() => canRead);
  const qc = useQueryClient();

  let resuming = $state<QuotaStop | null>(null);
  let dismissing = $state<QuotaStop | null>(null);
  let error = $state<string | null>(null);
  // One request id per opened dialog: a retried click is the same resume, never a second one.
  let requestId = $state("");

  const resume = createMutation(() => ({
    mutationFn: (stop: QuotaStop) => quotaStopsApi.resume(stop.id, { expected_version: stop.version, client_request_id: requestId }),
    onMutate: () => { error = null; },
    onSuccess: (result) => {
      resuming = null;
      toast.success(result.switch_requested ? "Resume armed; the account switch was requested too" : "Resume armed");
    },
    onError: (failure) => { error = failure.message; },
    onSettled: () => { void qc.invalidateQueries({ queryKey: quotaStopsKeys.all() }); },
  }));
  const dismiss = createMutation(() => ({
    mutationFn: (stop: QuotaStop) => quotaStopsApi.dismiss(stop.id, { expected_version: stop.version }),
    onMutate: () => { error = null; },
    onSuccess: () => { dismissing = null; toast.success("Marked handled"); },
    onError: (failure) => { error = failure.message; },
    onSettled: () => { void qc.invalidateQueries({ queryKey: quotaStopsKeys.all() }); },
  }));

  const stops = $derived((query.data?.stops ?? []).filter(isOpenStop));
  // Resumes already running need nothing from the operator, so they are counted, not listed.
  const recovering = $derived((query.data?.stops ?? []).filter((stop) => stop.state === "recovering").length);
  const plan = $derived(resuming ? quotaStopResumePlan(resuming) : null);
  const agentName = (stop: QuotaStop) => stop.agent.launch_name ?? stop.native_session_id.slice(0, 8);
  const openResume = (stop: QuotaStop) => { error = null; requestId = crypto.randomUUID(); resuming = stop; };
  // The row's one action is a visible button (like "Sign in…" on an account); the menu keeps the rest.
  function stopActions(stop: QuotaStop): RowAction[] {
    const live = stop.state === "open";
    return live ? [{ label: "Mark handled", onClick: () => { error = null; dismissing = stop; } }] : [];
  }
  const engineName = (stop: QuotaStop) => (stop.engine in ENGINE_META ? ENGINE_META[stop.engine as keyof typeof ENGINE_META].label : stop.engine);
</script>

<!-- Only something to act on is shown; a load failure still says so, without claiming that any session stopped. -->
{#if canRead && stops.length === 0 && !query.isError && recovering > 0}
  <p class="text-body-sm text-muted-foreground" data-testid="quota-stops-recovering">{recovering === 1 ? "1 stopped session is" : `${recovering} stopped sessions are`} resuming on its own.</p>
{/if}
{#if canRead && (stops.length > 0 || query.isError)}
  {@const unread = query.isError && stops.length === 0}
  <Section
    id="quota-stops"
    title={unread ? "Stopped sessions" : "Sessions stopped at a usage limit"}
    description={unread ? undefined : "The account policy and automatic resume did not continue these. Resume them here, or mark them handled."}
  >
    <DataTable
      reflow
      sticky={false}
      items={stops}
      loading={query.isPending}
      error={loadFailure(query.error, "Could not load stopped sessions")}
      onRetry={() => query.refetch()}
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
        <Table.Head class="w-px"><span class="sr-only">Actions</span></Table.Head>
      {/snippet}
      {#snippet row(stop)}
        <Table.Row>
          <Table.Cell class="min-w-48 max-sm:pr-12">
            <div class="font-medium">{agentName(stop)}</div>
            <div class="text-caption text-muted-foreground">
              <a class="text-primary underline-offset-2 hover:underline" href={resolve(`hosts/${stop.host.id}`)}>{stop.host.fqdn ?? `Host ${stop.host.id}`}</a>{#if stop.username}{" · "}{stop.username}{/if}
            </div>
            {#if stop.cwd}<div class="truncate text-caption text-muted-foreground" title={stop.cwd}>{stop.cwd}</div>{/if}
          </Table.Cell>
          <Table.Cell class="text-body-sm">
            <div>{quotaStopWindowText(stop)}</div>
            <div class="text-caption text-muted-foreground">
              {engineName(stop)} · {stop.account?.label ?? "no account recorded"}{#if stop.reset_at}{" · resets "}<Timestamp value={stop.reset_at} />{/if}
            </div>
          </Table.Cell>
          <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><span class="sm:hidden">Stopped:&nbsp;</span><Timestamp value={stop.stopped_at} /></Table.Cell>
          <Table.Cell class="text-body-sm">
            {quotaStopSessionText(stop) || quotaStopStateText(stop)}
            {#if stop.state === "open" && stop.last_error}<div class="text-caption text-warning">{quotaStopStateText(stop)}</div>{/if}
            {#if stop.resolved_at && !isOpenStop(stop) && stop.state !== "recovering"}<div class="text-caption text-muted-foreground"><Timestamp value={stop.resolved_at} /></div>{/if}
          </Table.Cell>
          <Table.Cell class="w-px whitespace-nowrap text-right max-sm:absolute max-sm:right-1 max-sm:top-1 max-sm:w-auto">
            {#if canManage}
              <div class="flex items-center justify-end gap-1">
                {#if isOpenStop(stop)}
                  <Button size="sm" variant="outline" class="h-8" aria-label={`Resume ${agentName(stop)}`} onclick={() => openResume(stop)}>Resume…</Button>
                {/if}
                {#if stopActions(stop).length}<RowActions actions={stopActions(stop)} label={`Actions for ${agentName(stop)}`} />{/if}
              </div>
            {/if}
          </Table.Cell>
        </Table.Row>
      {/snippet}
    </DataTable>
    {#if recovering > 0}
      <p class="mt-2 text-body-sm text-muted-foreground" data-testid="quota-stops-recovering">{recovering === 1 ? "1 more stopped session is" : `${recovering} more stopped sessions are`} resuming on its own.</p>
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
  busy={resume.isPending}
  {error}
  onConfirm={() => { if (resuming && plan?.remote) resume.mutate(resuming); }}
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
  busy={dismiss.isPending}
  {error}
  onConfirm={() => { if (dismissing) dismiss.mutate(dismissing); }}
  onClose={() => (dismissing = null)}
/>
