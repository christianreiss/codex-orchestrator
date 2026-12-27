<script lang="ts">
  /** A project's changelog: what agents and operators changed here, and why. */
  import { page } from "$app/state";
  import ChangelogTimeline from "#lib/components/projects/changelog/ChangelogTimeline.svelte";
  import ProjectAction from "#lib/components/projects/ProjectAction.svelte";
  import ProjectAddButton from "#lib/components/projects/ProjectAddButton.svelte";
  import { authStore } from "#lib/stores/auth.ts";

  const slug = $derived(page.params.slug ?? "");
  const canWrite = $derived($authStore.can("projects.manage"));
  let writing = $state(false);
</script>

{#if canWrite}<ProjectAction><ProjectAddButton label="New entry" onclick={() => (writing = true)} /></ProjectAction>{/if}
{#key slug}<ChangelogTimeline {slug} bind:writing />{/key}
