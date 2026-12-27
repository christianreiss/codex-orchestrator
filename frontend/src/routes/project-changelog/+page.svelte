<script lang="ts">
  /** Every project's changelog in one timeline. Outside /projects/… so it cannot shadow a project's slug. */
  import { PageShell } from "#lib/components/page/index.ts";
  import ChangelogTimeline from "#lib/components/projects/changelog/ChangelogTimeline.svelte";
  import ProjectModuleNotice from "#lib/components/projects/ProjectModuleNotice.svelte";
</script>

<PageShell title="Changelog">
  <ProjectModuleNotice module="changelog" />
  <ChangelogTimeline />
</PageShell>
