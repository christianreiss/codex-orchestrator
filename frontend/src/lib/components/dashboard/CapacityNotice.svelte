<script lang="ts">
  /**
   * Shown only while the server is close to one of its record limits: past the
   * limit it refuses new records, and only the operator can make room. Reads
   * the setup status OnboardingNotice already loads.
   */
  import { resolve } from "$app/paths";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Notice } from "#lib/components/page/index.ts";
  import { setupStatusQuery } from "#lib/api/setup.ts";

  const setup = setupStatusQuery();
  const capacity = $derived(setup.data?.checks?.find((check) => check.id === "capacity" && !check.ok) ?? null);
  const cleanupOff = $derived(setup.data?.next_actions.some((action) => action.id === "server_cleanup" && !action.complete) ?? false);
</script>

{#if capacity}
  <Notice tone="warning" title="The server is running out of room for records" description={`${capacity.detail}.${cleanupOff ? " Automatic cleanup of server history is off." : ""}`}>
    {#snippet action()}<Button variant="outline" size="sm" href={resolve("settings?group=retention")}>{cleanupOff ? "Turn on cleanup" : "Review retention"}</Button>{/snippet}
  </Notice>
{/if}
