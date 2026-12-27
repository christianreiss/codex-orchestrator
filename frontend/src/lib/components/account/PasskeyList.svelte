<script lang="ts">
  /** Your passkeys: add one, open one to rename it, remove one. With the first one password sign-in ends, with the last one gone it is back. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { tick } from "svelte";
  import { toast } from "svelte-sonner";
  import Fingerprint from "@lucide/svelte/icons/fingerprint";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { accountKeys, deletePasskey, listPasskeys, passkeyRegister, passkeyRegisterOptions, renamePasskey } from "#lib/api/account.ts";
  import type { Passkey } from "#lib/api/types.ts";
  import { registerPasskey } from "#lib/components/account/webauthn.ts";
  import { DraftGuard, EditorForm, IconAction, RowFailure, SettingsGroup, SettingsRow, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";

  const qc = useQueryClient();
  const passkeys = createQuery<Passkey[]>(() => ({ queryKey: accountKeys.passkeys, queryFn: () => listPasskeys() }));
  const refresh = () => qc.invalidateQueries({ queryKey: accountKeys.passkeys });
  const supported = typeof window.PublicKeyCredential !== "undefined";
  const called = (passkey: Passkey) => passkey.name || "Unnamed passkey";

  // Drafts live here and not in the rows: closing a row keeps what was typed.
  let names = $state<Record<number, string>>({});
  let open = $state<Record<number, boolean>>({});
  const dirty = (passkey: Passkey) => names[passkey.id] !== undefined && names[passkey.id]!.trim() !== passkey.name;

  const add = createMutation<{ passkey: Passkey; first: boolean }, Error, void>(() => ({
    mutationFn: async () => {
      const response = await registerPasskey(await passkeyRegisterOptions());
      const first = passkeys.data?.length === 0;
      return { ...(await passkeyRegister({ response })), first };
    },
    onSuccess: async ({ passkey, first }) => {
      toast.success(first ? "Passkey added. Password sign-in is now off." : "Passkey added");
      await refresh();
      // It has no name of its own yet, so its row opens for one.
      open[passkey.id] = true;
      await tick();
      document.getElementById(`passkey-name-${passkey.id}`)?.focus();
    },
  }));
  /** The browser reports a closed prompt as an error; for the person it is a change of mind. */
  const cancelled = $derived(!!add.error && (add.error.name === "NotAllowedError" || /cancel/i.test(add.error.message)));

  const rename = createMutation<unknown, Error, { id: number; name: string }>(() => ({
    mutationFn: ({ id, name }) => renamePasskey(id, name),
    onSuccess: async (_data, { id }) => {
      await refresh();
      delete names[id];
      open[id] = false;
      toast.success("Passkey renamed");
    },
  }));

  let removing = $state.raw<Passkey | null>(null);
  let removeOpen = $state(false);
  const last = $derived(passkeys.data?.length === 1);
  const remove = createMutation<unknown, Error, number>(() => ({
    mutationFn: (id) => deletePasskey(id),
    onSuccess: async () => {
      removeOpen = false;
      toast.success("Passkey removed");
      await refresh();
    },
  }));
</script>

{#snippet used(passkey: Passkey)}{#if passkey.last_used_at}Used <Timestamp value={passkey.last_used_at} />{:else}Never used{/if}{/snippet}

<DraftGuard dirty={(passkeys.data ?? []).some(dirty)} preserveOnSamePath />
<SettingsGroup
  title="Passkeys" loading={passkeys.isPending && "Loading passkeys"} rows={1}
  failed={passkeys.isError && !passkeys.data && { message: `Could not load your passkeys: ${passkeys.error.message}`, cause: passkeys.error, onRetry: () => void passkeys.refetch() }}
>
  {#snippet actions()}<Button variant="outline" size="sm" disabled={!supported || add.isPending} onclick={() => add.mutate()}><Fingerprint class="h-4 w-4" aria-hidden="true" />Add passkey</Button>{/snippet}
  {#if passkeys.isError}<div class="px-4 py-3"><StateBlock state="stale" cause={passkeys.error} message="Could not refresh your passkeys" onRetry={() => void passkeys.refetch()} /></div>{/if}
  {#if !supported}<p class="px-4 py-3 text-body-sm text-warning">This browser cannot use passkeys. A current Chrome, Firefox, Safari or Edge can.</p>
  {:else if cancelled}<p role="status" class="px-4 py-3 text-body-sm">Cancelled. No passkey was added.</p>
  {:else if add.error}<RowFailure class="px-4 py-3" text={`Could not add a passkey: ${add.error.message}`} />{/if}
  {#if passkeys.data?.length}
    <ul class="divide-y" aria-label="Your passkeys">
      {#each passkeys.data as passkey (passkey.id)}
        <li>
          <SettingsRow id="passkey-{passkey.id}" label={called(passkey)} expandable dirty={dirty(passkey)} bind:open={() => open[passkey.id] ?? false, (next) => (open[passkey.id] = next)}>
            {#snippet note()}
              <p class="text-body-sm text-muted-foreground">{#if passkey.created_at}Added <Timestamp value={passkey.created_at} />{/if}<span class="sm:hidden">{passkey.created_at ? " · " : ""}{@render used(passkey)}</span></p>
            {/snippet}
            {#snippet control()}
              <span class="row-actions"><IconAction size="sm" label="Remove {called(passkey)}" onclick={() => { removing = passkey; remove.reset(); removeOpen = true; }}><Trash2 aria-hidden="true" /></IconAction></span>
              <span class="text-body-sm text-muted-foreground max-sm:hidden">{@render used(passkey)}</span>
            {/snippet}
            <EditorForm
              label="Rename {called(passkey)}" dirty={dirty(passkey)} valid={!!names[passkey.id]?.trim()} pending={rename.isPending} error={rename.variables?.id === passkey.id ? rename.error : null}
              onSave={() => rename.mutate({ id: passkey.id, name: names[passkey.id]!.trim() })} onReset={() => { delete names[passkey.id]; rename.reset(); }}
            >
              <FormField id="passkey-name-{passkey.id}" label="Name"><Input id="passkey-name-{passkey.id}" class="sm:max-w-sm" maxlength={255} placeholder="Work laptop" disabled={rename.isPending} bind:value={() => names[passkey.id] ?? passkey.name, (name) => (names[passkey.id] = name)} /></FormField>
            </EditorForm>
          </SettingsRow>
        </li>
      {/each}
    </ul>
  {:else}<p class="px-4 py-3.5 text-body text-muted-foreground">None yet. Fingerprint, face or security key instead of your password.</p>{/if}
</SettingsGroup>

<ConfirmDialog
  bind:open={removeOpen}
  title={`Remove ${removing ? called(removing) : "this passkey"}?`}
  description={last ? "It is your last passkey, so you will sign in with your password again. This cannot be undone." : "It can no longer sign you in. This cannot be undone."}
  confirmLabel="Remove passkey"
  destructive
  busy={remove.isPending}
  error={remove.error ? `Could not remove the passkey: ${remove.error.message}` : null}
  onConfirm={() => { if (removing) remove.mutate(removing.id); }}
/>
