<script lang="ts">
  /** One line: whether agents share this project, and the way there and back. */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { chatApi, chatKeys, type Project, type ProjectDetail, type Renamed } from "#lib/api/chat.ts";
  import ShareTarget from "./ShareTarget.svelte";

  let { project }: { project: Project } = $props();
  const qc = useQueryClient();
  const list = createQuery(() => ({ queryKey: chatKeys.projects, queryFn: chatApi.projects }));
  const fleet = $derived(project.fleet);
  const title = $derived(fleet?.title || fleet?.slug || "");

  let asking = $state<"share" | "stop" | null>(null);
  let target = $state("");
  let busy = $state(false);
  let problem = $state("");
  let renamed = $state<Renamed[]>([]);
  function ask(what: "share" | "stop") {
    asking = what;
    target = problem = "";
  }
  async function run(change: () => Promise<{ project: Project; renamed?: Renamed[] }>) {
    busy = true;
    problem = "";
    try {
      const done = await change();
      renamed = done.renamed ?? [];
      qc.setQueryData<ProjectDetail>(chatKeys.project(project.id), (old) => old && { ...old, project: { ...old.project, ...done.project } });
      await Promise.all([qc.invalidateQueries({ queryKey: chatKeys.project(project.id) }), qc.invalidateQueries({ queryKey: chatKeys.projects })]);
      asking = null;
    } catch (cause) {
      problem = cause instanceof Error ? cause.message : "The server refused.";
    }
    busy = false;
  }
</script>

{#if fleet || list.data?.can_connect}
  <div class="space-y-1">
    <div class="flex min-h-9 flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <p class="min-w-0 text-body-sm text-muted-foreground [overflow-wrap:anywhere]">
        {#if !fleet}Only you use this project.
        {:else if fleet.state === "missing"}The fleet project was deleted, and its files and instructions with it.
        {:else if fleet.state === "off"}Shared with agents. You cannot read its fleet project right now.
        {:else}Shared with agents · <a class="link" href={resolve(`projects/${encodeURIComponent(fleet.slug!)}`)}>{title}</a>{fleet.state === "archived" ? " · archived" : ""}{/if}
      </p>
      {#if !fleet}<Button variant="outline" size="sm" class="pointer-coarse:min-h-11" onclick={() => ask("share")}>Share with agents…</Button>
      {:else if fleet.state !== "off"}<Button variant="outline" size="sm" class="pointer-coarse:min-h-11" onclick={() => ask("stop")}>Stop sharing…</Button>{/if}
    </div>
    {#if renamed.length}
      <p class="text-body-sm [overflow-wrap:anywhere]" role="status">Some names were taken: {renamed.map(({ from, to }) => `${from} is now ${to}`).join(", ")}.</p>
    {/if}
  </div>
{/if}

<ConfirmDialog bind:open={() => asking === "share", (next) => { if (!next) asking = null; }} title="Share this project with agents?"
  description="Its files and instructions move to a fleet project. What is there already stays." confirmLabel="Share project" busyLabel="Sharing…" {busy} error={problem}
  onConfirm={() => run(() => chatApi.shareProject(project.id, target))}>
  <ShareTarget bind:value={target} />
</ConfirmDialog>
<ConfirmDialog bind:open={() => asking === "stop", (next) => { if (!next) asking = null; }} title="Stop sharing with agents?"
  description={fleet?.state === "missing" ? `“${project.name}” goes on without files and instructions.` : `Files and instructions are copied back into “${project.name}”. The fleet project “${title}” keeps its own.`}
  confirmLabel="Stop sharing" {busy} error={problem} onConfirm={() => run(() => chatApi.unshareProject(project.id))} />
