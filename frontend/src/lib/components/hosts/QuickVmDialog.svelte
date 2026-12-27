<script lang="ts">
  /** Quick VM: one click on the engines registers a throwaway host; then its command and the install landing live. */
  import { toast } from "svelte-sonner";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import { createQuickRegisterMutation } from "#lib/api/hosts.ts";
  import type { HostRegisterResponse } from "#lib/api/types.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { Panel } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { engineLabel, type Engine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { autoCopyText } from "#lib/utils/clipboard.ts";
  import HostInstallProgress from "./HostInstallProgress.svelte";

  let { open = $bindable(false), onOpenChange }: { open: boolean; onOpenChange?: (open: boolean) => void } = $props();

  const mutation = createQuickRegisterMutation();
  // An engine switched off fleet-wide is not part of the fleet: no row, and "All engines" means every
  // engine that is on (the server answers 409 otherwise).
  const fleet = useFleetEngines();
  const choices = $derived([
    ...($fleet.enabled.length > 1 ? [{ key: "all", label: "All engines", engines: [...$fleet.enabled] }] : []),
    ...$fleet.enabled.map((engine) => ({ key: engine as string, label: $fleet.enabled.length > 1 ? `Only ${engineLabel(engine)}` : engineLabel(engine), engines: [engine] as Engine[] })),
  ]);
  let result = $state<HostRegisterResponse | null>(null);
  let pending = $state<string | null>(null);

  async function create(choice: { key: string; engines: Engine[] }): Promise<void> {
    if (pending) return;
    pending = choice.key;
    try {
      const data = await mutation.mutateAsync({ engines: choice.engines });
      result = data;
      await autoCopyText(data.installer.command, "Install command copied", "Quick VM ready");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not create the host");
    } finally {
      pending = null;
    }
  }
  function handleOpenChange(value: boolean): void {
    if (!value) result = null;
    open = value;
    onOpenChange?.(value);
  }
</script>

<Dialog.Root bind:open onOpenChange={handleOpenChange}>
  <Dialog.Content size={result ? "lg" : "sm"}>
    <Dialog.Header>
      <Dialog.Title>{result ? (result.host.fqdn ?? "Quick VM") : "Quick VM"}</Dialog.Title>
      <Dialog.Description>{result ? "Run the command on the machine; the steps below move by themselves." : "A throwaway host in one click. It is removed 2 hours after its last contact."}</Dialog.Description>
    </Dialog.Header>
    {#if result}
      <HostInstallProgress hostId={result.host.id} fqdn={result.host.fqdn ?? "the host"} installer={result.installer} />
      <Dialog.Footer>
        <Button variant="outline" onclick={() => (result = null)}>Add another</Button>
        <Button onclick={() => handleOpenChange(false)}>Done</Button>
      </Dialog.Footer>
    {:else if choices.length === 0}
      <p class="text-body text-muted-foreground">Every engine is off. Turn one on under Engines first.</p>
    {:else}
      <Panel as="ul" label="Engines for the new host">
        {#each choices as choice (choice.key)}
          <li>
            <button type="button" disabled={pending !== null} onclick={() => void create(choice)} class="flex min-h-12 w-full items-center gap-3 px-4 py-2.5 text-left text-body font-medium outline-hidden transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60">
              <span class="min-w-0 flex-1">{choice.label}</span>
              <span class="flex items-center gap-1.5 text-muted-foreground">{#each choice.engines as engine (engine)}<EngineMark {engine} />{/each}</span>
              {#if pending === choice.key}<LoaderCircle class="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />{:else}<ChevronRight class="h-4 w-4 text-muted-foreground" aria-hidden="true" />{/if}
            </button>
          </li>
        {/each}
      </Panel>
    {/if}
  </Dialog.Content>
</Dialog.Root>
