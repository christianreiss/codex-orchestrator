<script lang="ts">
  import { base } from "$app/paths";
  import { goto } from "$app/navigation";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import * as DropdownMenu from "$lib/components/ui/dropdown-menu";
  import { Button } from "$lib/components/ui/button";
  import EngineAvatar from "$lib/components/portal/EngineAvatar.svelte";
  import { engineLabel } from "$lib/constants/engines";
  import type { AgentSessionRow } from "$lib/api/agentSessions";
  import type { Presence } from "$lib/portal/types";
  import { formatDuration, type ConversationGate } from "./conversation-view";

  /**
   * Avatar, name, host chip and exactly one state word (with the running time
   * while the agent works). Everything else sits behind More: Agent info,
   * Stop agent…, Open host, Connection details.
   */
  type Props = {
    agent: AgentSessionRow;
    name: string;
    state: ConversationGate["state"];
    workingSince: number | null;
    now: number;
    presence: Presence;
    heading?: HTMLHeadingElement | null;
    onclose: () => void;
    oninfo: () => void;
    /** Absent when the account may not stop this agent or the session is over. */
    onstop?: () => void;
    oninspect?: (id: string) => void;
  };
  let { agent, name, state, workingSince, now, presence, heading = $bindable(null), onclose, oninfo, onstop, oninspect }: Props = $props();

  const hostShort = $derived((agent.host ?? `host ${agent.host_id}`).split(".")[0]);
  const word = $derived(workingSince !== null ? `${state.word} ${formatDuration(now - workingSince)}` : state.word);
  const toneClass = $derived({ muted: "text-muted-foreground", primary: "text-primary", success: "text-success", warning: "text-warning-muted-foreground", destructive: "text-destructive" }[state.tone]);
</script>

<header class="flex shrink-0 items-center gap-2 border-b px-2 py-2 sm:px-4">
  <Button variant="ghost" size="icon" class="lg:hidden" aria-label="Agents" onclick={onclose}><ChevronLeftIcon class="h-5 w-5" /></Button>
  <EngineAvatar engine={agent.engine} {presence} size="xs" logo />
  <div class="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
    <h2 bind:this={heading} tabindex="-1" class="min-w-0 break-words text-body font-semibold focus-visible:ring-2 focus-visible:ring-ring">{name}</h2><!-- slop-ok: programmatic focus target (tabindex=-1) -->
    <span class="rounded border px-1.5 text-caption text-muted-foreground" title={`${engineLabel(agent.engine)} on ${agent.host ?? `host ${agent.host_id}`}`}>{hostShort}</span>
    <span class="text-caption font-medium {toneClass}" data-agent-state={state.code}>{word}</span>
  </div>
  <DropdownMenu.Root>
    <DropdownMenu.Trigger aria-label="More" class="inline-flex h-9 w-9 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-11 pointer-coarse:w-11">
      <EllipsisIcon class="h-4 w-4" />
    </DropdownMenu.Trigger>
    <DropdownMenu.Content align="end" class="w-52">
      <DropdownMenu.Item onclick={oninfo}>Agent info</DropdownMenu.Item>
      {#if oninspect}<DropdownMenu.Item onclick={() => oninspect(agent.id)}>Connection details</DropdownMenu.Item>{/if}
      <DropdownMenu.Item onclick={() => void goto(`${base}/hosts/${agent.host_id}`)}>Open host</DropdownMenu.Item>
      {#if onstop}
        <DropdownMenu.Separator />
        <DropdownMenu.Item class="text-destructive" onclick={onstop}>Stop agent…</DropdownMenu.Item>
      {/if}
    </DropdownMenu.Content>
  </DropdownMenu.Root>
</header>
