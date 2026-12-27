<script lang="ts">
  /** Beside a plan: who is in charge, where it belongs, when and on what it started; what only a lookup needs is folded. */
  import { resolve } from "$app/paths";
  import type { PlanDetail } from "#lib/api/plans.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { Fact, Facts, MoreOptions, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import HostName from "#lib/components/page/HostName.svelte";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { LONE_LINK } from "#lib/components/workflows/helpers.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { shortSha, type PlanAgent } from "./plan-model.ts";

  let { plan, agentOf, hostName }: { plan: PlanDetail; agentOf: (addressId: string) => PlanAgent; hostName: (id: number | null) => string | null } = $props();
  const live = $derived(plan.plan.state !== "completed");
  const coordinator = $derived(plan.coordinator);
  const agent = $derived(coordinator ? agentOf(coordinator.address_id) : null);
  const assigned = $derived(live && coordinator?.assignment?.address_id && coordinator.assignment.address_id !== coordinator.address_id ? agentOf(coordinator.assignment.address_id) : null);
  const project = $derived(plan.base.project?.slug);
  const COPY = "-my-1.5 h-7 w-7 shrink-0 pointer-coarse:-my-3 opacity-0 focus-visible:opacity-100 group-hover/id:opacity-100 pointer-coarse:opacity-100";
</script>

{#snippet copied(value: string, label: string, text = value)}
  <span class="group/id flex items-start gap-1"><span class="min-w-0 break-all font-mono text-body-sm" title={text === value ? undefined : value}>{text}</span><CopyButton {value} variant="ghost" size="icon" aria-label={label} class={COPY} /></span>
{/snippet}

<Facts label="Plan facts" class="[--fact-label:6.5rem]">
  <Fact label="Coordinator">
    {#if coordinator && agent}
      <span class="flex min-w-0 items-center gap-2 font-medium">{#if agent.engine}<EngineMark engine={agent.engine} labelled />{/if}<span class="min-w-0 self-baseline break-words">{agent.name}</span></span>
      {#if agent.host}<span class="block break-words text-body-sm text-muted-foreground">{agent.host}</span>{/if}
      {#if live}<span class="flex items-center gap-1.5 text-body-sm text-muted-foreground"><StatusDot state={coordinator.connected ? "on" : "off"} />{coordinator.connected ? "Connected" : "Not connected"}</span>{/if}
    {:else}{live ? "Nobody yet" : "None"}{/if}
    {#if assigned}<span class="block text-body-sm text-muted-foreground">{assigned.name} was assigned and takes over next.</span>{/if}
  </Fact>
  {#if project}<Fact label="Project">{#if $authStore.can("projects.read")}<a class={LONE_LINK} href={resolve(`projects/${encodeURIComponent(project)}`)}>{project}</a>{:else}{project}{/if}</Fact>{/if}
  <Fact label="Asked by">{plan.base.requester?.display ?? plan.base.requester?.id ?? "Unknown"}</Fact>
  <Fact label="Created"><Timestamp value={plan.plan.created_at} /></Fact>
  {#if plan.plan.completed_at}<Fact label="Finished"><Timestamp value={plan.plan.completed_at} /></Fact>{/if}
  {#if plan.base.host_ids.length}<Fact label={plan.base.host_ids.length === 1 ? "Host" : "Hosts"}>{#each plan.base.host_ids as id (id)}{@const name = hostName(id)}<span class="block">{#if name}<HostName {name} />{:else}Host {id}{/if}</span>{/each}</Fact>{/if}
</Facts>
<MoreOptions label="Technical details">
  <Facts label="Technical details" class="[--fact-label:6.5rem]">
    {#if plan.base.repo?.origin}<Fact label="Repository">{@render copied(plan.base.repo.origin, "Copy the repository")}{#if plan.base.repo.target_branch}<span class="block text-body-sm text-muted-foreground">Branch {plan.base.repo.target_branch}</span>{/if}</Fact>{/if}
    {#if plan.start?.sha}<Fact label="Started from">{@render copied(plan.start.sha, "Copy the start commit", shortSha(plan.start.sha))}{#if plan.start.version}<span class="block text-body-sm text-muted-foreground">Version {plan.start.version}</span>{/if}{#if plan.start.observed_at}<Timestamp value={plan.start.observed_at} class="block text-body-sm text-muted-foreground" />{/if}</Fact>{/if}
    {#if plan.start?.known_problems?.length}<Fact label="Known then"><ul class="space-y-1 text-body-sm">{#each plan.start.known_problems as problem (problem)}<li>{problem}</li>{/each}</ul></Fact>{/if}
    <Fact label="Slug">{@render copied(plan.plan.slug, "Copy the slug")}</Fact>
    <Fact label="Plan id">{@render copied(plan.plan.id, "Copy the plan id", plan.plan.id.slice(0, 8))}</Fact>
    <Fact label="Revision" value={plan.plan.revision} />
  </Facts>
</MoreOptions>
