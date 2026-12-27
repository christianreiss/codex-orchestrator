<script lang="ts">
  /**
   * The options button of a module page: it holds the switch that turns the whole module on or off for
   * the fleet. A rare choice with a wide effect, so it takes a second step instead of a switch beside
   * the title; a module that is off says so on the page itself.
   */
  import Settings2 from "@lucide/svelte/icons/settings-2";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";

  type Props = { title: string; label: string; checked: boolean; disabled?: boolean; disabledReason?: string; hint?: string; onChange: (next: boolean) => void };
  let { title, label, checked, disabled = false, disabledReason, hint, onChange }: Props = $props();
  const id = $props.id();
</script>

<Popover.Root>
  <Popover.Trigger class="grid h-9 w-9 shrink-0 place-items-center rounded-md text-muted-foreground outline-hidden transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-secondary" aria-label="{title} options" title="Options">
    <Settings2 class="h-4 w-4" aria-hidden="true" />
  </Popover.Trigger>
  <Popover.Content align="end" class="w-80">
    <div class="flex items-center justify-between gap-4">
      <label for={id} class="min-w-0 text-body font-medium">{label}</label>
      <Switch {id} bind:checked={() => checked, () => {}} {disabled} onCheckedChange={onChange} aria-label={label} aria-describedby={hint || disabledReason ? `${id}-hint` : undefined} />
    </div>
    {#if (disabled && disabledReason) || hint}<p id="{id}-hint" class="mt-1 text-body-sm text-muted-foreground">{disabled && disabledReason ? disabledReason : hint}</p>{/if}
  </Popover.Content>
</Popover.Root>
