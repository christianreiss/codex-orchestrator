<script lang="ts">
  /** Picks one agent from the directory, with a search over name, alias, user and host. */
  import Check from "@lucide/svelte/icons/check";
  import ChevronsUpDown from "@lucide/svelte/icons/chevrons-up-down";
  import type { AgentAddress } from "#lib/api/agentMessaging.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import * as Command from "#lib/components/ui/command/index.ts";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";

  /** `by`: which of the agent's identifiers `value` holds. */
  type Props = { value: string; agents: AgentAddress[]; by?: "address" | "id"; id?: string; label?: string; placeholder?: string; describedBy?: string; invalid?: boolean };
  let { value = $bindable(""), agents, by = "address", id, label = "Target agent", placeholder = "Choose an agent", describedBy, invalid }: Props = $props();
  let open = $state(false);
  const selected = $derived(agents.find((agent) => agent[by] === value));
  const nameOf = (agent: AgentAddress) => agent.name || agent.alias || agent.username;
</script>

{#snippet agentLine(agent: AgentAddress)}
  <EngineMark engine={agent.engine} labelled class="text-muted-foreground" />
  <span class="min-w-0 flex-1 truncate"><span class="font-medium">{nameOf(agent)}</span> <span class="text-body-sm text-muted-foreground">{agent.fqdn ?? "host unknown"}</span></span>
{/snippet}

<Popover.Root bind:open>
  <Popover.Trigger {id} aria-label={label} aria-describedby={describedBy} aria-invalid={invalid} role="combobox" aria-expanded={open} class="flex h-9 w-full min-w-0 items-center gap-2 rounded-md border border-input bg-card px-3 text-left aria-invalid:border-destructive aria-invalid:[--ring:var(--destructive)] text-body outline-hidden transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-11">
    {#if selected}{@render agentLine(selected)}{:else}<span class={["min-w-0 flex-1 truncate", value ? "font-mono text-body-sm" : "text-muted-foreground"]}>{value || placeholder}</span>{/if}
    <ChevronsUpDown class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  </Popover.Trigger>
  <Popover.Content class="flex w-[var(--bits-popover-anchor-width)] max-w-[calc(100vw-3rem)] flex-col overflow-hidden p-0">
    <Command.Root class="min-h-0 flex-1">
      <Command.Input placeholder="Name or host" aria-label="Search agents" />
      <Command.List class="min-h-0 max-h-64 flex-1 overflow-y-auto p-1">
        <Command.Empty>No matching agents.</Command.Empty>
        {#each agents as agent (agent.address)}
          <Command.Item value={agent.address} keywords={[nameOf(agent), agent.alias ?? "", agent.username, agent.fqdn ?? "", engineLabel(agent.engine)]} onSelect={() => { value = agent[by]; open = false; }}>
            {@render agentLine(agent)}
            {#if value === agent[by]}<Check class="h-4 w-4 shrink-0" aria-hidden="true" />{/if}
          </Command.Item>
        {/each}
      </Command.List>
    </Command.Root>
  </Popover.Content>
</Popover.Root>
