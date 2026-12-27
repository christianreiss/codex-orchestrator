<script lang="ts">
  /** One workflow (pattern "Detail"): the goal and how to know it is reached, the work as a sequence, what is asked before a run. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import Archive from "@lucide/svelte/icons/archive";
  import ArchiveRestore from "@lucide/svelte/icons/archive-restore";
  import Check from "@lucide/svelte/icons/check";
  import Copy from "@lucide/svelte/icons/copy";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import History from "@lucide/svelte/icons/history";
  import Pencil from "@lucide/svelte/icons/pencil";
  import Play from "@lucide/svelte/icons/play";
  import { authStore } from "#lib/stores/auth.ts";
  import { setPageLabel } from "#lib/stores/page-label.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { workflowsApi, workflowKeys, workflowRunKeys } from "#lib/api/workflows.ts";
  import { Fact, Facts, IconAction, MoreLink, Notice, PageShell, RowList, Section, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import KnowledgeSource from "#lib/components/workflows/KnowledgeSource.svelte";
  import RunLink from "#lib/components/workflows/RunLink.svelte";
  import TaskSequence from "#lib/components/workflows/TaskSequence.svelte";
  import VersionsSheet from "#lib/components/workflows/VersionsSheet.svelte";
  import WorkflowAvailability from "#lib/components/workflows/WorkflowAvailability.svelte";
  import WorkflowEditor from "#lib/components/workflows/WorkflowEditor.svelte";
  import WorkflowMarkdown from "#lib/components/workflows/WorkflowMarkdown.svelte";
  import WorkflowRunForm from "#lib/components/workflows/WorkflowRunForm.svelte";
  import { INPUT_WORDS, LONE_LINK } from "#lib/components/workflows/helpers.ts";

  const canRead = $derived($authStore.can("workflows.read"));
  const canManage = $derived($authStore.can("workflows.manage"));
  const canRun = $derived($authStore.can("workflows.run"));
  const slug = $derived(page.params.slug ?? "");
  const selected = $derived(Number(page.url.searchParams.get("version")) || undefined);
  const mode = $derived(page.url.searchParams.get("mode") ?? "view");

  const current = createQuery(() => ({ queryKey: workflowKeys.definition(slug), queryFn: () => workflowsApi.get(slug), enabled: canRead }));
  const historical = createQuery(() => ({ queryKey: workflowKeys.definition(slug, selected), queryFn: () => workflowsApi.get(slug, selected), enabled: canRead && !!selected }));
  const failed = $derived(current.isError || (!!selected && historical.isError));
  const head = $derived(canRead ? current.data : undefined);
  const shown = $derived(selected ? (canRead ? historical.data : undefined) : head);
  const old = $derived(!!selected && !!head && selected !== head.version);
  const runs = createQuery(() => ({ queryKey: workflowRunKeys.list({ workflow_id: head?.workflow_id }), queryFn: ({ signal }: { signal: AbortSignal }) => workflowsApi.runList({ workflow_id: head!.workflow_id }, signal), enabled: !!head }));
  const recent = $derived((runs.data?.items ?? []).slice(0, 5));
  $effect(() => { if (shown?.document.title) return setPageLabel(page.url.pathname, shown.document.title); });

  const canStart = $derived(canRun && !!head?.enabled && head.status === "active");
  const doc = $derived(shown?.document);
  // Sources a task names are read there; the rest would otherwise go unseen.
  const spare = $derived(doc?.knowledge.filter((source) => !doc.tasks.some((task) => task.knowledge_ids.includes(source.id))) ?? []);

  function setView(values: Record<string, string>) {
    const url = new URL(page.url.href);
    for (const [key, value] of Object.entries(values)) if (value) url.searchParams.set(key, value); else url.searchParams.delete(key);
    return goto(url.pathname + url.search, { reset: false });
  }

  type Change = { action: "archive" | "restore" | "revert"; version?: number };
  let versionsOpen = $state(false);
  let runDirty = $state(false);
  let asked = $state<Change | null>(null);
  let reason = $state("");
  let request: { fingerprint: string; id: string } | null = null;
  const client = useQueryClient();
  const change = createMutation(() => ({
    mutationFn: ({ action, version }: Change) => {
      const fingerprint = JSON.stringify({ action, reason, version, head: head!.version, control: head!.control_version });
      if (request?.fingerprint !== fingerprint) request = { fingerprint, id: crypto.randomUUID() };
      const body = { client_request_id: request.id, expected_workflow_version: head!.version, reason };
      return action === "revert" ? workflowsApi.revert(head!.workflow_id, { ...body, version: version! }) : workflowsApi.archive(head!.workflow_id, { ...body, expected_control_version: head!.control_version }, action === "restore");
    },
    onSuccess: async () => {
      request = null;
      reason = "";
      asked = null;
      await client.invalidateQueries({ queryKey: workflowKeys.all });
      await setView({ version: "", mode: "" });
    },
  }));
  const ASK = {
    archive: { title: "Archive this workflow?", description: "No new run can start from it. Its runs and versions stay readable.", confirm: "Archive workflow" },
    restore: { title: "Bring this workflow back?", description: "New runs can start from it again.", confirm: "Unarchive workflow" },
    revert: { title: "Restore this version?", description: "Its text is published again as a new version. Nothing is lost.", confirm: "Restore version" },
  } as const;
  function ask(next: Change) { change.reset(); versionsOpen = false; asked = next; }
  async function closeRun(): Promise<void> {
    if (runDirty && !(await askDiscard("Discard the answers for this run?"))) return;
    runDirty = false;
    void setView({ mode: "" });
  }
</script>

{#if mode === "edit" && canManage && !selected && head}
  {#key slug}<WorkflowEditor definition={head} stale={current.isError} onCancel={() => setView({ mode: "" })} />{/key}
{:else}
  <PageShell title={doc?.title ?? "Workflow"} description={doc?.summary} inlineActions>
    {#snippet actions()}
      {#if head}
        <!-- On a phone it moves into the menu: three actions leave the name no room. -->
        {#if canManage && !old}<IconAction label="Edit workflow" class="max-sm:hidden" onclick={() => setView({ mode: "edit" })}><Pencil aria-hidden="true" /></IconAction>{/if}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>{#snippet child({ props })}<Button {...props} variant="ghost" size="icon" class="text-muted-foreground hover:text-foreground pointer-coarse:h-11 pointer-coarse:w-11" aria-label="More workflow actions" title="More"><Ellipsis class="h-4 w-4" aria-hidden="true" /></Button>{/snippet}</DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" class="w-56">
            {#if canManage && !old}<DropdownMenu.Item class="sm:hidden" onSelect={() => void setView({ mode: "edit" })}><Pencil />Edit workflow</DropdownMenu.Item>{/if}
            <DropdownMenu.Item onSelect={() => (versionsOpen = true)}><History />Versions…</DropdownMenu.Item>
            {#if canManage}
              <DropdownMenu.Item onSelect={() => void goto(resolve(`workflows/new?from=${encodeURIComponent(slug)}`))}><Copy />Copy as new workflow</DropdownMenu.Item>
              <DropdownMenu.Separator />
              {#if head.status === "archived"}<DropdownMenu.Item onSelect={() => ask({ action: "restore" })}><ArchiveRestore />Unarchive…</DropdownMenu.Item>
              {:else}<DropdownMenu.Item onSelect={() => ask({ action: "archive" })}><Archive />Archive…</DropdownMenu.Item>{/if}
            {/if}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
        {#if canStart}<Button href={resolve(`workflows/definitions/${encodeURIComponent(slug)}?mode=run`)}><Play class="h-4 w-4" aria-hidden="true" />New run</Button>{/if}
      {/if}
    {/snippet}

    {#if !canRead}<StateBlock state="denied" message="Workflows are not available to this account" capability="workflows.read" />
    {:else if current.isPending || (selected && historical.isPending)}<StateBlock state="loading" message="Loading the workflow" rows={6} />
    {:else if failed}
      <StateBlock state={shown ? "stale" : "error"} cause={current.error ?? historical.error} message={`Could not ${shown ? "refresh" : "load"} this workflow`} onRetry={() => { void current.refetch(); if (selected) void historical.refetch(); }} />
    {/if}

    {#if shown && doc && head}
      {#if mode === "edit" && !canManage}<Notice title="Your account can read this workflow, not edit it" description="Editing needs workflows.manage." />{/if}
      {#if old}
        <Notice title={`You are reading version ${shown.version}`} description={`Version ${head.version} is the current one.`} icon={History} testId="workflow-old-version">
          {#snippet action()}
            <Button variant="outline" size="sm" onclick={() => setView({ version: "" })}>Show the current version</Button>
            {#if canManage}<Button variant="ghost" size="sm" onclick={() => ask({ action: "revert", version: selected })}>Restore this version…</Button>{/if}
          {/snippet}
        </Notice>
      {/if}
      {#if head.status === "archived"}<Notice title="This workflow is archived" description="No new run can start from it." icon={Archive} />{/if}
      {#if !head.enabled}<Notice title="Workflows are off" description="No new run can start." />{:else}<WorkflowAvailability />{/if}

      <div class="@container pt-2">
        <div class="grid grid-cols-1 gap-x-12 gap-y-8 @4xl:grid-cols-[minmax(0,1fr)_18rem]">
          <div class="min-w-0 space-y-9">
            <Section title="Goal" hideTitle>
              <WorkflowMarkdown text={doc.goal.statement} reading />
              <h2 class="section-label mb-1.5 mt-5">Reached when</h2>
              <ul class="space-y-1.5 text-body" aria-label="Success criteria">
                {#each doc.goal.success_criteria as criterion (criterion.id)}<li class="flex items-start gap-2.5"><Check class="mt-1 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" /><span class="min-w-0">{criterion.text}</span></li>{/each}
              </ul>
            </Section>
            <Section title="Tasks"><TaskSequence document={doc} /></Section>
            {#if doc.inputs.length}
              <Section title="Asked before a run">
                <ul class="divide-y text-body">
                  {#each doc.inputs as input (input.key)}
                    <li class="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-0.5 py-2.5 first:pt-0">
                      <span class="min-w-0"><span class="block">{input.label}</span>{#if input.description}<span class="block text-body-sm text-muted-foreground">{input.description}</span>{/if}</span>
                      <span class="text-body-sm text-muted-foreground">{input.type === "enum" ? input.options?.join(", ") : INPUT_WORDS[input.type]}{#if input.default !== undefined}, usually {typeof input.default === "boolean" ? (input.default ? "yes" : "no") : input.default}{/if}{#if !input.required}, optional{/if}</span>
                    </li>
                  {/each}
                </ul>
              </Section>
            {/if}
            {#if spare.length}<Section title="Also to know"><div class="space-y-5">{#each spare as source (source.id)}<KnowledgeSource {source} />{/each}</div></Section>{/if}
          </div>
          <aside class="min-w-0 space-y-8" aria-label="About this workflow">
            <Facts label="Workflow facts">
              <Fact label="Version">{shown.version}{old ? ` of ${head.version}` : ""} <button type="button" class="{LONE_LINK} ml-2 text-body-sm" onclick={() => (versionsOpen = true)}>All versions</button></Fact>
              <Fact label="Published"><Timestamp value={shown.created_at} /></Fact>
              <Fact label="Why">{shown.reason}{#if shown.source_run_id}, <a class="link" href={resolve(`workflows/runs/${shown.source_run_id}`)}>from an evaluation</a>{/if}</Fact>
            </Facts>
            <section aria-labelledby="recent-runs">
              <div class="mb-1 flex items-center justify-between"><h2 id="recent-runs" class="text-h3">Recent runs</h2><MoreLink href={resolve(`workflows/runs?workflow_id=${head.workflow_id}`)} label="All runs" /></div>
              {#if runs.isError}<StateBlock state="error" cause={runs.error} message="Could not load its runs." onRetry={() => runs.refetch()} />
              {:else if runs.data && !recent.length}<p class="text-body-sm text-muted-foreground">Never run yet.</p>
              {:else}<RowList label="Recent runs">{#each recent as run (run.run_id)}<RunLink {run} />{/each}</RowList>{/if}
            </section>
          </aside>
        </div>
      </div>

      <VersionsSheet bind:open={versionsOpen} {slug} current={head} {canManage} onView={(version) => { versionsOpen = false; void setView({ version: String(version), mode: "" }); }} onRestore={(version) => ask({ action: "revert", version })} />
      <Sheet.Root bind:open={() => mode === "run", (next) => { if (!next) closeRun(); }}>
        <Sheet.Content class="flex w-full flex-col sm:max-w-xl">
          <Sheet.Header><Sheet.Title>New run</Sheet.Title><Sheet.Description>Preparing it starts no agent. Secret values belong in Secrets.</Sheet.Description></Sheet.Header>
          {#if canStart}<WorkflowRunForm definition={shown} allowed bind:dirty={runDirty} onCancel={closeRun} />
          {:else}<StateBlock state={canRun ? "disabled" : "denied"} message="No run can start from this workflow" description={canRun ? "It is archived, or workflows are off." : undefined} capability="workflows.run" />{/if}
        </Sheet.Content>
      </Sheet.Root>
      <ConfirmDialog
        open={asked !== null}
        title={asked ? ASK[asked.action].title : ""}
        description={asked ? ASK[asked.action].description : ""}
        confirmLabel={asked?.action === "revert" ? `Restore version ${asked.version}` : asked ? ASK[asked.action].confirm : ""}
        busy={change.isPending}
        confirmDisabled={!reason.trim()}
        error={change.error?.message ?? null}
        onConfirm={() => { if (asked) change.mutate(asked); }}
        onClose={() => { asked = null; reason = ""; }}
      >
        <FormField id="workflow-management-reason" label="Reason" required><Textarea id="workflow-management-reason" rows={2} bind:value={reason} /></FormField>
      </ConfirmDialog>
    {/if}
  </PageShell>
{/if}
