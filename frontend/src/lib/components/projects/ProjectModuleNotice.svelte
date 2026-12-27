<script lang="ts">
  /**
   * Says on a project's tab that its module is off: the tab stays readable, so an empty one would
   * otherwise look like "no work yet". Nothing shows while the state is unknown or the module is on.
   */
  import { createQuery } from "@tanstack/svelte-query";
  import { Notice } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ProjectSettingsSheet from "./ProjectSettingsSheet.svelte";
  import { PROJECT_MODULES, type ProjectModule } from "./project-modules.ts";

  let { module }: { module: ProjectModule } = $props();
  const spec = $derived(PROJECT_MODULES[module]);
  const stored = createQuery(() => ({ queryKey: spec.key, queryFn: spec.load }));
  let settingsOpen = $state(false);
</script>

{#if spec.notice && stored.data && !stored.data.enabled}
  <div role="status">
    <Notice title={spec.notice.title} description={spec.notice.description}>
      {#snippet action()}<Button variant="outline" size="sm" onclick={() => (settingsOpen = true)}>Project settings</Button>{/snippet}
    </Notice>
  </div>
  <ProjectSettingsSheet bind:open={settingsOpen} />
{/if}
