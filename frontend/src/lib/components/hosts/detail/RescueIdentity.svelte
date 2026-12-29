<script lang="ts">
  /**
   * What the media of a rescue host carries: its name, the server's address and a token made from the
   * host's key, which itself never gets here. The token stays the same until the key is renewed, so it
   * can be shown again; the audit trail records every time. The page opens it with `show()`.
   */
  import { tick } from "svelte";
  import { createRescueIdentityMutation } from "#lib/api/hosts.ts";
  import { StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { ReadonlyCodeBlock } from "#lib/components/ui/code-block/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";

  type Props = { id: string; fqdn: string; onRenew: () => void };
  let { id, fqdn, onRenew }: Props = $props();

  const identity = createRescueIdentityMutation();
  let open = $state(false);
  // Exactly the three fields, whatever else an answer may carry.
  const value = $derived(identity.data ? JSON.stringify({ host: identity.data.host, base_url: identity.data.base_url, token: identity.data.token }, null, 2) : null);

  function load(): void { identity.mutate({ id }); }
  export function show(): void { open = true; load(); }
  function renew(): void { open = false; void tick().then(onRenew); }
</script>

<!-- Gone from the screen means forgotten: opening it again asks the server again. -->
<Dialog.Root bind:open onOpenChangeComplete={(next) => { if (!next) identity.reset(); }}>
  <Dialog.Content size="lg">
    <Dialog.Header>
      <Dialog.Title>Media identity</Dialog.Title>
      <Dialog.Description>Starts sessions while access is open for {fqdn}, nothing else.</Dialog.Description>
    </Dialog.Header>
    {#if value}
      <div class="space-y-1.5">
        <ReadonlyCodeBlock label="Put this on the media" {value} wrap rows={5} />
        <p class="text-body-sm text-muted-foreground">Stays the same until you renew the host's key, which ends every copy.</p>
      </div>
    {:else if identity.isError}
      <StateBlock state="error" cause={identity.error} message="Could not get the media identity" onRetry={load} retryLabel="Retry the media identity" />
    {:else}
      <StateBlock state="loading" message="Loading the media identity" rows={4} />
    {/if}
    <Dialog.Footer>
      <Button variant="ghost" class="-ml-3 mr-auto hover:text-destructive" onclick={renew}>Renew key…</Button>
      <Button onclick={() => (open = false)}>Done</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
