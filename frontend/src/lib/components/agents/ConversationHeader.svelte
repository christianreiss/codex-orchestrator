<script lang="ts">
  /** Who this is: name, one state word (with the running time while it works), the host and the task. Everything rare is behind More. */
  import { resolve } from "$app/paths";
  import { goto } from "$app/navigation";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import InfoIcon from "@lucide/svelte/icons/info";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { buttonVariants } from "#lib/components/ui/button/index.ts";
  import { IconAction } from "#lib/components/page/index.ts";
  import EngineAvatar from "#lib/components/portal/EngineAvatar.svelte";
  import { engineLabel } from "#lib/constants/engines.ts";
  import type { AgentSessionRow } from "#lib/api/agentSessions.ts";
  import { needsKind, needsOperatorListed } from "#lib/agents/inbox.ts";
  import { term } from "#lib/agents/vocabulary.ts";
  import type { Presence } from "#lib/portal/types.ts";
  import { cn } from "#lib/utils/cn.ts";
  import PaneHeader from "./PaneHeader.svelte";
  import { TONE_CLASS, type Tone } from "./conversation-gate";
  import { MARK } from "./inbox-text";

  type Props = {
    agent: AgentSessionRow;
    name: string;
    /** The agent_state code and its one word (with running time or last contact). */
    stateCode: string;
    word: string;
    tone: Tone;
    presence: Presence;
    heading?: HTMLHeadingElement | null;
    onclose: () => void;
    /** The name of the close button where the conversation stands beside the Graph. */
    closeLabel?: string;
    oninfo: () => void;
    /** Absent when the account may not stop this agent or the session is over. */
    onstop?: () => void;
    oninspect?: (id: string) => void;
  };
  let { agent, name, stateCode, word, tone, presence, heading = $bindable(null), onclose, closeLabel, oninfo, onstop, oninspect }: Props = $props();

  const host = $derived(agent.host ?? `host ${agent.host_id}`);
  /** The word its row in the list stands under while it waits for the operator, so both say the same (AGT-2). */
  const need = $derived(needsOperatorListed(agent) && agent.needs_operator ? term("needs_kind", needsKind(agent.needs_operator)) ?? "Needs attention" : "");
  const task = $derived(agent.task_title || agent.work.task?.split("\n")[0] || "");
</script>

<PaneHeader title={name} bind:heading onback={onclose} {closeLabel}>
  {#snippet lead()}<EngineAvatar engine={agent.engine} {presence} size="sm" mark={need ? "attention" : MARK[stateCode] ?? null} logo />{/snippet}
  {#snippet line()}
    {#if need && stateCode === "ready"}<span class="sr-only" data-agent-state={stateCode}>{word}</span>
    {:else}<span class={cn("font-medium tabular-nums", TONE_CLASS[tone])} data-agent-state={stateCode}>{word}</span><span aria-hidden="true">·</span>{/if}
    {#if need}<span class="font-medium text-warning" data-agent-need>{need}</span><span aria-hidden="true">·</span>{/if}
    <a class="rounded-sm outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" href={resolve(`hosts/${agent.host_id}`)} title={`${engineLabel(agent.engine)} on ${host}`}>{host.split(".")[0]}</a>
    {#if task}<span class="hidden min-w-0 flex-1 basis-40 truncate @lg/pane:block" title={task}><span class="mr-1.5" aria-hidden="true">·</span>{task}</span>{/if}
  {/snippet}
  {#snippet actions()}
    <IconAction label="Agent info" onclick={oninfo}><InfoIcon /></IconAction>
    <DropdownMenu.Root>
      <DropdownMenu.Trigger aria-label="More" title="More" class={cn(buttonVariants({ variant: "ghost", size: "icon" }), "text-muted-foreground hover:text-foreground pointer-coarse:size-11")}><EllipsisIcon class="h-4 w-4" /></DropdownMenu.Trigger>
      <DropdownMenu.Content align="end" class="w-52">
        {#if oninspect}<DropdownMenu.Item onclick={() => oninspect(agent.id)}>Connection details</DropdownMenu.Item>{/if}
        <DropdownMenu.Item onclick={() => void goto(resolve(`hosts/${agent.host_id}`))}>Open host</DropdownMenu.Item>
        {#if onstop}
          <DropdownMenu.Separator />
          <DropdownMenu.Item class="text-destructive" onclick={onstop}>Stop agent…</DropdownMenu.Item>
        {/if}
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  {/snippet}
</PaneHeader>
