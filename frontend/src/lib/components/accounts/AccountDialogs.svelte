<script lang="ts" module>
  import type { ProviderAccount } from "#lib/api/accounts.ts";
  import type { Engine } from "#lib/constants/engines.ts";
  export type AccountDialog =
    | { kind: "add"; signIn?: boolean; engine?: Engine }
    | { kind: "replace" | "renew" | "rename" | "remove" | "pause" | "quota" | "drain" | "stopDrain" | "cvp"; account: ProviderAccount };
</script>

<script lang="ts">
  /** Every dialog of the Accounts page: credentials in a side sheet, single questions and small forms in a dialog. */
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { MoreOptions } from "#lib/components/page/index.ts";
  import SeedAuthPanel from "#lib/components/setup/SeedAuthPanel.svelte";
  import { ENGINE_META } from "#lib/constants/engines.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import { displayName, signInName } from "./account-state";
  import AccountQuota from "./AccountQuota.svelte";
  import DrainForm from "./DrainForm.svelte";
  import MythosAccess from "./MythosAccess.svelte";

  type Props = {
    dialog: AccountDialog | null;
    /** The engine a new account starts with: the one whose tab is open. */
    defaultEngine?: Engine;
    busy: boolean;
    /** This dialog's own request is under way: it stays until the answer is there. */
    sending: boolean;
    onClose: () => void;
    onRename: (account: ProviderAccount, label: string) => void;
    onRemove: (account: ProviderAccount) => void;
    /** Pause the account (after this dialog's confirmation). */
    onPause: (account: ProviderAccount) => void;
    onStored: (outcome: "verified" | "pending" | "failed") => void;
    onDrain: (account: ProviderAccount, input: { target_percent: number; overdrive: boolean }) => void;
    onStopDrain: (account: ProviderAccount) => void;
    /** The last drain request's failure, shown beside the form. */
    drainError: string | null;
    /** Why the last Pause, Rename or Remove did not happen, in the dialog that asked for it. */
    error: string | null;
    /** The listed accounts: an open dialog follows its account's live state. */
    accounts: readonly ProviderAccount[];
  };
  let { dialog, defaultEngine, busy, sending, onClose, onRename, onRemove, onPause, onStored, onDrain, onStopDrain, drainError, error, accounts }: Props = $props();

  // A closing dialog keeps its content until it has left.
  let shown = $state.raw<AccountDialog | null>(null);
  let label = $state("");
  let newName = $state("");
  $effect.pre(() => {
    if (!dialog || dialog === shown) return;
    shown = dialog;
    label = "";
    newName = dialog.kind === "rename" ? dialog.account.label : "";
  });
  const opened = $derived(shown && shown.kind !== "add" ? shown.account : null);
  const account = $derived(accounts.find((entry) => entry.id === opened?.id) ?? opened);
  const name = $derived(account ? displayName(account) : "");
  const sessions = $derived(account?.sessions.length ?? 0);

  const credentials = $derived(shown?.kind === "add" || shown?.kind === "replace" || shown?.kind === "renew" ? shown : null);
  const credentialsOpen = $derived(dialog?.kind === "add" || dialog?.kind === "replace" || dialog?.kind === "renew");
  const engine = $derived<Engine | null>(account?.engine ?? (shown?.kind === "add" ? shown.engine ?? null : null));
  const title = $derived(
    account && shown?.kind === "renew" ? `Sign in as ${signInName(account)}`
      : account ? `Replace ${account.label} credentials`
        : engine ? `Add ${ENGINE_META[engine].label} account` : "Add account",
  );
  const close = (open: boolean) => { if (!open && !sending) onClose(); };
  let quotaDirty = $state(false);
  const closeQuota = async (open: boolean) => { if (!open && (!quotaDirty || (await askDiscard(`Discard the changes to the quota policy of ${name}?`)))) onClose(); };
</script>

<Sheet.Root bind:open={() => credentialsOpen, close}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-5 max-sm:max-w-none sm:max-w-xl">
    <Sheet.Header>
      <Sheet.Title class="[overflow-wrap:anywhere]">{title}</Sheet.Title>
      {#if account && shown?.kind === "renew" && name !== signInName(account)}<Sheet.Description>For the account “{name}”.</Sheet.Description>{/if}
    </Sheet.Header>
    <!-- Keyed on the opening: nobody finds credentials an earlier one pasted. -->
    {#key credentials}
      {#if credentials}
        <SeedAuthPanel
          allowedEngines={engine ? [engine] : undefined}
          defaultEngine={engine ?? defaultEngine}
          accountId={account?.id}
          accountLabel={account ? undefined : label.trim() || undefined}
          accountManagement
          preferSignIn={credentials.kind === "renew" || (credentials.kind === "add" && credentials.signIn === true)}
          accountName={account ? name : undefined}
          accountEmail={account?.provider_email ?? account?.email ?? null}
          {onStored}
        />
        {#if credentials.kind === "add"}
          <MoreOptions summary={label.trim() || undefined}>
            <FormField id="account-label" label="Account name" hint="Set it before you sign in. Without one, the list shows the e-mail.">
              {#snippet children(field)}<Input id="account-label" bind:value={label} maxlength={191} autocomplete="off" aria-describedby={field.describedBy} />{/snippet}
            </FormField>
          </MoreOptions>
        {/if}
      {/if}
    {/key}
  </Sheet.Content>
</Sheet.Root>

<Dialog.Root bind:open={() => dialog?.kind === "rename", close}>
  <Dialog.Content size="sm">
    <form class="space-y-4" novalidate onsubmit={(event) => { event.preventDefault(); if (opened && newName.trim()) onRename(opened, newName.trim()); else void focusInvalid(event.currentTarget); }}>
      <Dialog.Header><Dialog.Title>Rename account</Dialog.Title></Dialog.Header>
      <FormField id="account-new-name" label="Account name" error={newName.trim() ? error ?? undefined : "Give the account a name."}>
        {#snippet children(field)}<Input id="account-new-name" bind:value={newName} maxlength={191} autocomplete="off" aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}
      </FormField>
      <Dialog.Footer>
        <Button type="button" variant="outline" disabled={sending} onclick={onClose}>Cancel</Button>
        <Button type="submit" disabled={busy || newName.trim() === opened?.label}>Save name</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={() => dialog?.kind === "quota", closeQuota}>
  <Dialog.Content size="lg">
    <Dialog.Header><Dialog.Title>Quota policy of {name}</Dialog.Title></Dialog.Header>
    {#if account}{#key shown}<AccountQuota {account} bind:dirty={quotaDirty} />{/key}{/if}
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={() => dialog?.kind === "cvp", close}>
  <Dialog.Content size="md">
    <Dialog.Header><Dialog.Title>Mythos access of {name}</Dialog.Title></Dialog.Header>
    {#if account}{#key shown}<MythosAccess {account} />{/key}{/if}
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={() => dialog?.kind === "drain", close}>
  <Dialog.Content size="md" onOpenAutoFocus={(event) => { event.preventDefault(); document.getElementById("drain-target")?.focus(); }}>
    {#if account}{#key shown}<DrainForm {account} {accounts} {busy} error={drainError} onDrain={(input) => onDrain(account, input)} onCancel={onClose} />{/key}{/if}
  </Dialog.Content>
</Dialog.Root>

<ConfirmDialog
  bind:open={() => dialog?.kind === "pause", close}
  title={`Pause ${name}?`}
  description={`New sessions stop using this account. ${sessions ? `Its ${sessions === 1 ? "running session moves" : `${sessions} running sessions move`} to another account with a proven sign-in; without one ${sessions === 1 ? "it stays" : "they stay"}.` : "No session is using it right now."}`}
  confirmLabel="Pause account"
  {busy}
  error={error && `Could not pause it: ${error}`}
  onConfirm={() => { if (opened) onPause(opened); }}
/>

<ConfirmDialog
  bind:open={() => dialog?.kind === "stopDrain", close}
  title={`Stop the drain of ${name}?`}
  description="New sessions use every account again. Its running sessions go back to the other accounts as soon as they can switch, and none move here again for at least 15 minutes."
  confirmLabel="Stop drain"
  {busy}
  error={drainError}
  onConfirm={() => { if (opened) onStopDrain(opened); }}
/>

<ConfirmDialog
  bind:open={() => dialog?.kind === "remove", close}
  title={`Remove “${account?.label ?? ""}”?`}
  description={`New sessions stop using this account at once. Its credentials are retired once ${sessions ? `its ${sessions === 1 ? "running session has" : `${sessions} running sessions have`} finished` : "no session uses them"}.`}
  confirmLabel="Remove account"
  destructive
  {busy}
  error={error && `Could not remove it: ${error}`}
  onConfirm={() => { if (opened) onRemove(opened); }}
/>
