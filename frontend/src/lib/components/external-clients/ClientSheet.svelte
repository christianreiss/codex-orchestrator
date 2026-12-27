<script lang="ts">
  /** One external client: a new one, or the changes to an existing one. Raising it to operator trust asks once. */
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import type { Snippet } from "svelte";
  import { untrack } from "svelte";
  import ChoiceList from "#lib/components/access/ChoiceList.svelte";
  import SideSheet from "#lib/components/access/SideSheet.svelte";
  import { DraftGuard, MoreOptions } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { EXTERNAL_TRUST, type ExternalClient, type ExternalClientInput } from "#lib/api/externalClients.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";

  type Props = {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /** Who is edited; null adds a new one. */
    client: ExternalClient | null;
    /** The line under the name: whether it is there right now. */
    about: Snippet<[ExternalClient]>;
    submitting: boolean;
    serverError: string | null;
    onSubmit: (input: ExternalClientInput) => void;
    onReplaceKey: (client: ExternalClient) => void;
    onDelete: (client: ExternalClient) => void;
  };
  let { open, onOpenChange, client, about, submitting, serverError, onSubmit, onReplaceKey, onDelete }: Props = $props();

  const seed = () => ({ name: client?.name ?? "", description: client?.description ?? "", trust: client?.trust ?? "untrusted", enabled: client?.enabled ?? true, remote: "", noProject: false });
  let form = $state(seed());
  let start = $state.raw("");
  let nameError = $state<string>();
  let askOperator = $state(false);
  // Only opening fills the fields: a refresh of the list behind the sheet never touches what is typed.
  $effect(() => { if (open) untrack(() => { form = seed(); start = JSON.stringify(form); nameError = undefined; }); });

  const dirty = $derived(open && JSON.stringify(form) !== start);
  async function requestOpenChange(next: boolean): Promise<void> {
    if (!next && (submitting || (dirty && !(await askDiscard(client ? "Discard your changes to this client?" : "Discard the new client?"))))) return;
    onOpenChange(next);
  }

  function input(): ExternalClientInput {
    const { name, description, trust, enabled, remote, noProject } = form;
    // Left out, the server keeps the project view it has.
    return { name: name.trim(), description: description.trim(), trust, enabled, ...(noProject ? { project_remote: null } : remote.trim() ? { project_remote: remote.trim() } : {}) };
  }
  function submit(): void {
    nameError = form.name.trim() ? undefined : "Enter a name.";
    if (nameError) return;
    if (form.trust === "operator" && client?.trust !== "operator") askOperator = true;
    else onSubmit(input());
  }
</script>

{#snippet connect()}
  <div class="flex min-h-9 items-center justify-between gap-4">
    <Label for="ec-enabled">Can connect</Label>
    <Switch id="ec-enabled" checked={form.enabled} onCheckedChange={(next) => (form.enabled = Boolean(next))} disabled={submitting} />
  </div>
{/snippet}

<DraftGuard {dirty} />
<SideSheet {open} onOpenChange={requestOpenChange} title={client?.name ?? "New external client"} description="A bot or bridge that writes with your agents, and nothing else." about={client ? status : undefined} onsubmit={submit}>
  <FormField id="ec-name" label="Name" hint="Agents see it and write to it by this name." error={nameError}>
    {#snippet children(f)}<Input id="ec-name" bind:value={form.name} maxlength={96} autocomplete="off" disabled={submitting} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
  </FormField>
  <FormField id="ec-description" label="Description" hint="Agents read it next to the name.">
    {#snippet children(f)}<Input id="ec-description" bind:value={form.description} maxlength={120} autocomplete="off" disabled={submitting} aria-describedby={f.describedBy} />{/snippet}
  </FormField>
  <div class="space-y-1.5">
    <p class="text-body font-medium" aria-hidden="true">Trust</p>
    <ChoiceList label="Trust" choices={EXTERNAL_TRUST} value={form.trust} onChange={(trust) => (form.trust = trust)} disabled={submitting} />
  </div>
  {#if client}
    {@render connect()}
    <div class="flex min-h-9 items-center justify-between gap-4">
      <p class="min-w-0 text-body font-medium">Key <code class="ml-1 font-mono text-body-sm font-normal text-muted-foreground">{client.key_prefix}…</code></p>
      <Button variant="outline" size="sm" disabled={submitting} onclick={() => onReplaceKey(client)}>Replace key</Button>
    </div>
  {/if}
  <MoreOptions summary={client?.project_repository_key ? "Sees one repository" : undefined}>
    <FormField id="ec-project" label="Repository it may see" hint={client?.project_repository_key ? "It sees one now. Another Git address replaces it." : "Git address. It then sees who works there, and on what."}>
      {#snippet children(f)}<Input id="ec-project" bind:value={form.remote} maxlength={4096} autocomplete="off" spellcheck={false} placeholder="ssh://git@git.example.org/team/repo.git" disabled={submitting || form.noProject} aria-describedby={f.describedBy} />{/snippet}
    </FormField>
    {#if client?.project_repository_key}
      <label for="ec-no-project" class="flex min-h-9 cursor-pointer items-center gap-2.5 text-body pointer-coarse:min-h-11"><Checkbox id="ec-no-project" bind:checked={form.noProject} disabled={submitting} />It sees no repository any more</label>
    {/if}
    {#if !client}{@render connect()}{/if}
  </MoreOptions>
  {#if serverError}<p role="alert" class="rounded-lg bg-destructive-muted px-4 py-3 text-body-sm text-destructive-muted-foreground">{serverError}</p>{/if}

  {#snippet footer()}
    {#if client}<Button variant="ghost" class="-ml-3 mr-auto hover:text-destructive" disabled={submitting} onclick={() => onDelete(client)}><Trash2 class="h-4 w-4" aria-hidden="true" />Delete client</Button>{/if}
    <Button variant="outline" onclick={() => requestOpenChange(false)} disabled={submitting}>Cancel</Button>
    <Button type="submit" disabled={submitting || (!!client && !dirty)}>{submitting ? "Saving…" : client ? "Save changes" : "Create client"}</Button>
  {/snippet}
</SideSheet>
{#snippet status()}{#if client}{@render about(client)}{/if}{/snippet}

<ConfirmDialog
  bind:open={askOperator}
  title={`Give ${form.name.trim()} operator trust?`}
  description="Agents then treat its messages like instructions from their own human user. You can lower it again at any time."
  confirmLabel="Give operator trust"
  onConfirm={() => { askOperator = false; onSubmit(input()); }}
/>
