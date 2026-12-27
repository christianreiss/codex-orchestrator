<script lang="ts">
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { onMount, tick } from "svelte";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { toast } from "svelte-sonner";
  import { createDeleteHostMutation } from "#lib/api/hosts.ts";
  import { defaultEnginesOf, setupStatusQuery } from "#lib/api/setup.ts";
  import { useQueryClient } from "@tanstack/svelte-query";
  import HostRegisterForm, { type HostFormEngine, type HostOption } from "./HostRegisterForm.svelte";
  import HostInstallProgress from "./HostInstallProgress.svelte";
  import type { HostRegisterResponse } from "#lib/api/types.ts";

  type Props = {
    open: boolean;
    onOpenChange?: (open: boolean) => void;
  };
  let { open = $bindable(false), onOpenChange }: Props = $props();

  const qc = useQueryClient();
  const deleteMut = createDeleteHostMutation(qc);
  const setup = setupStatusQuery();

  let form = $state<HostRegisterForm | null>(null);
  let result = $state<HostRegisterResponse | null>(null);
  let resultOptions = $state<HostOption[]>([]);
  // A known name is refused by the form (D-3); the sheet only creates hosts.
  const existing = $derived(form?.existingHost() ?? null);
  // Remount the form on reset so no field survives into the next host.
  let formKey = $state(0);

  const defaultEngines = $derived(defaultEnginesOf(setup.data));

  function reset(): void {
    result = null;
    resultOptions = [];
    formKey += 1;
  }

  function handleOpenChange(value: boolean): void {
    if (!value) reset();
    open = value;
    onOpenChange?.(value);
  }

  async function submit(): Promise<void> {
    if (!form) return;
    const options = form.selectedOptions();
    const data = await form.submit();
    if (data) {
      resultOptions = options;
      result = data;
    }
  }

  // Digits typed into the hostname belong to it: the option keys work, and show themselves, once the focus is elsewhere.
  const isTextField = (target: EventTarget | null) => target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || (target instanceof HTMLElement && target.isContentEditable);
  let typing = $state(true);

  function handleSheetKeydown(event: KeyboardEvent): void {
    if (!open || result || !form || form.isBusy() || event.defaultPrevented || event.isComposing) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (isTextField(event.target)) return;

    const actions: Record<string, () => void> = {
      "1": () => form?.toggleOption("trusted"),
      "2": () => form?.toggleOption("curl_insecure"),
      "3": () => form?.toggleOption("temporary"),
      "4": () => form?.toggleOption("vip"),
      "5": () => form?.toggleEngine("codex" satisfies HostFormEngine),
      "6": () => form?.toggleEngine("claude" satisfies HostFormEngine),
      "7": () => form?.toggleEngine("grok" satisfies HostFormEngine),
      "8": () => form?.toggleEngine("kimi" satisfies HostFormEngine),
      "9": () => form?.toggleOption("daemon"),
    };

    const action = actions[event.key];
    if (action) {
      event.preventDefault();
      event.stopPropagation();
      action();
      return;
    }

    // On a button, a chip or a switch Enter is that control's own key: Cancel cancels.
    if (event.key === "Enter" && !(event.target instanceof Element && event.target.closest("button, a, [role=checkbox], [role=switch]"))) {
      event.preventDefault();
      event.stopPropagation();
      void submit();
    }
  }

  let deleteOpen = $state(false);
  let deleteError = $state<string | null>(null);

  async function deleteAccident(): Promise<void> {
    if (!result?.host?.id || deleteMut.isPending) return;
    deleteError = null;
    try {
      await deleteMut.mutateAsync({ id: result.host.id });
      toast.success("Host deleted");
      deleteOpen = false;
      handleOpenChange(false);
    } catch (err) {
      deleteError = `Could not delete ${result?.host?.fqdn ?? "the host"}: ${(err instanceof Error && err.message) || "the server returned no reason"}`;
      toast.error(deleteError);
    }
  }

  $effect(() => {
    if (open && !result && form) {
      void tick().then(() => form?.focus());
    }
  });

  onMount(() => {
    window.addEventListener("keydown", handleSheetKeydown);
    return () => window.removeEventListener("keydown", handleSheetKeydown);
  });
</script>

<Sheet.Root bind:open onOpenChange={handleOpenChange}>
  <Sheet.Content side="right" class="flex w-full flex-col sm:max-w-md" onfocusin={(event) => (typing = isTextField(event.target))}>
    <Sheet.Header>
      <Sheet.Title>{result ? "Host added" : "Add host"}</Sheet.Title>
      <Sheet.Description class={result ? undefined : "sr-only"}>{result ? "Run the command on the machine; the steps below move by themselves." : "Name the machine and pick what runs on it."}</Sheet.Description>
    </Sheet.Header>

    {#if !result}
      <div class="pb-5">
        {#key formKey}
          <HostRegisterForm bind:this={form} idPrefix="new" {defaultEngines} keysLive={!typing} hideSubmit onSubmitRequested={submit} />
        {/key}
      </div>
      <Sheet.Footer>
        <Button variant="outline" onclick={() => handleOpenChange(false)}>Cancel</Button>
        <Button onclick={submit} disabled={(form?.isBusy() ?? false) || existing !== null}>{form?.isBusy() ? "Adding…" : "Add host"}</Button>
      </Sheet.Footer>
    {:else}
      <div class="pb-5">
        <HostInstallProgress hostId={result.host.id} fqdn={result.host.fqdn ?? "the host"} installer={result.installer} />
        {#if resultOptions.includes("daemon")}<p class="mt-5 text-body-sm text-muted-foreground">Remote starts are on. If the installer runs without root, run <code class="font-mono text-caption">sudo cxx daemon install</code> there afterwards.</p>{/if}
      </div>
      <Sheet.Footer>
        <!-- Undoes a typo right here; deleting an installed host lives on its own page. -->
        <Button variant="ghost" class="-ml-3 mr-auto hover:text-destructive" disabled={deleteMut.isPending} onclick={() => { deleteError = null; deleteOpen = true; }}><Trash2 class="h-4 w-4" aria-hidden="true" />Delete host…</Button>
        <Button variant="outline" onclick={reset}>Add another</Button>
        <Button onclick={() => handleOpenChange(false)}>Done</Button>
      </Sheet.Footer>
    {/if}
  </Sheet.Content>
</Sheet.Root>

<ConfirmDialog
  bind:open={deleteOpen}
  title={`Delete ${result?.host?.fqdn ?? "this host"}?`}
  description="Removes the registration you just created. Use this when the host was added by mistake; a machine that already ran the installer loses access."
  requireText={result?.host?.fqdn ?? null}
  requireTextLabel="Type the hostname to confirm"
  confirmLabel="Delete host"
  busyLabel="Deleting…"
  destructive
  busy={deleteMut.isPending}
  error={deleteError}
  onConfirm={deleteAccident}
/>
