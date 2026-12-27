<script lang="ts">
  /** Everything an agent can follow, and who follows it: groups, the server's updates and single agents. The row opens the followers and the way to write to them. */
  import { createQuery } from "@tanstack/svelte-query";
  import { agentGroupsOptions, agentSubscriptionsOptions } from "#lib/api/agentGroups.ts";
  import { agentMessagingAddressesQuery } from "#lib/api/agentMessaging.ts";
  import { StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { plural } from "#lib/verdict/verdict.ts";
  import AudienceSheet from "./AudienceSheet.svelte";
  import type { MessagingFilters } from "./messaging-filters.svelte";
  import MessagingList from "./MessagingList.svelte";
  import { audiences, matchesAudience, routeLabel, SERVER_ADDRESS_ID, type Audience } from "./messaging-words";
  import NewGroupSheet from "./NewGroupSheet.svelte";
  import type { Publications } from "./publication.svelte";

  type Props = { filters: MessagingFilters; enabled: boolean; publications: Publications; creating: boolean; canCreate: boolean; count?: string; failed?: boolean; /** There is nothing here to search. */ bare?: boolean };
  let { filters, enabled, publications, creating = $bindable(), canCreate, count = $bindable(), failed = $bindable(), bare = $bindable() }: Props = $props();

  const groups = createQuery(() => agentGroupsOptions());
  const subscriptions = createQuery(() => agentSubscriptionsOptions());
  const addresses = agentMessagingAddressesQuery();
  const nameOf = (id: string) => (id === SERVER_ADDRESS_ID ? "Server" : routeLabel(addresses.data?.addresses.find((item) => item.id === id) ?? { address: `agent:${id}` }));

  // Two lists, one failure: said once, and Retry asks again for whatever is missing.
  const lost = $derived(groups.error ?? subscriptions.error);
  const retry = () => [groups, subscriptions].forEach((query) => { if (query.isError) void query.refetch(); });

  const all = $derived(groups.data || subscriptions.data ? audiences(groups.data?.groups ?? [], subscriptions.data?.subscriptions ?? [], nameOf) : undefined);
  const needle = $derived(filters.search.trim().toLowerCase());
  const items = $derived(all?.filter((item) => matchesAudience(item, needle)));
  $effect.pre(() => { count = needle && items && all ? `${items.length} of ${all.length}` : undefined; failed = lost !== null; bare = !all?.length && !groups.isPending && !subscriptions.isPending; });

  const everyone = (item: Audience) => item.group?.builtin === "all";
  /** Who follows it; members the subscription list does not hold are counted, never left out. */
  function who(item: Audience): string {
    if (everyone(item)) return "Every agent";
    const names = item.followers.map((follower) => follower.name).join(", ");
    const more = item.count - item.followers.length;
    if (more <= 0) return names || "Nobody yet";
    return names ? `${names} and ${more} more` : plural(more, "agent", "agents");
  }
</script>

{#snippet create()}<Button variant="outline" disabled={!enabled} onclick={() => (creating = true)}>New group</Button>{/snippet}

{#if lost}<StateBlock state="error" cause={lost} message={`Could not load ${groups.isError ? "the groups" : "who follows what"}: ${lost.message}`} onRetry={retry} retryLabel={groups.isError ? "Retry groups" : "Retry followers"} />{/if}
{#if all || !lost}
  <MessagingList
    title="Groups" {items} key={(item) => item.id} heads={["Name", "Followed by", "Followers"]} widths={["w-[36%]", "", "text-right"]}
    label={(item) => item.name} about={(item) => item.about}
    onOpen={(item) => (filters.group = item.id)}
    loading={groups.isPending || subscriptions.isPending} error={null} onRetry={retry}
    filtered={needle !== ""} onClear={() => filters.clear()} empty={["No groups yet", "Create one, then agents can follow it."]} emptyAction={canCreate ? create : undefined}
  >
    {#snippet name(item)}<span class="block truncate">{item.name}</span>{/snippet}
    {#snippet cells(item)}
      <Table.Cell class="w-[46%] max-w-0 text-body-sm text-muted-foreground"><span class="block truncate" title={who(item)}>{who(item)}</span></Table.Cell>
      <Table.Cell class="text-right text-body-sm tabular-nums text-muted-foreground">{item.count}</Table.Cell>
    {/snippet}
    {#snippet facts(item)}<p class="line-clamp-2">{who(item)}</p>{/snippet}
  </MessagingList>
{/if}

<AudienceSheet
  id={filters.group} audiences={all} {enabled} {publications} {nameOf}
  maxBytes={groups.data?.max_publication_content_bytes} groupsError={groups.error} onRetryGroups={() => void groups.refetch()} onClose={() => (filters.group = "")}
/>
<NewGroupSheet open={creating} {enabled} onClose={() => (creating = false)} onCreated={(slug) => { creating = false; filters.group = slug; }} />
