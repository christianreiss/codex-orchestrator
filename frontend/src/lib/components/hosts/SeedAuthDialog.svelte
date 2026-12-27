<script lang="ts">
  /**
   * Adds an engine's sign-in while a host is being installed. The form is the shared `SeedAuthPanel`, the
   * same one the setup wizard and the Accounts page use.
   */
  import type { AuthEngine } from "#lib/api/auth.ts";
  import SeedAuthPanel from "#lib/components/setup/SeedAuthPanel.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";

  type Props = { open: boolean; onOpenChange?: (open: boolean) => void; defaultEngine?: AuthEngine };
  let { open = $bindable(false), onOpenChange, defaultEngine = "codex" }: Props = $props();

  function setOpen(value: boolean): void {
    open = value;
    onOpenChange?.(value);
  }
</script>

<Dialog.Root bind:open onOpenChange={setOpen}>
  <Dialog.Content size="lg">
    <Dialog.Header>
      <Dialog.Title>Add a sign-in</Dialog.Title>
      <Dialog.Description>One sign-in serves every host that runs the engine.</Dialog.Description>
    </Dialog.Header>
    <!-- Keyed on `open`: each opening is a fresh panel, so nobody finds credentials an earlier operator pasted. -->
    {#key open}
      <!-- Anything but a clean check stays open, so the operator can read what happened. -->
      <SeedAuthPanel {defaultEngine} onStored={(outcome) => { if (outcome === "verified") setOpen(false); }}>
        {#snippet footer({ busy, submit })}
          <Dialog.Footer>
            <Button variant="outline" onclick={() => setOpen(false)} disabled={busy}>Cancel</Button>
            <Button onclick={submit} disabled={busy}>{busy ? "Uploading…" : "Upload"}</Button>
          </Dialog.Footer>
        {/snippet}
      </SeedAuthPanel>
    {/key}
  </Dialog.Content>
</Dialog.Root>
