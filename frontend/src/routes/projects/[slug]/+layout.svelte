<script lang="ts">
  /** The frame of one project: its name, the tab's action, About and the rare actions, and the tabs. */
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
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
  import { boardKeys, fetchBoardView } from "#lib/api/board.ts";
  import { archiveProject, fetchProjectSummary, projectKeys, unarchiveProject } from "#lib/api/projects.ts";
  import type { ProjectListResponse } from "#lib/api/types.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { authStore } from "#lib/stores/auth.ts";

  let { children } = $props();
  const SECTIONS: Record<string, string> = { board: "Board", documents: "Documents", reports: "Reports", changelog: "Changelog", slop: "Design review", activity: "Event log" };

  const qc = useQueryClient();
  const frame = provideProjectFrame();
  const slug = $derived(page.params.slug ?? "");
  const tab = $derived(page.url.pathname.split("/").at(-1) ?? "");
  const canManage = $derived($authStore.can("projects.manage"));

  // The lean summary, not `fetchProject`: this query runs on every tab, and the
  // detail response carries every file body (597 KB on one live project).
  const detail = createQuery(() => ({ queryKey: projectKeys.summary(slug), queryFn: () => fetchProjectSummary(slug), enabled: slug.length > 0 }));
  // The board has its own read: its cards stay while the project cannot be read, and without them it says so itself.
  const board = createQuery(() => ({ queryKey: boardKeys.board(slug), queryFn: () => fetchBoardView(slug), enabled: false }));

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
  /** The name the project list knows, until the project itself has answered. */
  const known = $derived(project ? undefined : qc.getQueryData<ProjectListResponse>(projectKeys.list)?.projects.find((entry) => entry.slug === slug)?.title);
  const title = $derived(typeof about.title === "string" && about.title ? about.title : known || slug);
  const failed = $derived(detail.isError && !detail.data);
  const missing = $derived(failed && (detail.error as { status?: number }).status === 404);
  // A project that cannot be read has no tabs or actions worth showing: each would only repeat the refusal.
  const unreadable = $derived(missing || (failed && accessDenied(detail.error) !== null));
</script>

{#snippet archivedLine()}
  <span>Archived <Timestamp value={archivedAt} />. Everything stays readable.</span>
  {#if canManage}<Button variant="link" size="sm" class="h-auto min-h-0 p-0" disabled={archive.isPending} onclick={() => archive.mutate(false)}>Reopen</Button>{/if}
{/snippet}
{#snippet failure()}<StateBlock state={detail.data ? "stale" : "error"} cause={detail.error} message={`Could not ${detail.data ? "refresh" : "load"} the project: ${detail.error?.message}`} onRetry={() => void qc.refetchQueries({ queryKey: projectKeys.detail(slug) })} />{/snippet}

<PageShell {title} at="/projects/{slug}" width={frame.fills ? "full" : "wide"} inlineActions status={archivedAt ? archivedLine : undefined} class={frame.fills ? "chat-workspace h-full md:[&>div]:pb-4" : undefined}>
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
  {:else if unreadable}{@render failure()}
  {:else}
    <ProjectTabsNav {slug} counts={{ reports: project?.counts?.open_reports ?? undefined }} />
    <section aria-labelledby="project-section-heading" class="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
      <h2 id="project-section-heading" class="sr-only">{SECTIONS[tab] ?? "Board"}</h2>
      {#if detail.isError && (tab !== "board" || board.data)}{@render failure()}{/if}
      <!-- The project's failure stands for the tab's own. What is open in the tab stays. -->
      <div class={failed && tab !== "board" ? "hidden" : "contents"}>
        {#if tab === "slop" || tab === "changelog"}{#key tab}<ProjectModuleNotice module={tab} />{/key}{/if}
        <!-- On the board members take part without it. -->
        {#if !canManage && ["documents", "reports", "changelog"].includes(tab)}<ReadOnly needs="projects.manage" />{/if}
        {@render children?.()}
      </div>
    </section>
  {/if}
</PageShell>

<ProjectAboutSheet {slug} bind:open={aboutOpen} />
<DeleteProject {slug} {title} bind:open={deleteOpen} onDeleted={() => void goto(resolve("projects"))} />
