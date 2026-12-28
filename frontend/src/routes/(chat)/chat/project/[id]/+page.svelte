<script lang="ts">
  import { page } from "$app/state";
  import ProjectPage from "#lib/components/chat/ProjectPage.svelte";
</script>

{#key page.params.id}
  <ProjectPage id={page.params.id!} />
{/key}
