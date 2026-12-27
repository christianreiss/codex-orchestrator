<script lang="ts">
  /** The GitHub side of a report: whether the check found it new, where it was published, and the button that checks it again. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Fact, Facts, MoreOptions } from "#lib/components/page/index.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { feedbackApi, feedbackKeys, type FeedbackItem } from "#lib/api/feedback.ts";
  import { CHECK_LABEL, PUBLICATION_LABEL, VERSION_LABEL } from "./report-model";
  let { item, canManage }: { item: FeedbackItem; canManage: boolean } = $props();
  const client = useQueryClient();
  const configuration = createQuery(() => ({ queryKey: feedbackKeys.configuration, queryFn: feedbackApi.configuration }));
  const mutation = createMutation(() => ({ mutationFn: () => feedbackApi.recheck(item.id, item.version),
    onSuccess: () => { void client.invalidateQueries({ queryKey: feedbackKeys.all }); } }));
  const check = $derived(item.pipeline);
  // The server checks against GitHub only while reports go there.
  const inboxOnly = $derived(configuration.data?.mode === "source_developer");
</script>

{#snippet again(label: string)}
  <Button variant="outline" size="sm" disabled={mutation.isPending} onclick={() => mutation.mutate()}>{mutation.isPending ? "Queuing…" : label}</Button>
{/snippet}

{#if check || (configuration.data?.mode === "user" && canManage)}
  <section aria-label="GitHub review" class="space-y-2">
    <h3 class="section-label">GitHub</h3>
    {#if check}
      <p class="text-body"><span class="font-medium">{PUBLICATION_LABEL[check.delivery_state] ?? check.delivery_state}</span><span class="text-muted-foreground">{" · "}Reported version: {VERSION_LABEL[check.version_state] ?? check.version_state}{" · "}Check result: {CHECK_LABEL[check.review_state] ?? check.review_state}</span></p>
      {#if check.reason}<p class="whitespace-pre-wrap break-words text-body-sm text-muted-foreground">{check.reason}</p>{/if}
      {#if check.github_url}<p><a class="link break-all text-body-sm" href={check.github_url} target="_blank" rel="noreferrer">{check.delivery_state === "sent" ? "Confirmed publication" : "Related issue"}{check.github_issue_number ? ` #${check.github_issue_number}` : ""}</a></p>{/if}
      <MoreOptions label="Evidence">
        <Facts label="Check evidence">
          <Fact label="Reported build" value={check.created_commit ?? "Unknown"} mono />
          <Fact label="Checked build" value={check.tested_commit ?? "Not checked"} mono />
          <Fact label="Upstream main" value={check.upstream_commit ?? "Not checked"} mono />
          {#if check.checked_at}<Fact label="Reviewed"><Timestamp value={check.checked_at} /></Fact>{/if}
          {#if check.retest}<Fact label="API retest">{check.retest.passed ? "Passed" : "Failed"} · <Timestamp value={check.retest.at} /></Fact>{/if}
          {#if check.next_attempt_at}<Fact label="Next check"><Timestamp value={check.next_attempt_at} /></Fact>{/if}
          {#each check.evidence_urls as url (url)}<Fact label="Source"><a class="link break-all" href={url} target="_blank" rel="noreferrer">{url}</a></Fact>{/each}
        </Facts>
      </MoreOptions>
      {#if canManage && !inboxOnly && check.delivery_state !== "sent"}{@render again("Check again")}{/if}
    {:else}
      <p class="text-body text-muted-foreground">Only kept here so far.</p>
      {@render again("Queue GitHub check")}
    {/if}
    {#if mutation.isError}<p role="alert" class="text-body-sm text-destructive">{mutation.error.message}</p>{/if}
    {#if mutation.isSuccess}<p role="status" class="text-body-sm text-muted-foreground">Check queued.</p>{/if}
  </section>
{/if}
