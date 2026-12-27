<script lang="ts">
  /**
   * A setting a host takes from the fleet or decides for itself. The first choice names what the fleet
   * does today, so "Fleet default" says what it means here. It saves at once, like a switch.
   */
  import type { Snippet } from "svelte";
  import { notSaved, SettingsRow } from "#lib/components/page/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";

  type Props = {
    label: string;
    /** The host's own choice; null or none follows the fleet. */
    value: boolean | null | undefined;
    /** What the fleet does; undefined while it is not known. */
    fleet?: boolean;
    save: (value: boolean | null) => Promise<unknown>;
    description?: string;
    disabled?: boolean;
    info?: Snippet;
  };
  let { label, value, fleet, save, description, disabled = false, info }: Props = $props();

  const options = $derived([
    { value: "fleet", label: fleet === undefined ? "Fleet default" : `Fleet default (${fleet ? "on" : "off"})` },
    { value: "on", label: "On" },
    { value: "off", label: "Off" },
  ]);
  let pending = $state(false);
  let saved = $state(false);
  let error = $state<string | null>(null);
  let asked = $state("fleet");
  async function change(next: string): Promise<void> {
    asked = next; pending = true; saved = false; error = null;
    try { await save(next === "fleet" ? null : next === "on"); saved = true; }
    catch (err) { error = notSaved(err); }
    finally { pending = false; }
  }
</script>

<SettingsRow {label} {description} {info} {pending} {saved} {error} onRetry={() => void change(asked)}>
  {#snippet control()}<SimpleSelect aria-label={label} value={value == null ? "fleet" : value ? "on" : "off"} {options} disabled={disabled || pending} onValueChange={(next) => void change(next)} />{/snippet}
</SettingsRow>
