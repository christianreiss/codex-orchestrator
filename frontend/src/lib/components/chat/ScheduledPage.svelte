<script lang="ts">
  /** Every task: when it runs, what came of the last run, and what can be done with it. */
  import Pause from "@lucide/svelte/icons/pause";
  import Pencil from "@lucide/svelte/icons/pencil";
  import Play from "@lucide/svelte/icons/play";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import Zap from "@lucide/svelte/icons/zap";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { IconAction, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { chatApi, chatKeys, type Task, type TaskInput } from "#lib/api/chat.ts";
  import { browserZone, timingWords } from "#lib/chat/timing.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { PRODUCT_NAME } from "#lib/product.ts";
  import PaneHeader from "./PaneHeader.svelte";
  import TaskForm from "./TaskForm.svelte";

  const qc = useQueryClient();
  const may = $derived($authStore.can("chat.use"));
  const tasks = createQuery(() => ({ queryKey: chatKeys.tasks, queryFn: chatApi.tasks, enabled: may, retry: false }));
  const zone = browserZone();

  let formOpen = $state(false);
  let editing = $state<Task | null>(null);
  const edit = (task: Task | null) => { editing = task; formOpen = true; };

  let busy = $state<string | null>(null);
  let row = $state<{ id: string; text: string; bad?: boolean; conversation?: string } | null>(null);
  async function act(task: Task, what: "Not run" | "Not saved", run: () => Promise<{ text: string; conversation?: string } | void>) {
    busy = task.id;
    row = null;
    try {
      const said = await run();
      if (said) row = { id: task.id, ...said };
    } catch (cause) {
      row = { id: task.id, text: `${what}: ${cause instanceof Error ? cause.message : "the server refused"}`, bad: true };
    }
    await qc.invalidateQueries({ queryKey: chatKeys.all });
    busy = null;
  }
  function input({ id: _id, next_at: _next, last_at: _last, conversation_id: _conversation, created_at: _created, ...rest }: Task): TaskInput { return rest; }
  const toggle = (task: Task) => act(task, "Not saved", async () => { await chatApi.updateTask(task.id, { ...input(task), enabled: !task.enabled }); });
  const runNow = (task: Task) => act(task, "Not run", async () => ({ text: "Started.", conversation: (await chatApi.runTask(task.id)).conversation_id }));

  let deleting = $state<Task | null>(null);
  let deleteOpen = $state(false);
  let removing = $state(false);
  let removeError = $state("");
  async function remove() {
    removing = true;
    removeError = "";
    try {
      await chatApi.deleteTask(deleting!.id);
      deleteOpen = false;
      await qc.invalidateQueries({ queryKey: chatKeys.tasks });
    } catch (cause) {
      removeError = cause instanceof Error ? cause.message : "Could not delete";
    }
    removing = false;
  }
</script>

<svelte:head><title>Scheduled · {PRODUCT_NAME}</title></svelte:head>

<div class="flex h-full min-h-0 min-w-0 flex-col">
  <PaneHeader title="Scheduled">
    {#snippet actions()}
      {#if may && tasks.data}<Button size="sm" class="pointer-coarse:min-h-11" onclick={() => edit(null)}>New task</Button>{/if}
    {/snippet}
  </PaneHeader>
  <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain">
    <div class="mx-auto w-full max-w-[calc(75ch+2rem)] px-4 pb-8 pt-2">
      {#if !may}
        <StateBlock state="denied" capability="chat.use" />
      {:else if tasks.isError && !tasks.data}
        <StateBlock state="error" message="Could not load the tasks" cause={tasks.error} onRetry={() => void tasks.refetch()} />
      {:else if !tasks.data}
        <StateBlock state="loading" message="Loading the tasks" rows={3} tail={false} />
      {:else if !tasks.data.tasks.length}
        <StateBlock state="empty" message="Nothing is scheduled" description="Ask the chat for something regular, or create a task here." />
      {:else}
        <ul class="divide-y">
          {#each tasks.data.tasks as task (task.id)}
            <li class="py-3">
              <div class="flex flex-wrap items-start gap-x-3 gap-y-1">
                <div class="min-w-0 flex-1 basis-56">
                  <h2 class="break-words text-h2">{task.name}</h2>
                  <p class="text-body-sm">{timingWords(task.timing, zone, formatDateTime)}</p>
                  <p class="text-body-sm text-muted-foreground">
                    {!task.enabled ? (task.timing.kind === "once" && task.last_at ? "Done" : "Paused") : task.next_at ? `Next ${formatDateTime(task.next_at)}` : "No next run"}
                    {#if task.last_at}· {#if task.conversation_id}<a class="link" href={resolve(`chat/${task.conversation_id}`)}>Last run {formatDateTime(task.last_at)}</a>{:else}Last run {formatDateTime(task.last_at)}{/if}{/if}
                  </p>
                </div>
                <div class="flex shrink-0">
                  <IconAction label={`Run ${task.name} now`} disabled={busy === task.id} onclick={() => void runNow(task)}><Zap aria-hidden="true" /></IconAction>
                  <IconAction label={task.enabled ? `Pause ${task.name}` : `Resume ${task.name}`} disabled={busy === task.id} onclick={() => void toggle(task)}>{#if task.enabled}<Pause aria-hidden="true" />{:else}<Play aria-hidden="true" />{/if}</IconAction>
                  <IconAction label={`Edit ${task.name}`} onclick={() => edit(task)}><Pencil aria-hidden="true" /></IconAction>
                  <IconAction label={`Delete ${task.name}`} onclick={() => { deleting = task; removeError = ""; deleteOpen = true; }}><Trash2 aria-hidden="true" /></IconAction>
                </div>
              </div>
              <p class={["text-body-sm", row?.id === task.id && row.bad && "text-destructive"]} role="status">
                {#if row?.id === task.id}{row.text} {#if row.conversation}<a class="link" href={resolve(`chat/${row.conversation}`)}>Open the conversation</a>{/if}{/if}
              </p>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  </div>
</div>

<TaskForm bind:open={formOpen} task={editing} />
<ConfirmDialog bind:open={deleteOpen} title="Delete task?" description={deleting ? `“${deleting.name}” will not run again. Its conversations stay.` : ""} confirmLabel="Delete task" destructive busy={removing} error={removeError} onConfirm={remove} />
