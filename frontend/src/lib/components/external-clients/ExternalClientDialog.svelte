<script lang="ts">
  /** Create or edit one external client: name, one-line description, trust level, project view, enabled. */
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import {
    EXTERNAL_TRUST_HELP,
    EXTERNAL_TRUST_LEVELS,
    type ExternalClient,
    type ExternalClientInput,
    type ExternalTrust,
  } from "#lib/api/externalClients.ts";

  type Props = {
    open: boolean;
    /** The client being edited; null creates a new one. */
    client: ExternalClient | null;
    busy?: boolean;
    onSubmit: (input: ExternalClientInput) => void;
    onClose: () => void;
  };
  let { open, client, busy = false, onSubmit, onClose }: Props = $props();

  let name = $state("");
  let description = $state("");
  let trust = $state<ExternalTrust>("untrusted");
  let enabled = $state(true);
  let projectRemote = $state("");
  let clearProject = $state(false);

  // Re-seed whenever the dialog opens for a (different) client.
  $effect(() => {
    if (!open) return;
    name = client?.name ?? "";
    description = client?.description ?? "";
    trust = client?.trust ?? "untrusted";
    enabled = client?.enabled ?? true;
    projectRemote = "";
    clearProject = false;
  });

  // Raising a client to operator trust asks once (D-2); every other level, and lowering it, saves directly.
  let operatorAsk = $state(false);
  function submit(): void {
    if (trust === "operator" && client?.trust !== "operator") {
      operatorAsk = true;
      return;
    }
    onSubmit(input());
  }

  function input(): ExternalClientInput {
    const remote = projectRemote.trim();
    const base: ExternalClientInput = { name, description, trust, enabled };
    if (remote) return { ...base, project_remote: remote };
    if (clearProject) return { ...base, project_remote: null };
    return base;
  }
</script>

<Dialog.Root {open} onOpenChange={(next) => { if (!next) onClose(); }}>
  <Dialog.Content>
    <form class="grid gap-3" onsubmit={(event) => { event.preventDefault(); submit(); }}>
      <Dialog.Header>
        <Dialog.Title>{client ? `Edit ${client.name}` : "New external client"}</Dialog.Title>
        <Dialog.Description>
          A bot or bridge that takes part in agent messaging without being a managed agent session. It only ever gets the communication surface.
        </Dialog.Description>
      </Dialog.Header>
      <FormField id="ec-name" label="Name" hint="How agents see and address it. Unique; one line.">
        <Input id="ec-name" bind:value={name} required maxlength={96} autocomplete="off" />
      </FormField>
      <FormField id="ec-description" label="Description" hint="Shown to receivers next to the name, e.g. “Hermes bot of the owner”.">
        <Input id="ec-description" bind:value={description} maxlength={160} autocomplete="off" />
      </FormField>
      <FormField id="ec-trust" label="Trust level" hint={EXTERNAL_TRUST_HELP[trust]}>
        <SimpleSelect id="ec-trust" class="w-full" value={trust} onValueChange={(value) => (trust = value as typeof trust)} aria-describedby="ec-trust-hint" options={EXTERNAL_TRUST_LEVELS.map((level) => ({ value: level, label: level }))} />
      </FormField>
      <FormField
        id="ec-project"
        label="Project view (Git remote)"
        hint={client?.project_repository_key
          ? `Set (${client.project_repository_key.slice(0, 12)}…). A new remote replaces it; empty keeps it.`
          : "Optional. The client may then list this repository's agents with their task titles (agents?scope=project). Only the repository key is stored."}
      >
        <Input id="ec-project" bind:value={projectRemote} maxlength={4096} autocomplete="off" placeholder="ssh://git@git.example.org:2222/team/repo.git" disabled={clearProject} />
      </FormField>
      {#if client?.project_repository_key}
        <label class="flex items-center gap-2 text-body-sm">
          <Checkbox bind:checked={clearProject} />
          Remove project view <span class="text-muted-foreground">— the client is fleet-only again</span>
        </label>
      {/if}
      <label class="flex items-center gap-2 text-body-sm">
        <Checkbox bind:checked={enabled} />
        Enabled <span class="text-muted-foreground">— a disabled client cannot connect and is shown as offline</span>
      </label>
      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={onClose}>Cancel</Button>
        <Button type="submit" disabled={busy || name.trim() === ""}>{client ? "Save client" : "Create client"}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>

<ConfirmDialog
  bind:open={operatorAsk}
  title={`Give ${name.trim() || "this client"} operator trust?`}
  description="Agents then treat its messages like instructions from their own human user, the highest trust level. Lowering the level later is one save."
  confirmLabel="Give operator trust"
  onConfirm={() => { operatorAsk = false; onSubmit(input()); }}
/>
