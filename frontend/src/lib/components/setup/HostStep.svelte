<script lang="ts">
  /**
   * The last step: add the first host with the form of the Hosts page, then watch it come up. The wizard's
   * button adds the host while a name is typed and finishes otherwise.
   */
  import { onMount, tick } from "svelte";
  import type { AgentSessionRow } from "#lib/api/agentSessions.ts";
  import { setupStatusQuery } from "#lib/api/setup.ts";
  import type { HostRegisterResponse } from "#lib/api/types.ts";
  import HostRegisterForm from "#lib/components/hosts/HostRegisterForm.svelte";
  import { Notice } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import type { Engine } from "#lib/constants/engines.ts";
  import { resolve } from "$app/paths";
  import FirstAgent from "./FirstAgent.svelte";

  type Props = {
    defaultEngines: Engine[];
    /** Enter in the hostname field runs the same path as the footer. */
    onSubmitRequested?: () => void;
  };
  let { defaultEngines, onSubmitRequested }: Props = $props();

  let form = $state<HostRegisterForm | null>(null);
  let result = $state<HostRegisterResponse | null>(null);
  let ready = $state<string | null>(null);
  let agent = $state.raw<AgentSessionRow | null>(null);
  const setup = setupStatusQuery();
  const unsynced = $derived(Math.max(0, (setup.data?.hosts?.total ?? 0) - (setup.data?.hosts?.synced ?? 0)));

  export function isBusy(): boolean {
    return form?.isBusy() ?? false;
  }
  /** The name of the host added here, once it has synced. */
  export function readyHost(): string | null {
    return ready;
  }
  /** The first agent on that host, while it is there. */
  export function firstAgent(): AgentSessionRow | null {
    return agent;
  }
  /** Added here, and its install still has to run. */
  export function installing(): boolean {
    return result !== null && ready === null;
  }
  /** A hostname is typed and nothing is added yet. */
  export function hasPendingInput(): boolean {
    return result === null && (form?.hasPendingInput() ?? false);
  }
  /** Adds the typed host. True once it is added (or nothing is to do). */
  export async function submit(): Promise<boolean> {
    if (result || !form) return true;
    const data = await form.submit();
    if (!data) return false;
    result = data;
    // The form gives way to the install command above the pressed button.
    await tick();
    document.getElementById("setup-heading")?.focus();
    return true;
  }

  onMount(() => {
    if (unsynced === 0 && matchMedia("(pointer: fine)").matches) form?.focus();
  });
</script>

{#if result}
  <FirstAgent added={result} onReady={(fqdn) => (ready = fqdn)} onAgent={(first) => (agent = first)} />
{:else}
  <div class="space-y-5">
    {#if unsynced > 0}
      <Notice title={unsynced === 1 ? "A host is added but has not synced yet" : `${unsynced} hosts are added but have not synced yet`} description={unsynced === 1 ? "Its page has the install command; it does not need to be added again." : "Their pages have the install commands; they do not need to be added again."}>
        {#snippet action()}<Button variant="outline" size="sm" href={resolve("hosts")}>Open Hosts</Button>{/snippet}
      </Notice>
    {/if}
    <HostRegisterForm bind:this={form} idPrefix="setup-host" {defaultEngines} hideSubmit {onSubmitRequested} />
  </div>
{/if}
