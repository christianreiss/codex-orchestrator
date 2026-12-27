<script lang="ts">
  /** One switch of this host as a settings row. It saves at once; the row reports the save beside the switch. */
  import type { Snippet } from "svelte";
  import { notSaved, SettingsRow } from "#lib/components/page/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { isConfirmCancelled } from "#lib/components/ui/confirm-gate.svelte.ts";

  type Props = {
    label: string;
    checked: boolean;
    /** Saves the new value. Rejecting with `ConfirmCancelled` means the operator changed their mind. */
    save: (value: boolean) => Promise<unknown>;
    description?: string;
    disabled?: boolean;
    ariaLabel?: string;
    note?: Snippet;
    info?: Snippet;
    id?: string;
    testId?: string;
  };
  let { label, checked, save, description, disabled = false, ariaLabel, note, info, id, testId }: Props = $props();

  let pending = $state(false);
  let saved = $state(false);
  let error = $state<string | null>(null);
  let asked = $state(false);
  async function change(value: boolean): Promise<void> {
    asked = value; pending = true; saved = false; error = null;
    try { await save(value); saved = true; }
    catch (err) { if (!isConfirmCancelled(err)) error = notSaved(err); }
    finally { pending = false; }
  }
</script>

<SettingsRow {id} {testId} {label} {description} {note} {info} {pending} {saved} {error} onRetry={() => void change(asked)}>
  <!-- Controlled: the switch shows what the server stores, so a cancelled question or a failed save leaves it where it was. -->
  {#snippet control()}<Switch bind:checked={() => checked ?? false, () => {}} disabled={disabled || pending} aria-label={ariaLabel ?? label} onCheckedChange={(value) => void change(value)} />{/snippet}
</SettingsRow>
