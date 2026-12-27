<script lang="ts">
  /** The frame of one project: its name, the tab's action, About and the rare actions, and the tabs. */
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { MediaQuery } from "svelte/reactivity";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Archive from "@lucide/svelte/icons/archive";
  import ArchiveRestore from "@lucide/svelte/icons/archive-restore";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import History from "@lucide/svelte/icons/history";
  import Info from "@lucide/svelte/icons/info";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { IconAction, PageShell, ReadOnly, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import DeleteProject from "#lib/components/projects/DeleteProject.svelte";
  import ProjectAboutSheet from "#lib/components/projects/ProjectAboutSheet.svelte";
  import ProjectModuleNotice from "#lib/components/projects/ProjectModuleNotice.svelte";
  import ProjectTabsNav from "#lib/components/projects/ProjectTabsNav.svelte";
  import { provideProjectFrame } from "#lib/components/projects/project-frame.svelte.ts";
  import { accessDenied } from "#lib/api/access-denied.ts";
  import { archiveProject, fetchProjectSummary, projectKeys, unarchiveProject } from "#lib/api/projects.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { authStore } from "#lib/stores/auth.ts";

  let { children } = $props();
  const SECTIONS: Record<string, string> = { board: "Board", documents: "Documents", reports: "Reports", changelog: "Changelog", slop: "Design review", activity: "Event log" };

  const qc = useQueryClient();
  const frame = provideProjectFrame();
  const phone = new MediaQuery("max-width: 639px");
  const slug = $derived(page.params.slug ?? "");
  const tab = $derived(page.url.pathname.split("/").at(-1) ?? "");
  const canManage = $derived($authStore.can("projects.manage"));

  // The lean summary, not `fetchProject`: this query runs on every tab, and the
  // detail response carries every file body (597 KB on one live project).
  const detail = createQuery(() => ({ queryKey: projectKeys.summary(slug), queryFn: () => fetchProjectSummary(slug), enabled: slug.length > 0 }));

  let deleteOpen = $state(false);
  let aboutOpen = $state(false);

  // Archiving is reversible and keeps the project readable, so unlike Delete it needs no confirmation.
  const archive = createMutation(() => ({
    mutationFn: (away: boolean) => (away ? archiveProject(slug) : unarchiveProject(slug)),
    onSuccess: (_data, away) => {
      toast.success(away ? `Archived ${slug}` : `Reopened ${slug}`);
      void qc.invalidateQueries({ queryKey: projectKeys.list });
      void qc.invalidateQueries({ queryKey: projectKeys.detail(slug) });
    },
  }));

  const project = $derived(detail.data?.project);
  const archivedAt = $derived(project?.archived_at ?? null);
  const about = $derived((project?.about ?? {}) as Record<string, unknown>);
  const title = $derived(typeof about.title === "string" && about.title ? about.title : slug);
  const blurb = $derived(typeof about.description === "string" && about.description.length <= 100 && !phone.current ? about.description : undefined);
  const missing = $derived(detail.isError && !detail.data && (detail.error as { status?: number }).status === 404);
  // A project that cannot be read has no tabs or actions worth showing: each would only repeat the refusal.
  const unreadable = $derived(missing || (detail.isError && !detail.data && accessDenied(detail.error) !== null));
</script>

{#snippet archivedLine()}
  <span>Archived <Timestamp value={archivedAt} />. Everything stays readable.</span>
  {#if canManage}<Button variant="link" size="sm" class="h-auto min-h-0 p-0" disabled={archive.isPending} onclick={() => archive.mutate(false)}>Reopen</Button>{/if}
{/snippet}

<PageShell {title} at="/projects/{slug}" width={frame.fills ? "full" : "wide"} inlineActions description={blurb} status={archivedAt ? archivedLine : undefined} class={frame.fills ? "chat-workspace h-full md:[&>div]:pb-4" : undefined}>
  {#snippet actions()}
    {#if !unreadable}
      <IconAction label="About" class="max-sm:hidden" onclick={() => (aboutOpen = true)}><Info aria-hidden="true" /></IconAction>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger disabled={!detail.data}>
          {#snippet child({ props })}<Button {...props} variant="ghost" size="icon" class="pointer-coarse:h-11 pointer-coarse:w-11" aria-label="More" title="More"><Ellipsis class="h-4 w-4" aria-hidden="true" /></Button>{/snippet}
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end" class="w-52">
          <DropdownMenu.Item class="sm:hidden" onclick={() => (aboutOpen = true)}><Info aria-hidden="true" /> About</DropdownMenu.Item>
          {@render frame.menu?.()}
          <DropdownMenu.Item onclick={() => void goto(resolve(`projects/${encodeURIComponent(slug)}/activity`))}><History aria-hidden="true" /> Event log</DropdownMenu.Item>
          <DropdownMenu.Item disabled={!canManage || archive.isPending} title={canManage ? undefined : readOnlyReason("projects.manage")} onclick={() => archive.mutate(!archivedAt)}>
            {#if archivedAt}<ArchiveRestore aria-hidden="true" /> Reopen project{:else}<Archive aria-hidden="true" /> Archive project{/if}
          </DropdownMenu.Item>
          <DropdownMenu.Separator />
          <DropdownMenu.Item disabled={!canManage} title={canManage ? undefined : readOnlyReason("projects.manage")} onclick={() => (deleteOpen = true)} class="text-destructive focus:bg-destructive-muted focus:text-destructive [&>svg:first-child]:text-destructive"><Trash2 aria-hidden="true" /> Delete project</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
      {@render frame.action?.()}
    {/if}
  {/snippet}

  {#if missing}
    <StateBlock state="empty" message="This project does not exist" description="It was deleted, or the address is wrong.">
      {#snippet action()}<Button variant="outline" href={resolve("projects")}>All projects</Button>{/snippet}
    </StateBlock>
  {:else if detail.isError}<StateBlock state={detail.data ? "stale" : "error"} cause={detail.error} message={`Could not ${detail.data ? "refresh" : "load"} the project: ${detail.error.message}`} onRetry={() => void detail.refetch()} />{/if}
  {#if !unreadable}
    <ProjectTabsNav {slug} counts={{ reports: project?.counts?.open_reports ?? undefined }} />
    <section aria-labelledby="project-section-heading" class="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
      <!-- The selected tab names its section; only the event log, which is no tab, needs to say so. -->
      <h2 id="project-section-heading" class={tab === "activity" ? "text-h2" : "sr-only"}>{SECTIONS[tab] ?? "Board"}</h2>
      {#if tab === "slop" || tab === "changelog"}{#key tab}<ProjectModuleNotice module={tab} />{/key}{/if}
      <!-- On the board members take part without it. -->
      {#if !canManage && ["documents", "reports", "changelog"].includes(tab)}<ReadOnly needs="projects.manage" />{/if}
      {@render children?.()}
    </section>
  {/if}
</PageShell>

<ProjectAboutSheet {slug} bind:open={aboutOpen} />
<DeleteProject {slug} {title} bind:open={deleteOpen} onDeleted={() => void goto(resolve("projects"))} />
