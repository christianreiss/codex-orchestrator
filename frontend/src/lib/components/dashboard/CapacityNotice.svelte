<script lang="ts">
  /**
   * Shown only while the server is close to one of its record limits: past the
   * limit it refuses new records, and only the operator can make room. Reads
   * the setup status OnboardingNotice already loads.
   */
  import TriangleAlert from "@lucide/svelte/icons/triangle-alert";
  import { resolve } from "$app/paths";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { setupStatusQuery } from "#lib/api/setup.ts";

  const setup = setupStatusQuery();
  const capacity = $derived(setup.data?.checks?.find((check) => check.id === "capacity" && !check.ok) ?? null);
  const cleanupOff = $derived(setup.data?.next_actions.some((action) => action.id === "server_cleanup" && !action.complete) ?? false);
</script>

{#if capacity}
  <section class="flex flex-wrap items-center gap-3 rounded-md border border-warning/40 bg-warning-muted px-3 py-2" aria-labelledby="capacity-title">
    <TriangleAlert class="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
    <div class="min-w-0 flex-1">
      <h2 id="capacity-title" class="text-h2">The server is running out of room for records</h2>
      <p class="text-body-sm text-warning-muted-foreground">{capacity.detail}.{#if cleanupOff}{" "}Automatic cleanup of server history is off.{/if}</p>
    </div>
    <Button variant="outline" size="sm" href={resolve("settings?group=retention")}>{cleanupOff ? "Turn on cleanup" : "Review retention"}</Button>
  </section>
{/if}
