<script lang="ts">
  /** Two agents and the arrow between them. The first takes at most half the width, so a long name never swallows a short one; on a phone the second wraps instead. */
  import ArrowLeftRight from "@lucide/svelte/icons/arrow-left-right";
  import ArrowRight from "@lucide/svelte/icons/arrow-right";
  import type { AgentAddress } from "#lib/api/agentMessaging.ts";
  import Peer from "./Peer.svelte";

  let { from, to, both = false }: { from: Partial<AgentAddress>; to: Partial<AgentAddress>; /** They write to each other. */ both?: boolean } = $props();
  const Arrow = $derived(both ? ArrowLeftRight : ArrowRight);
</script>

<span class="flex flex-wrap items-center gap-x-2 sm:grid sm:grid-cols-[fit-content(50%)_auto_minmax(0,1fr)]"><Peer address={from} /> <span class="flex min-w-0 items-center gap-2 sm:contents"><span class="shrink-0 text-muted-foreground"><Arrow class="h-3.5 w-3.5" aria-hidden="true" /><span class="sr-only">{both ? "↔" : "→"}</span></span> <Peer address={to} /></span></span>
