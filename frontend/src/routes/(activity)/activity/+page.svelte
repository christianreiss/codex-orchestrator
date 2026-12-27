<script lang="ts">
  import { page } from "$app/state";
  import { PageShell } from "#lib/components/page/index.ts";
  import { ActivityFilters } from "#lib/components/logs/activity-filters.svelte.ts";
  import ActivityTimeline from "#lib/components/logs/ActivityTimeline.svelte";

  // svelte-ignore state_referenced_locally
  const feed = new ActivityFilters(new URLSearchParams(page.url.search));

  $effect(() => feed.syncUrl(new URL(page.url.href)));
  // A new filter always starts at the first page.
  $effect(() => {
    void [feed.q, feed.host, feed.window, feed.action];
    feed.page = 1;
  });
</script>

<PageShell title="Activity" width="narrow">
  <ActivityTimeline {feed} />
</PageShell>
