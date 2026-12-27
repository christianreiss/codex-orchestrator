<script lang="ts">
  /** One report, made for reading: where it stands, what is wrong, how it ended, what happened since. What to do next stays in reach at the bottom (`ReportSteps`). */
  import { createQuery } from "@tanstack/svelte-query";
  import { MoreOptions, StateBlock, StatusDot } from "#lib/components/page/index.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import MarkdownBody from "#lib/components/portal/MarkdownBody.svelte";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { feedbackApi, feedbackKeys } from "#lib/api/feedback.ts";
  import { buildHostLabelMap, hostsForLogsQuery } from "#lib/api/logs.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import FeedbackReview from "./FeedbackReview.svelte";
  import ReportSteps from "./ReportSteps.svelte";
  import { STATUS_LABEL, actorLabel, eventLine, humanize, reportFields, sentence, type ActorNames } from "./report-model";

  type Props = { id: string; canManage: boolean; onDeleted: () => void; /** A next step holds words nobody saved yet. */ dirty?: boolean };
  let { id, canManage, onDeleted, dirty = $bindable(false) }: Props = $props();

  const detailQuery = createQuery(() => ({ queryKey: feedbackKeys.detail(id), queryFn: () => feedbackApi.get(id), enabled: Boolean(id) }));
  const hosts = createQuery(() => ({ ...hostsForLogsQuery(), enabled: $authStore.can("hosts.read") }));
  const hostNames = $derived(buildHostLabelMap(hosts.data ?? []));
  const names = $derived<ActorNames>({ host: (host) => hostNames.get(host), me: $authStore.user?.id });
  const item = $derived(detailQuery.data?.feedback);
  const fields = $derived(reportFields(item?.report));
  const events = $derived((detailQuery.data?.events ?? []).map((event) => ({ ...event, line: eventLine(event) })));
  const routine = $derived(events.filter((event) => event.line.routine).length);
  let showRoutine = $state(false);
  const outcome = $derived([["Reason", item?.result?.reason], ["Resolution", item?.result?.resolution], ["Fix", item?.result?.fix_ref], ["Verified by", item?.result?.verification]].filter((entry): entry is [string, string] => Boolean(entry[1])));
</script>

{#if detailQuery.isError && !item}
  <StateBlock state="error" cause={detailQuery.error} message="Could not load this report" onRetry={() => void detailQuery.refetch()} />
{:else if !item}
  <StateBlock state="loading" message="Loading report" rows={5} />
{:else}
  <div class="flex min-h-full flex-col gap-6">
    {#if detailQuery.isError}<StateBlock state="stale" message="Could not refresh this report." onRetry={() => void detailQuery.refetch()} />{/if}
    <div class="flex items-start justify-between gap-3">
      <div class="min-w-0 space-y-1 text-body-sm text-muted-foreground">
        <p>
          <span class="inline-flex items-center gap-2 text-body font-medium text-foreground"><StatusDot state={item.status === "blocked" ? "attention" : item.status === "in_progress" ? "working" : item.status === "open" ? "waiting" : "on"} />{STATUS_LABEL[item.status]}</span>
          {#if item.priority === "critical"}· <span class="font-medium text-destructive">Critical</span>{:else if item.priority === "high"}· <span class="font-medium text-foreground">High priority</span>{/if}
          · {sentence(item.type)} · <span class="[overflow-wrap:anywhere]">{item.component}</span>
        </p>
        <p>Reported <Timestamp value={item.created_at} /> by <span title={item.source.agent_uuid ? String(item.source.agent_uuid) : undefined}>{actorLabel(item.source, names)}</span></p>
        {#if item.claim_owner}<p>{actorLabel(item.claim_owner, names)} works on it{#if item.claim_expires_at}{" "}until <Timestamp value={item.claim_expires_at} absolute />{/if}</p>{/if}
        {#if item.duplicate_of}<p>Duplicate of <span class="break-all font-mono">{item.duplicate_of}</span></p>{/if}
      </div>
      <CopyButton value={item.id} variant="ghost" size="icon" class="-mt-1 h-8 w-8 shrink-0" aria-label="Copy report ID" title={item.id} toastMessage="Report ID copied" />
    </div>

    <section aria-label="Report" class="space-y-4">
      {#each fields as field (field.key)}
        <div class="space-y-1">
          {#if field.label}<h3 class="section-label">{field.label}</h3>{/if}
          <MarkdownBody text={field.text} />
        </div>
      {:else}<p class="text-body text-muted-foreground">No more details were given.</p>{/each}
    </section>

    {#if outcome.length || item.deployment !== "unknown"}
      <section aria-label="Outcome" class="space-y-3 rounded-xl bg-muted px-4 py-3">
        {#each outcome as [label, text] (label)}
          <div class="space-y-0.5"><h3 class="section-label">{label}</h3><p class="whitespace-pre-wrap break-words text-body">{text}</p></div>
        {/each}
        {#if item.deployment !== "unknown"}<p class="break-words text-body">Deployment: {humanize(item.deployment)}{item.deployment_ref ? ` · ${item.deployment_ref}` : ""}</p>{/if}
      </section>
    {/if}

    <FeedbackReview {item} {canManage} />

    <section aria-label="History" class="space-y-3">
      <h3 class="section-label">History</h3>
      <ol class="space-y-3">
        {#each events as event (event.id)}
          {#if !event.line.routine || showRoutine}
            <li class="text-body">
              <p class="text-body-sm text-muted-foreground"><span class="font-medium text-foreground">{actorLabel(event.actor, names)}</span> {event.line.text} · <Timestamp value={event.created_at} /></p>
              {#if event.line.body}<p class="mt-1 whitespace-pre-wrap break-words">{event.line.body}</p>{/if}
            </li>
          {/if}
        {/each}
      </ol>
      {#if routine && !showRoutine}<button type="button" class="link text-body-sm" onclick={() => (showRoutine = true)}>Show {routine} claim {routine === 1 ? "renewal" : "renewals"}</button>{/if}
      <MoreOptions label="Raw history"><pre class="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted px-3 py-2 font-mono text-caption">{JSON.stringify(detailQuery.data?.events ?? [], null, 2)}</pre></MoreOptions>
    </section>

    {#if canManage}<ReportSteps {item} {onDeleted} bind:dirty />{/if}
  </div>
{/if}
