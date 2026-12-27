<script lang="ts">
  /** What the advisor is and how it runs, in a side sheet: a look for the rare question, nothing to change here. */
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { Fact, Facts, Timestamp } from "#lib/components/page/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import type { AdvisorHealth } from "#lib/api/advisor.ts";
  import { advisorReason } from "./advisor-words";

  let { open, health, onClose }: { open: boolean; health: AdvisorHealth | undefined; onClose: () => void } = $props();
  const daemon = $derived(health?.daemon);
  const models = $derived(health?.availability.models ?? []);
  const isDefault = (model: { engine: string; model: string }) => model.engine === health?.availability.default?.engine && model.model === health.availability.default.model;
</script>

<Sheet.Root {open} onOpenChange={(next) => { if (!next) onClose(); }}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-5 sm:max-w-xl">
    <Sheet.Header>
      <Sheet.Title>About the advisor</Sheet.Title>
      <Sheet.Description>A second opinion that agents of all four engines can ask for.</Sheet.Description>
    </Sheet.Header>
    {#if health}
      <div data-testid="advisor-health"><Facts>
        <Fact label="State">{advisorReason(health.availability.enabled ? "ok" : health.availability.reason)}{#if !health.availability.enabled}<span class="block break-words font-mono text-body-sm text-muted-foreground">{health.availability.reason}</span>{/if}</Fact>
        <Fact label="Service">{#if !daemon}Not set up{:else if !daemon.enabled}Off{:else if daemon.connected}Connected{#if daemon.connected_at}{" "}since <Timestamp value={daemon.connected_at} absolute />{/if}{:else}Not connected{/if}{#if daemon?.error}<span class="block break-words text-destructive">{daemon.error}</span>{/if}</Fact>
        {#if daemon}
          <Fact label="At the same time" value={`${daemon.busy} of ${daemon.max_parallel} answering`} />
          <Fact label="Open sessions" value={`${daemon.open}, closed after ${daemon.idle_minutes} quiet minutes`} />
          <Fact label="Version" value={daemon.version ? `cxx ${daemon.version}${daemon.effort_version ? "" : ", ignores the effort"}` : null} />
        {/if}
        <Fact label="Models">
          {#if models.length === 0 && health.availability.default}<span class="flex items-baseline gap-1.5"><EngineMark engine={health.availability.default.engine} labelled class="self-center" />{health.availability.default.model}</span>
          {:else}{#each models as model (`${model.engine}/${model.model}`)}<span class="flex flex-wrap items-baseline gap-1.5"><EngineMark engine={model.engine} labelled class="self-center" />{model.model}{#if isDefault(model)}<span class="text-muted-foreground">by default</span>{/if}</span>{:else}None{/each}{/if}
        </Fact>
        <Fact label="Agents know of it">{health.guidance.enabled ? "Yes, from their instructions" : `No: ${advisorReason(health.guidance.reason)}`}</Fact>
        <Fact label="Last 24 hours" value={`${health.last_24h.opened} asked, ${health.last_24h.turns} answered, ${health.last_24h.failed} failed`} />
      </Facts></div>
    {/if}
    <div class="space-y-2 text-body-sm text-muted-foreground">
      <p>Agents ask with <code class="font-mono text-caption">advisor_ask</code>. Every question and answer is kept here.</p>
      <p>When it fails or nobody takes a question within 10 minutes, the agent that asked is always told.</p>
      <p>Claude's own advisor is off in the whole fleet; this one takes its place.</p>
    </div>
  </Sheet.Content>
</Sheet.Root>
