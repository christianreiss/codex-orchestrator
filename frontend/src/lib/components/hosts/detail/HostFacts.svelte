<script lang="ts">
  /** What the server knows about this machine, for looking up, not for acting. */
  import { Fact, Facts, Timestamp } from "#lib/components/page/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { hostCxxWrapperState } from "#lib/api/hosts.ts";
  import type { HostDetail } from "#lib/api/types.ts";

  let { host }: { host: HostDetail } = $props();
  const addresses = $derived([host.ip4, host.ip6].filter((ip): ip is string => !!ip));
  const wrapper = $derived(hostCxxWrapperState(host));
</script>

<Facts label="Host facts">
  <Fact label="Address">
    {#each addresses as ip (ip)}
      <span class="group/ip flex items-center gap-1"><span class="min-w-0 break-all font-mono text-body-sm">{ip}</span><CopyButton value={ip} variant="ghost" size="icon" aria-label="Copy {ip}" toastMessage="Address copied" class="-my-2 h-7 w-7 opacity-0 focus-visible:opacity-100 group-hover/ip:opacity-100 pointer-coarse:opacity-100" /></span>
    {:else}Not known yet{/each}
  </Fact>
  <Fact label="Host agent">{wrapper.drift ? "Different versions" : wrapper.display === "—" ? "Not reported yet" : `cxx ${wrapper.display}`}</Fact>
  <Fact label="Added"><Timestamp value={host.created_at} /></Fact>
  {#if host.api_calls != null}<Fact label="API calls">{host.api_calls.toLocaleString()}</Fact>{/if}
</Facts>
