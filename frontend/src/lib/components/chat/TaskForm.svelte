<script lang="ts">
  /** A task, new or changed: what is sent and when. The server says which times that makes. */
  import { createQuery, keepPreviousData, useQueryClient } from "@tanstack/svelte-query";
  import { untrack } from "svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { chatApi, chatKeys, type Selection, type Task, type TaskInput } from "#lib/api/chat.ts";
  import { resolveSelection } from "#lib/chat/selection.ts";
  import { browserZone, REPEATS, timingForm, timingOf, WEEKDAYS, type Repeat, type TimingForm } from "#lib/chat/timing.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import ModelChip from "./ModelChip.svelte";

  let { open = $bindable(), task }: { open: boolean; task: Task | null } = $props();
  const qc = useQueryClient();
  const status = createQuery(() => ({ queryKey: chatKeys.status, queryFn: chatApi.status, enabled: open, retry: false }));
  const projects = createQuery(() => ({ queryKey: chatKeys.projects, queryFn: chatApi.projects, enabled: open }));

  let name = $state("");
  let prompt = $state("");
  let form = $state<TimingForm>(timingForm(null));
  let selection = $state<Selection | null>(null);
  let webSearch = $state(true);
  let research = $state(false);
  let project = $state("");
  let sameChat = $state(false);
  let zone = $state(browserZone());
  let busy = $state(false);
  let problem = $state("");
  $effect(() => {
    if (!open) return;
    untrack(() => {
      name = task?.name ?? "";
      prompt = task?.prompt ?? "";
      form = timingForm(task?.timing ?? null);
      selection = task?.selection ?? null;
      webSearch = task?.web_search ?? true;
      research = task?.mode === "research";
      project = task?.project_id ?? "";
      sameChat = task?.same_chat ?? false;
      // A task keeps the zone it was made in; a single moment is picked on this clock.
      zone = task?.timing.time_zone ?? browserZone();
      problem = "";
    });
  });
  const timing = $derived(timingOf(form, form.repeat === "once" ? browserZone() : zone));
  const signature = $derived(JSON.stringify(timing));
  let asked = $state("");
  $effect(() => {
    const next = signature;
    const timer = setTimeout(() => (asked = next), 350);
    return () => clearTimeout(timer);
  });
  const preview = createQuery(() => ({
    queryKey: ["chat", "task-preview", asked],
    queryFn: () => chatApi.previewTask(JSON.parse(asked)),
    enabled: open && !!asked && asked !== "null", retry: false, placeholderData: keepPreviousData,
  }));
  const shown = $derived(status.data ? resolveSelection(status.data, selection) : null);

  async function submit(event: Event) {
    event.preventDefault();
    problem = !name.trim() ? "Give the task a name." : !prompt.trim() ? "Write what the task should ask." : !timing ? "Say when it runs." : "";
    if (problem) return;
    busy = true;
    const input: TaskInput = {
      name: name.trim(), prompt: prompt.trim(), timing: timing!, selection, web_search: webSearch || research, mode: research ? "research" : "chat",
      project_id: project || null, same_chat: sameChat, enabled: task?.enabled ?? true,
    };
    try {
      if (task) await chatApi.updateTask(task.id, input);
      else await chatApi.createTask(input);
      open = false;
      await qc.invalidateQueries({ queryKey: chatKeys.tasks });
    } catch (cause) {
      problem = `Not saved: ${cause instanceof Error ? cause.message : "the server refused"}`;
    }
    busy = false;
  }
  const label = "block text-body font-medium";
</script>

<Dialog.Root bind:open>
  <Dialog.Content size="lg">
    <Dialog.Header>
      <Dialog.Title>{task ? "Edit task" : "New task"}</Dialog.Title>
      <Dialog.Description>The text is sent as your message at these times, and answered like any other.</Dialog.Description>
    </Dialog.Header>
    <form onsubmit={submit} class="space-y-4" novalidate>
      <div class="space-y-1.5"><label class={label} for="task-name">Name</label><Input id="task-name" maxlength={200} bind:value={name} /></div>
      <div class="space-y-1.5"><label class={label} for="task-prompt">Message</label><Textarea id="task-prompt" rows={4} maxlength={30_000} class="max-h-[30dvh]" bind:value={prompt} /></div>
      <div class="flex flex-wrap items-end gap-3">
        <div class="space-y-1.5"><span class={label} id="task-repeat">Repeats</span>
          <SimpleSelect aria-labelledby="task-repeat" value={form.repeat} onValueChange={(next) => (form.repeat = next as Repeat)} options={REPEATS} /></div>
        {#if form.repeat === "weekly"}
          <div class="space-y-1.5"><span class={label} id="task-weekday">Day</span>
            <SimpleSelect aria-labelledby="task-weekday" value={form.weekday} onValueChange={(next) => (form.weekday = next)} options={WEEKDAYS.map((day, index) => ({ value: String(index), label: day }))} /></div>
        {/if}
        {#if form.repeat === "monthly"}
          <div class="space-y-1.5"><label class={label} for="task-day">Day of the month</label><Input id="task-day" type="number" min="1" max="31" class="w-28" bind:value={() => form.day, (next) => (form.day = String(next ?? ""))} /></div>
        {/if}
        {#if form.repeat === "once"}
          <div class="space-y-1.5"><label class={label} for="task-date">When</label><Input id="task-date" type="datetime-local" class="w-auto" bind:value={form.date} /></div>
        {:else if form.repeat === "hours"}
          <div class="space-y-1.5"><label class={label} for="task-hours">Hours between</label><Input id="task-hours" type="number" min="0.25" step="0.25" class="w-28" bind:value={() => form.hours, (next) => (form.hours = String(next ?? ""))} /></div>
        {:else if form.repeat === "cron"}
          <div class="min-w-0 flex-1 space-y-1.5"><label class={label} for="task-cron">Five cron fields</label><Input id="task-cron" class="font-mono" maxlength={120} bind:value={form.cron} /></div>
        {:else}
          <div class="space-y-1.5"><label class={label} for="task-time">Time</label><Input id="task-time" type="time" class="w-auto" bind:value={form.time} /></div>
        {/if}
      </div>
      <div class="text-body-sm text-muted-foreground" role="status">
        {#if preview.isError}
          <p class="text-destructive">{preview.error instanceof Error ? preview.error.message : "These times are not possible."}</p>
        {:else if timing && preview.data}
          <p>Next: {preview.data.next.slice(0, 3).map((at) => formatDateTime(at)).join(" · ")}</p>
        {/if}
        {#if form.repeat === "monthly" && Number(form.day) > 28}<p>Months without this day are left out.</p>{/if}
        {#if form.repeat !== "once" && zone !== browserZone()}<p>Times are in {zone}.</p>{/if}
      </div>
      {#if projects.data?.projects.length}
        <div class="space-y-1.5"><span class={label} id="task-project">Project</span>
          <SimpleSelect aria-labelledby="task-project" value={project} onValueChange={(next) => (project = next)} options={[{ value: "", label: "No project" }, ...projects.data.projects.map((p) => ({ value: p.id, label: p.name }))]} /></div>
      {/if}
      <div class="space-y-2">
        <div class="flex items-center justify-between gap-3"><label class="text-body" for="task-search">Search the web</label><Switch id="task-search" checked={webSearch || research} disabled={research} onCheckedChange={(next) => (webSearch = Boolean(next))} /></div>
        <div class="flex items-center justify-between gap-3"><label class="text-body" for="task-research">Research: several searches and a report</label><Switch id="task-research" bind:checked={research} /></div>
        <div class="flex items-center justify-between gap-3"><label class="text-body" for="task-same">Continue in the same conversation</label><Switch id="task-same" bind:checked={sameChat} /></div>
      </div>
      {#if status.data?.engines.length}
        <div class="flex flex-wrap items-center gap-2">
          <ModelChip engines={status.data.engines} selection={shown} onSelect={(next) => (selection = next)} />
          {#if selection}<button type="button" class="link min-h-6 text-body-sm pointer-coarse:min-h-11" onclick={() => (selection = null)}>Use the default</button>
          {:else}<span class="text-body-sm text-muted-foreground">The default</span>{/if}
        </div>
      {/if}
      {#if problem}<p class="text-body-sm text-destructive" role="alert">{problem}</p>{/if}
      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => (open = false)}>Cancel</Button>
        <Button type="submit" disabled={busy}>{task ? "Save changes" : "Create task"}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
