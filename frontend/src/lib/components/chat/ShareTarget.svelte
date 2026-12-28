<script lang="ts">
  /** Which fleet project a chat project is shared through, and what sharing means. Empty: a new one. */
  import { createQuery } from "@tanstack/svelte-query";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { fetchProjects, projectKeys } from "#lib/api/projects.ts";

  let { value = $bindable() }: { value: string } = $props();
  const projects = createQuery(() => ({ queryKey: projectKeys.list, queryFn: fetchProjects }));
</script>

<div class="space-y-2">
  <SimpleSelect aria-label="Fleet project" class="w-full" bind:value
    options={[{ value: "", label: "A new fleet project" }, ...(projects.data?.projects ?? []).map((project) => ({ value: project.slug, label: project.title || project.slug }))]} />
  {#if projects.isError && !projects.data}<p class="text-body-sm text-destructive">Could not load the others. <button type="button" class="link" onclick={() => void projects.refetch()}>Retry</button></p>{/if}
  <p class="text-body-sm">Agents on every host can read and change its files and instructions.</p>
</div>
