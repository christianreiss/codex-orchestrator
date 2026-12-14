<script lang="ts">
  /**
   * When the pruner removes this host by itself (D-7): one muted line under the status strip, no
   * icon and no warning tone (C1), and "Keep host" for a temporary host. Not part of "Needs
   * attention" or the verdict sentence: the removal is the consequence, not a call to action.
   */
  import { useQueryClient } from "@tanstack/svelte-query";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { createKeepHostMutation } from "#lib/api/hosts.ts";
  import type { HostDetail } from "#lib/api/types.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { run } from "./actions";
  import { hostRemovalNotice } from "./host-removal";

  let { host, id, now }: { host: HostDetail; id: string; now: number } = $props();

  const keep = createKeepHostMutation(useQueryClient());
  const notice = $derived(hostRemovalNotice(host, now));
  const canKeep = $derived($authStore.can("hosts.manage"));
</script>

{#if notice}
  <div class="-mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-body-sm text-muted-foreground" data-testid="host-removal">
    <p>{notice.before}<Timestamp value={notice.at} absolute />{notice.after}</p>
    {#if notice.keep}
      <Button
        size="sm"
        variant="outline"
        class="pointer-coarse:min-h-11"
        disabled={!canKeep || keep.isPending}
        title={canKeep ? "Stop removing this host 2 hours after its last contact" : readOnlyReason("hosts.manage")}
        onclick={() => void run("Host kept", keep.mutateAsync({ id }))}
      >{keep.isPending ? "Keeping…" : "Keep host"}</Button>
    {/if}
  </div>
{/if}
