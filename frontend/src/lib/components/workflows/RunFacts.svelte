<script lang="ts">
  /** Beside a run: who is in charge, from which workflow, when; who else takes part; ids for looking up. */
  import { resolve } from "$app/paths";
  import type { WorkflowRun } from "#lib/api/workflows.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { Fact, Facts, MoreOptions, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { LONE_LINK, canceledBeforeExecution, formatDuration, memberOf, safeWorkflowUrl, statusLabel } from "./helpers";
  let { run }: { run: WorkflowRun } = $props();
  const coordinator = $derived(run.coordinator ? memberOf(run, run.coordinator.address_id) : null);
  const others = $derived(run.members.filter((member) => member.address_id !== run.coordinator?.address_id));
  // Working time only: the wait for the evaluation is not part of it.
  const took = $derived(run.started_at && run.finished_at ? formatDuration((Date.parse(run.finished_at) - Date.parse(run.started_at)) / 1000) : null);
  const url = $derived(safeWorkflowUrl(run.report_url));
  const COPY = "-my-1.5 h-7 w-7 shrink-0 pointer-coarse:-my-3 opacity-0 focus-visible:opacity-100 group-hover/id:opacity-100 pointer-coarse:opacity-100";
</script>

{#snippet agent(member: { name: string; engine?: string; host?: string }, note = "")}
  <span class="flex min-w-0 items-center gap-2 font-medium">{#if member.engine}<EngineMark engine={member.engine} labelled />{/if}<span class="min-w-0 self-baseline break-words">{member.name}</span></span>
  <span class="block break-words text-body-sm text-muted-foreground">{[member.host ?? "Host not recorded", note].filter(Boolean).join(", ")}</span>
{/snippet}

<Facts label="Run facts" class="[--fact-label:6.5rem]">
  <Fact label="Coordinator">
    {#if coordinator}
      {@render agent(coordinator)}
      {#if typeof run.coordinator_connected === "boolean" && run.status !== "completed"}<span class="flex items-center gap-1.5 text-body-sm text-muted-foreground"><StatusDot state={run.coordinator_connected ? "on" : "off"} />{run.coordinator_connected ? "Connected" : "Not connected"}</span>{/if}
    {:else}{run.status === "completed" ? "None" : "Nobody yet"}{/if}
  </Fact>
  <Fact label="Workflow"><a class={LONE_LINK} href={resolve(`workflows/definitions/${encodeURIComponent(run.workflow_slug ?? run.workflow_id)}?version=${run.workflow_version}`)}>{run.document?.title ?? run.workflow_title ?? run.workflow_slug ?? "Workflow"}</a> <span class="block text-body-sm text-muted-foreground">Version {run.workflow_version}</span></Fact>
  {#if run.started_at}<Fact label="Started"><Timestamp value={run.started_at} live /></Fact>{:else}<Fact label="Prepared"><Timestamp value={run.created_at} /></Fact>{/if}
  {#if took}<Fact label="Took">{took}</Fact>{/if}
  {#if run.completed_at && !canceledBeforeExecution(run)}<Fact label="Evaluated"><Timestamp value={run.completed_at} /></Fact>{/if}
</Facts>
{#if others.length || run.invitations.length}
  <section aria-labelledby="run-participants">
    <h2 id="run-participants" class="mb-1 text-h3">Also taking part</h2>
    <ul class="divide-y text-body" aria-label="Participants">
      {#each others as member (member.address_id)}<li class="py-2">{@render agent(memberOf(run, member.address_id), member.status === "active" ? "" : statusLabel(member.status).toLowerCase())}</li>{/each}
      {#each run.invitations as invitation, i (invitation.invitation_id ?? invitation.id ?? i)}
        <li class="py-2">
          <span class="block break-words font-medium">{invitation.name ?? invitation.target_address_id}</span>
          <span class="block text-body-sm text-muted-foreground">{invitation.status === "pending" ? "Invited" : statusLabel(invitation.status)}{#if invitation.expires_at}, expires <Timestamp value={invitation.expires_at} />{/if}</span>
          {#if invitation.reason}<span class="block text-body-sm text-muted-foreground">{invitation.reason}</span>{/if}
        </li>
      {/each}
    </ul>
  </section>
{/if}
<MoreOptions label="Technical details">
  <Facts label="Identity">
    <Fact label="Run"><span class="group/id flex items-start gap-1"><span class="min-w-0 break-all font-mono text-body-sm">{run.run_id}</span><CopyButton value={run.run_id} variant="ghost" size="icon" aria-label="Copy run id" toastMessage="Run id copied" class={COPY} /></span></Fact>
    <Fact label="Report">{#if url}<a class="{LONE_LINK} break-all text-body-sm" href={url}>{run.report_url}</a>{:else}<span class="break-all font-mono text-body-sm">{run.report_url}</span>{/if}</Fact>
    {#each run.members as member (member.address_id)}<Fact label={memberOf(run, member.address_id).name}>Session binding {member.binding_generation ?? "not recorded"}</Fact>{/each}
  </Facts>
  {#if run.communication && !$authStore.can("agent_messaging.reveal_content")}<p class="text-body-sm text-muted-foreground">Reading the run's group needs agent_messaging.reveal_content.</p>{/if}
</MoreOptions>
