<script lang="ts">
  /**
   * Something agents follow, in a side sheet: who follows it and, for a group or the server's own updates, a
   * message to all of them. Who follows is each agent's own choice; the console only shows it.
   */
  import { createQuery } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { resolve } from "$app/paths";
  import { agentGroupOptions, agentPublishMutation, MAX_PUBLICATION_CONTENT_BYTES } from "#lib/api/agentGroups.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { MoreOptions, ReadOnly, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { plural } from "#lib/verdict/verdict.ts";
  import { skippedWords, type Audience, type Follower } from "./messaging-words";
  import type { Publications } from "./publication.svelte";

  type Props = {
    /** A group's short name or a topic; empty while nothing is open. */
    id: string;
    /** Missing while the lists load. */
    audiences: readonly Audience[] | undefined;
    enabled: boolean;
    publications: Publications;
    nameOf: (addressId: string) => string;
    maxBytes?: number;
    groupsError: Error | null;
    onRetryGroups: () => void;
    onClose: () => void;
  };
  let { id, audiences, enabled, publications, nameOf, maxBytes = MAX_PUBLICATION_CONTENT_BYTES, groupsError, onRetryGroups, onClose }: Props = $props();
  const uid = $props.id();
  const canManage = $derived($authStore.can("agent_messaging.manage"));
  const canWrite = $derived($authStore.can("agent_portal.read") && $authStore.can("agent_portal.manage"));

  // A closing sheet keeps its content until it has left.
  let shown = $state("");
  $effect.pre(() => { if (id) shown = id; });
  // A link may name a group the lists do not hold.
  const audience = $derived(audiences?.find((item) => item.id === shown));
  const isGroup = $derived(shown !== "" && !shown.includes(":"));
  const detail = createQuery(() => ({ ...agentGroupOptions(isGroup ? shown : ""), enabled: isGroup && id !== "" }));
  const group = $derived(isGroup ? (detail.data?.group ?? audience?.group) : null);
  const managed = $derived(!!(group?.workflow_managed || group?.workflow_run_id));
  const everyone = $derived(group?.builtin === "all");
  const name = $derived(group?.title ?? audience?.name ?? shown);
  const followers = $derived<Follower[]>(isGroup ? (detail.data?.members ?? []).map((member) => ({ id: member.address_id, name: nameOf(member.address_id), engine: member.engine, since: member.joined_at })) : (audience?.followers ?? []));

  const topic = $derived(isGroup ? `group:${shown}` : shown);
  const composes = $derived(canManage && !managed && audience?.kind !== "agent" && shown !== "");
  $effect.pre(() => { if (composes) publications.open(topic); });
  const draft = $derived(composes ? publications.of(topic) : undefined);
  const tooLong = $derived((draft?.bytes ?? 0) > maxBytes);
  // Without the current followers nobody knows whom a message would reach.
  const unknown = $derived(isGroup && (!detail.data || detail.data.group.slug !== shown || detail.isError || !!groupsError));
  const publish = agentPublishMutation();
  const LATER = "After the current turn";
  const NOW = "During the current turn";

  async function send(event: SubmitEvent) {
    event.preventDefault();
    const message = draft;
    if (!message || !enabled || unknown || !message.text || tooLong || publish.isPending) return;
    const request = message.request();
    try {
      const receipt = await publish.mutateAsync(request);
      message.sent(request, receipt);
      toast.success(`Queued for ${plural(receipt.recipient_count, "agent", "agents")}`);
    } catch (error) {
      message.error = error instanceof Error ? error.message : "It could not be published";
    }
  }
</script>

<Sheet.Root open={id !== ""} onOpenChange={(next) => { if (!next) onClose(); }}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-6 sm:max-w-xl" focusSelf>
    <Sheet.Header>
      <Sheet.Title class="[overflow-wrap:anywhere]">{name}</Sheet.Title>
      <Sheet.Description>{group?.description ?? audience?.about ?? (isGroup ? "A group agents can follow" : "")}{#if isGroup}<span class="block font-mono text-body-sm">{topic}</span>{/if}</Sheet.Description>
    </Sheet.Header>

    {#if managed}
      <p class="text-body-sm text-muted-foreground">A workflow run decides who is in it{group?.status === "closed" ? "; the run is closed and its history is kept" : ""}. {#if group?.workflow_run_id}<a class="link" href={resolve(`workflows/runs/${encodeURIComponent(group.workflow_run_id)}`)}>Open the run</a>{/if}</p>
    {/if}
    {#if isGroup && groupsError}<StateBlock state="error" cause={groupsError} message={`Could not load the groups: ${groupsError.message}`} onRetry={onRetryGroups} retryLabel="Retry groups" />{/if}

    <section aria-labelledby="{uid}-followers">
      <h3 id="{uid}-followers" class="section-label mb-1">Followers</h3>
      {#if isGroup && detail.isError}
        <StateBlock state="error" cause={detail.error} message={`Could not load the followers: ${detail.error.message}`} onRetry={() => void detail.refetch()} retryLabel="Retry followers" />
      {:else if isGroup && detail.isPending}
        <StateBlock state="loading" rows={2} message="Loading followers" />
      {:else if everyone}
        <p class="text-body-sm text-muted-foreground">Every agent belongs to it. A message goes to those online now, and nobody has to reply.</p>
      {:else}
        <ul class="divide-y">
          {#each followers as follower (follower.id)}
            <li class="flex items-center gap-2 py-2 text-body"><EngineMark engine={follower.engine} labelled class="h-3.5 w-3.5" /><span class="min-w-0 flex-1 truncate" title={follower.name}>{follower.name}</span><span class="shrink-0 text-body-sm text-muted-foreground">since <Timestamp value={follower.since} /></span></li>
          {:else}<li class="py-2 text-body-sm text-muted-foreground">{managed ? "Nobody is in it now." : "Nobody follows it yet; only the agents themselves can."}</li>{/each}
        </ul>
      {/if}
    </section>

    {#if audience?.kind === "agent" && canWrite}<p class="text-body-sm text-muted-foreground">To write to this agent yourself, <a class="link" href={resolve("agents")}>open Agents</a>.</p>{/if}

    {#if draft}
      <form id="{uid}-publish" class="space-y-4" aria-label="Publish" onsubmit={send}>
        {#if draft.receipt}
          {@const receipt = draft.receipt}
          <div class="space-y-1 rounded-xl bg-secondary px-4 py-3" role="status" aria-label="Publication receipt">
            <p class="flex items-center gap-1 text-body font-medium"><span class="min-w-0 flex-1">Queued for {plural(receipt.recipient_count, "agent", "agents")}{receipt.created ? "" : ", it was already published"}</span><CopyButton value={receipt.publication_id} variant="ghost" size="icon-sm" class="-my-1.5" aria-label="Copy publication id" toastMessage="Publication id copied" /></p>
            <p class="text-body-sm text-muted-foreground">Arrives {(receipt.requested_delivery_timing ?? receipt.delivery_timing) === "immediate" ? "during" : "after"} the current turn. Queued is not yet delivered.</p>
            <MoreOptions label="Who gets it" summary={receipt.skipped.length ? `${receipt.skipped.length} left out` : undefined}>
              <ul class="space-y-1 text-body-sm">
                {#each receipt.deliveries as delivery (delivery.address_id)}<li><span class="font-medium">{nameOf(delivery.address_id)}</span> <span class="text-muted-foreground">queued{delivery.timing_fallback_reason === "receiver_capability_missing" ? ", waits for a receiver update" : ""}</span> <span class="block break-all font-mono text-caption text-muted-foreground">{delivery.message_id}</span></li>{/each}
                {#each receipt.skipped as skipped (skipped.address_id)}<li><span class="font-medium">{nameOf(skipped.address_id)}</span> <span class="text-muted-foreground">left out: {skippedWords(skipped.reason)}</span></li>{/each}
              </ul>
            </MoreOptions>
          </div>
        {/if}
        <FormField id="{uid}-text" label="Message to the followers" error={tooLong ? `Too long: ${draft.bytes.toLocaleString("en")} of ${maxBytes.toLocaleString("en")} bytes` : undefined}>
          {#snippet children({ describedBy, invalid })}<Textarea id="{uid}-text" bind:value={draft.content} rows={4} aria-describedby={describedBy} aria-invalid={invalid} />{/snippet}
        </FormField>
        <MoreOptions summary={draft.timing === "immediate" ? "arrives during the current turn" : "arrives after the current turn"}>
          <FormField id="{uid}-timing" label="Arrives" hint={draft.timing === "immediate" ? "Shown while the agent works; one at a time, more wait" : "Waits until the agent has finished its turn"}>
            {#snippet children({ describedBy })}<SimpleSelect id="{uid}-timing" aria-label="Arrives" aria-describedby={describedBy} disabled={publish.isPending} options={[{ value: "after_turn", label: LATER }, { value: "immediate", label: NOW }]} value={draft.timing} onValueChange={(value) => (draft.timing = value === "immediate" ? "immediate" : "after_turn")} />{/snippet}
          </FormField>
        </MoreOptions>
        {#if draft.error}<p role="alert" class="text-body-sm text-destructive">{draft.error}{#if draft.isRetry}<span class="block text-muted-foreground">Trying the unchanged message again cannot publish it twice.</span>{/if}</p>{/if}
      </form>
      <Sheet.Footer>
        {#if !enabled}<span class="mr-auto text-body-sm text-muted-foreground">Messaging is off</span>{/if}
        <Button type="submit" form="{uid}-publish" disabled={!enabled || unknown || !draft.text || tooLong || publish.isPending}>{publish.isPending ? "Publishing…" : draft.error && draft.isRetry ? "Retry publication" : "Publish"}</Button>
      </Sheet.Footer>
    {:else if !canManage}<ReadOnly needs="agent_messaging.manage" />{/if}
  </Sheet.Content>
</Sheet.Root>
