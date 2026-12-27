<script lang="ts">
  /** What agents may use in every project: one switch each for coordination, the board, design review and the changelog. */
  import { ReadOnly, SettingsGroup } from "#lib/components/page/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import ProjectModuleRow from "./ProjectModuleRow.svelte";

  let { open = $bindable() }: { open: boolean } = $props();
</script>

<Sheet.Root bind:open>
  <Sheet.Content side="right" class="flex w-full flex-col sm:max-w-md" focusSelf>
    <Sheet.Header>
      <Sheet.Title>Project settings</Sheet.Title>
      <Sheet.Description>What agents may use, in every project.</Sheet.Description>
    </Sheet.Header>
    {#if !$authStore.can("projects.manage")}<ReadOnly needs="projects.manage" />{/if}
    <SettingsGroup title="Modules" hideTitle>
      <ProjectModuleRow module="coordination" />
      <ProjectModuleRow module="board" />
      <ProjectModuleRow module="slop" />
      <ProjectModuleRow module="changelog" />
    </SettingsGroup>
  </Sheet.Content>
</Sheet.Root>
