<script lang="ts">
  /**
   * Network, IP binding and TLS: the first things to check when a host fails to
   * connect, so they sit right after the engines and access, not under
   * "Advanced". Collapsed unless the host is offline, so the likely cause is already in view.
   * Skipping the TLS check is a deliberate setting: the summary says so and the section stays shut.
   */
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { hostStatusKind } from "#lib/api/hosts.ts";
  import type { HostDetail, HostDetailResponse } from "#lib/api/types.ts";
  import NetworkSettings from "./NetworkSettings.svelte";

  type Props = { host: HostDetail; id: string; overview?: HostDetailResponse["overview"] };
  let { host, id, overview }: Props = $props();

  // A host that was seen and is gone may be blocked by its network settings. A host that never
  // connected is waiting for its install, which these settings rarely explain.
  const problem = $derived(hostStatusKind(host) === "offline");
  // Open once per host when a problem points here; after that the operator's toggle wins.
  let open = $state(false);
  let seeded: string | null = null;
  $effect(() => {
    if (seeded !== id) {
      seeded = id;
      open = problem;
    }
  });
</script>

<details bind:open class="group border-t pt-3" data-testid="host-network">
  <summary class="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-2 text-h2 [&::-webkit-details-marker]:hidden">
    <ChevronRight class="h-4 w-4 transition-transform group-open:rotate-90" aria-hidden="true" />
    Network
    <span class="text-body-sm font-normal text-muted-foreground">IP binding, TLS, reverse DNS{host.curl_insecure ? " · TLS check skipped" : ""}</span>
  </summary>
  <div class="mt-4">
    <NetworkSettings {host} {id} {overview} />
  </div>
</details>
