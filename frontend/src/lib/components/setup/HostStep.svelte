<script lang="ts">
  import type { Engine } from "../../constants/engines";
  /**
   * Optional final step: register the first host and watch it install.
   *
   * Same form and progress view as the Hosts page sheet (`HostRegisterForm`,
   * `HostInstallProgress`), so the two cannot drift. The wizard footer is the
   * commit button: "Register host" while a hostname is typed, "Finish" once
   * the command is shown or when the operator leaves the field empty.
   */
  import HostRegisterForm from "#lib/components/hosts/HostRegisterForm.svelte";
  import HostInstallProgress from "#lib/components/hosts/HostInstallProgress.svelte";
  import type { HostRegisterResponse } from "#lib/api/types.ts";
  import { Alert, AlertDescription, AlertTitle } from "#lib/components/ui/alert/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { resolve } from "$app/paths";
  import { setupStatusQuery } from "#lib/api/setup.ts";

  type Props = {
    defaultEngines: Engine[];
    /** Enter in the hostname field runs the same path as the footer. */
    onSubmitRequested?: () => void;
  };

  let { defaultEngines, onSubmitRequested }: Props = $props();

  let form = $state<HostRegisterForm | null>(null);
  let result = $state<HostRegisterResponse | null>(null);
  const setup = setupStatusQuery();
  const unsynced = $derived(Math.max(0, (setup.data?.hosts?.total ?? 0) - (setup.data?.hosts?.synced ?? 0)));

  /** Function, not `$derived`: derived state cannot be exported from a
  * component. The caller's own `$derived` still tracks what this reads. */
  export function isBusy(): boolean {
    return form?.isBusy() ?? false;
  }

  /** A hostname is typed and nothing is registered yet. */
  export function hasPendingInput(): boolean {
    return result === null && (form?.hasPendingInput() ?? false);
  }

  /** The typed hostname is already registered, so registering replaces its key. */
  export function replacesExisting(): boolean {
    return result === null && (form?.existingHost() ?? null) !== null;
  }

  /** Registers the typed host. True once registered (or nothing to do). */
  export async function submit(): Promise<boolean> {
    if (result || !form) return true;
    const data = await form.submit();
    if (data) result = data;
    return data !== null;
  }
</script>

{#if result}
  <HostInstallProgress
    hostId={result.host.id}
    fqdn={result.host.fqdn ?? "the host"}
    installer={result.installer}
  />
{:else}
  <div class="space-y-4">
    {#if unsynced > 0}
      <Alert>
        <AlertTitle>{unsynced === 1 ? "A host is registered but has not synced yet" : `${unsynced} hosts are registered but have not synced yet`}</AlertTitle>
        <AlertDescription>
          <p class="mb-2">Run its install command to finish. Hosts lists it as "Not installed yet" with the command; you do not need to register it again.</p>
          <Button variant="outline" size="sm" href={resolve("hosts")}>Open Hosts</Button>
        </AlertDescription>
      </Alert>
    {/if}
    <p class="text-body text-muted-foreground">
      Registering a host creates its API key and a one-time install command.
      Everything configured so far applies to it automatically. Leave the hostname empty to
      finish without one.
    </p>
    <HostRegisterForm
      bind:this={form}
      idPrefix="setup-host"
      {defaultEngines}
      hideSubmit
      {onSubmitRequested}
    />
  </div>
{/if}
