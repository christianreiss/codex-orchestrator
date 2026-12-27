<script lang="ts">
  /** Light, dark or the system's choice: one visible button; its glyph is the current choice. */
  import Monitor from "@lucide/svelte/icons/monitor";
  import Moon from "@lucide/svelte/icons/moon";
  import Sun from "@lucide/svelte/icons/sun";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { themeStore } from "#lib/stores/theme.ts";
  import { cn } from "#lib/utils/cn.ts";
  import type { AppearanceControl } from "./appearance.svelte";

  let { appearance, class: className }: { appearance: AppearanceControl; class?: string } = $props();
  const CHOICES = [
    { value: "light", label: "Light", icon: Sun },
    { value: "dark", label: "Dark", icon: Moon },
    { value: "system", label: "System", icon: Monitor },
  ] as const;
  const current = $derived(CHOICES.find((choice) => choice.value === $themeStore) ?? CHOICES[2]);
  const Icon = $derived(current.icon);
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger aria-label="Appearance: {current.label}" title="Appearance: {current.label}" class={cn("grid h-9 w-9 shrink-0 place-items-center rounded-md text-muted-foreground outline-hidden transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-foreground/5", className)}>
    <Icon class="h-4 w-4" aria-hidden="true" />
  </DropdownMenu.Trigger>
  <DropdownMenu.Content side="top" align="end" class="w-40">
    <DropdownMenu.RadioGroup value={$themeStore} onValueChange={(value) => appearance.choose(value)} aria-label="Appearance">
      {#each CHOICES as choice (choice.value)}
        <DropdownMenu.RadioItem value={choice.value} disabled={appearance.pending}><choice.icon class="h-4 w-4 text-muted-foreground" aria-hidden="true" />{choice.label}</DropdownMenu.RadioItem>
      {/each}
    </DropdownMenu.RadioGroup>
  </DropdownMenu.Content>
</DropdownMenu.Root>
