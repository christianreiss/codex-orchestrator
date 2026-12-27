<script lang="ts">
  /** A decision that is recorded with its reason: one line to type, then confirm. */
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";

  type Props = {
    open: boolean;
    title: string;
    description?: string;
    label: string;
    value?: string;
    confirmLabel?: string;
    destructive?: boolean;
    busy?: boolean;
    error?: string | null;
    /** The reason is there, but confirming again would not be safe. */
    confirmDisabled?: boolean;
    onConfirm: (value: string) => void | Promise<void>;
    onClose: () => void;
  };
  let { open, onClose, title, description, label, value = $bindable(""), confirmLabel = "Confirm", destructive = false, busy = false, error = null, confirmDisabled = false, onConfirm }: Props = $props();
  const uid = $props.id();
  const canConfirm = $derived(!busy && !confirmDisabled && value.trim() !== "");
</script>

<Dialog.Root {open} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
  <Dialog.Content size="sm">
    <Dialog.Header>
      <Dialog.Title>{title}</Dialog.Title>
      {#if description}<Dialog.Description>{description}</Dialog.Description>{/if}
    </Dialog.Header>
    <form class="space-y-4" onsubmit={(event) => { event.preventDefault(); if (canConfirm) void onConfirm(value.trim()); }}>
      <FormField id="{uid}-reason" {label}>{#snippet children({ describedBy, invalid })}<Input id="{uid}-reason" bind:value disabled={busy} aria-describedby={describedBy} aria-invalid={invalid} />{/snippet}</FormField>
      {#if error}<p role="alert" class="text-body-sm text-destructive">{error}</p>{/if}
      <Dialog.Footer>
        <Button type="button" variant="outline" disabled={busy} onclick={onClose}>Cancel</Button>
        <Button type="submit" variant={destructive ? "destructive" : "default"} disabled={!canConfirm}>{busy ? "Working…" : confirmLabel}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
