<script lang="ts">
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { goto } from "$app/navigation";
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Info from "@lucide/svelte/icons/info";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import Archive from "@lucide/svelte/icons/archive";
  import ScrollText from "@lucide/svelte/icons/scroll-text";
  import ArchiveRestore from "@lucide/svelte/icons/archive-restore";
  import { PageShell, StateBlock } from "#lib/components/page/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import ProjectTabsNav from "#lib/components/projects/ProjectTabsNav.svelte";
  import ProjectModuleNotice from "#lib/components/projects/ProjectModuleNotice.svelte";
  import ProjectAboutSheet from "#lib/components/projects/ProjectAboutSheet.svelte";
  import { ApiError } from "#lib/api/client.ts";
  import { archiveProject, deleteProject, fetchProjectSummary, projectKeys, unarchiveProject } from "#lib/api/projects.ts";

  let { children } = $props();

  const qc = useQueryClient();
  const section = $derived(({ board: "Board", documents: "Documents", reports: "Reports", changelog: "Changelog", slop: "Design review", activity: "Event log" } as Record<string, string>)[page.url.pathname.split("/").at(-1) ?? ""] ?? "Board");
  const slug = $derived(page.params.slug ?? "");

  // The lean summary, not `fetchProject`: this query runs on every tab, and the
  // detail response carries every file body (597 KB on one live project).
  const detail = createQuery(
    () => ({ queryKey: projectKeys.summary(slug), queryFn: () => fetchProjectSummary(slug), enabled: slug.length > 0 }),
  );

  let confirmOpen = $state(false);
  let aboutOpen = $state(false);

  const deleteMutation = createMutation(() => ({
    mutationFn: () => deleteProject(slug),
    onSuccess: () => {
      toast.success(`Deleted project ${slug}`);
      void qc.invalidateQueries({ queryKey: projectKeys.list });
      void qc.removeQueries({ queryKey: projectKeys.detail(slug) });
      void goto(resolve("projects"));
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : "Could not delete project"),
  }));

  // Archiving is reversible and keeps the project readable, so unlike Delete it needs no confirmation.
  const archiveMutation = createMutation(() => ({
    mutationFn: (archive: boolean) => (archive ? archiveProject(slug) : unarchiveProject(slug)),
    onSuccess: (_data, archive) => {
      toast.success(archive ? `Archived ${slug}` : `Reopened ${slug}`);
      void qc.invalidateQueries({ queryKey: projectKeys.list });
      void qc.invalidateQueries({ queryKey: projectKeys.detail(slug) });
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : "Could not change archive state"),
  }));

  const project = $derived(detail.data?.project);
  const archivedAt = $derived(project?.archived_at ?? null);
  const about = $derived((project?.about ?? {}) as Record<string, unknown>);
  const title = $derived(typeof about.title === "string" && about.title ? about.title : slug);
  const blurb = $derived(typeof about.description === "string" ? about.description : "");
  // Only a count the operator has to act on earns a tab badge: open bugs, issues and features
  // (D-16); notes and test results are read, never counted.
  const counts = $derived({ reports: project?.counts?.open_reports ?? undefined });
  const tab = $derived(page.url.pathname.split("/").at(-1) ?? "");
  // The board says it is switched off in its own page state (it cannot be read then).
  const offModule = $derived(tab === "slop" ? "slop" : tab === "changelog" ? "changelog" : null);
</script>

<PageShell {title} width="wide" description={blurb || (slug !== title ? slug : undefined)}>
  {#snippet actions()}
    {#if archivedAt}<Badge variant="outline">Archived</Badge>{/if}
    <Button variant="outline" size="sm" onclick={() => (aboutOpen = true)}><Info class="h-4 w-4" /> About</Button>
    <DropdownMenu.Root>
      <DropdownMenu.Trigger
        class="inline-flex h-8 items-center justify-center gap-2 rounded-md border border-input bg-card px-2.5 text-body-sm font-medium transition-colors hover:bg-accent disabled:opacity-50"
        disabled={!detail.data}
      >
        <Ellipsis class="h-4 w-4" /> More
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end" class="w-56">
        <DropdownMenu.Item onclick={() => archiveMutation.mutate(!archivedAt)} disabled={archiveMutation.isPending}>
          {#if archivedAt}<ArchiveRestore class="h-4 w-4" /> Reopen project{:else}<Archive class="h-4 w-4" /> Archive project{/if}
        </DropdownMenu.Item>
        <DropdownMenu.Item onclick={() => void goto(resolve(`projects/${encodeURIComponent(slug)}/activity`))}>
          <ScrollText class="h-4 w-4" /> Event log (advanced)
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item onclick={() => (confirmOpen = true)} class="text-destructive focus:bg-destructive-muted focus:text-destructive">
          <Trash2 class="h-4 w-4" /> Delete project
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  {/snippet}

  {#if detail.isError}
    <StateBlock state="error" cause={detail.error} message={detail.error instanceof ApiError ? detail.error.message : "Could not load project"} onRetry={() => void detail.refetch()} />
  {/if}

  <ProjectTabsNav {slug} {counts} />

  <section aria-labelledby="project-section-heading" class="min-w-0 space-y-4">
    <!-- The selected tab already names the section; the heading stays for screen readers. -->
    <h2 id="project-section-heading" class="sr-only">{section}</h2>
    {#if offModule}{#key offModule}<ProjectModuleNotice module={offModule} />{/key}{/if}
    {@render children?.()}
  </section>
</PageShell>

<ProjectAboutSheet {slug} bind:open={aboutOpen} />

<ConfirmDialog
  bind:open={confirmOpen}
  title="Delete project?"
  description="This permanently removes {slug} and all of its notes, board cards, files, and reports."
  confirmLabel="Delete project"
  destructive
  busy={deleteMutation.isPending}
  onConfirm={() => deleteMutation.mutate()}
/>
