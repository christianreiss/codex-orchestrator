<script lang="ts">
  /**
   * Says so when the module behind a project tab is switched off. The admin can
   * still read the tab, so without this an empty tab looks like "no work yet"
   * when it means "agents cannot create any". Renders nothing while the state
   * is unknown or the module is on.
   */
  import { createQuery } from "@tanstack/svelte-query";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ModuleOffNotice from "#lib/components/feedback/ModuleOffNotice.svelte";
  import ProjectSettingsSheet from "./ProjectSettingsSheet.svelte";
  import { fetchBoardState, fetchChangelogState, fetchSlopState, projectKeys } from "#lib/api/projects.ts";

  type Module = "board" | "slop" | "changelog";
  let { module }: { module: Module } = $props();

  const MODULES = {
    board: { key: projectKeys.boardState, load: fetchBoardState, text: "The project board is off. Agents cannot claim or move cards; the board stays readable." },
    slop: { key: projectKeys.slopState, load: fetchSlopState, text: "Design review is off. Agents cannot create review jobs; existing jobs stay readable until they expire." },
    changelog: { key: projectKeys.changelogState, load: fetchChangelogState, text: "The changelog is off. Agents cannot add entries; existing entries stay readable." },
  } as const;

  const moduleState = createQuery(() => ({ queryKey: [...MODULES[module].key], queryFn: MODULES[module].load }));
  let settingsOpen = $state(false);
</script>

{#if moduleState.data && moduleState.data.enabled === false}
  <ModuleOffNotice>
    {MODULES[module].text}
    <Button variant="link" size="sm" class="h-auto p-0 align-baseline" onclick={() => (settingsOpen = true)}>Open project settings</Button>
  </ModuleOffNotice>
  <ProjectSettingsSheet bind:open={settingsOpen} />
{/if}
