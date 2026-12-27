<script lang="ts">
  /** Two agents and the arrow between them. The first takes at most half the width, so a long name never swallows a short one; on a phone the second wraps instead. */
  import type { AgentAddress } from "#lib/api/agentMessaging.ts";
  import Peer from "./Peer.svelte";

  let { from, to, arrow = "→" }: { from: Partial<AgentAddress>; to: Partial<AgentAddress>; arrow?: string } = $props();
</script>

<span class="flex flex-wrap items-center gap-x-2 sm:grid sm:grid-cols-[fit-content(50%)_auto_minmax(0,1fr)]"><Peer address={from} /> <span class="flex min-w-0 items-center gap-2 sm:contents"><span class="text-muted-foreground">{arrow}</span> <Peer address={to} /></span></span>
