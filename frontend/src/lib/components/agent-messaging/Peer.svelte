<script lang="ts">
  /** An agent by its engine's mark and its name, or the server. */
  import ServerIcon from "@lucide/svelte/icons/server";
  import type { AgentAddress } from "#lib/api/agentMessaging.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { isEngine } from "#lib/constants/engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { routeLabel, SERVER_ADDRESS_ID } from "./messaging-words";

  let { address, class: className }: { address: Partial<AgentAddress>; class?: string } = $props();
</script>

<span class={cn("flex min-w-0 items-center gap-1.5", className)}>{#if address.id === SERVER_ADDRESS_ID}<ServerIcon class="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />{:else if isEngine(address.engine ?? "")}<EngineMark engine={address.engine!} class="h-3.5 w-3.5" />{/if}<span class="truncate">{routeLabel(address)}</span></span>
