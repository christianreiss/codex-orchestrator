<script lang="ts">
  /** The options of a module page in a side sheet: the switch that turns the module on or off for the fleet, then its settings (`children`). */
  import type { Snippet } from "svelte";
  import { ReadOnly, SettingsGroup, SettingsRow, type RowReport } from "#lib/components/page/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";

  type Props = {
    /** The page's title, as in "Git merges options". */
    title: string;
    open: boolean;
    onClose: () => void;
    /** Accessible name of the switch. */
    label: string;
    /** One line: what the module does for the operator. */
    description: string;
    /** Undefined while the state is not known. */
    enabled: boolean | undefined;
    /** How its last change went, or that its state could not be loaded (`rowReport`). */
    report?: RowReport;
    /** The permission that is missing; everything here is read-only then. */
    needs?: string | false;
    onToggle: (enabled: boolean) => void;
    /** What switching it off means. */
    info: Snippet;
    /** Anchor of the switch row. */
    id?: string;
    children?: Snippet;
  };
  let { title, open, onClose, label, description, enabled, report, needs = false, onToggle, info, id, children }: Props = $props();
  const uid = $props.id();
</script>

<Sheet.Root {open} onOpenChange={(next) => { if (!next) onClose(); }}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-6 sm:max-w-xl">
    <Sheet.Header>
      <Sheet.Title>{title} options</Sheet.Title>
      <Sheet.Description class={needs ? undefined : "sr-only"}>{#if needs}<ReadOnly {needs} />{:else}The module and its settings{/if}</Sheet.Description>
    </Sheet.Header>
    <SettingsGroup title="Module" hideTitle>
      <SettingsRow {id} label={title} labelFor="{uid}-switch" {description} {info} {...report}>
        {#snippet control()}<Switch id="{uid}-switch" aria-label={label} disabled={!!needs || enabled === undefined || report?.pending} bind:checked={() => enabled ?? false, () => {}} onCheckedChange={onToggle} />{/snippet}
      </SettingsRow>
    </SettingsGroup>
    {@render children?.()}
  </Sheet.Content>
</Sheet.Root>
