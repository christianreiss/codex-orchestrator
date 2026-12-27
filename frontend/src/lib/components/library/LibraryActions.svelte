<script lang="ts">
  /** The Library header: the one "New …" button, with the import of a skill collection behind it. */
  import Plus from "@lucide/svelte/icons/plus";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import Download from "@lucide/svelte/icons/download";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";

  type Props = { singular: string; canCreate: boolean; onCreate: () => void; onImport?: () => void };
  let { singular, canCreate, onCreate, onImport }: Props = $props();
</script>

{#if canCreate && onImport}
  <div class="inline-flex">
    <Button class="rounded-r-none" onclick={onCreate}><Plus class="h-4 w-4" /> New {singular}</Button>
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>
        {#snippet child({ props })}
          <Button {...props} class="rounded-l-none border-l border-primary-foreground/20 px-1.5" aria-label="More ways to add a {singular}"><ChevronDown class="h-4 w-4" /></Button>
        {/snippet}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end" class="w-60">
        <DropdownMenu.Item onclick={onImport}><Download class="h-4 w-4" /> Import from a repository</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  </div>
{:else if canCreate}
  <Button onclick={onCreate}><Plus class="h-4 w-4" /> New {singular}</Button>
{:else if onImport}
  <!-- Who may not write can still read where imported skills come from. -->
  <Button variant="outline" onclick={onImport}>Imported skills</Button>
{/if}
