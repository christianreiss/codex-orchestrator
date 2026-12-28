<script lang="ts">
  /**
   * Gives a document to an agent: who, what should happen with it, and one button. The click here is the
   * approval; the card in the conversation shows what became of it.
   */
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { StateBlock, StatusDot } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import * as RadioGroup from "#lib/components/ui/radio-group/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { chatApi, chatKeys, type Engine, type Handover } from "#lib/api/chat.ts";
  import { lastTaker, PLAN_TASK, rememberTaker } from "#lib/chat/handover.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { chatUi } from "./state.svelte.ts";
  import { voice } from "./voice.svelte.ts";

  const START = "new";
  const qc = useQueryClient();
  const phone = new MediaQuery("max-width: 639px");
  const given = $derived(chatUi.handover);
  const takers = createQuery(() => ({ queryKey: ["chat", "takers"], queryFn: chatApi.takers, enabled: !!chatUi.handover, retry: false, staleTime: 0 }));
  const agents = $derived(takers.data?.agents ?? []);
  const hosts = $derived(takers.data?.hosts ?? []);

  let search = $state("");
  let who = $state("");
  let task = $state(PLAN_TASK);
  let hostId = $state("");
  let engine = $state("");
  let directory = $state("");
  let title = $state("");
  let sending = $state(false);
  let problem = $state("");
  /** The id of a send that may or may not have arrived: the same choice goes again under the same id. */
  let click: { signature: string; id: string } | null = null;

  const host = $derived(hosts.find((h) => String(h.id) === hostId));
  const shown = $derived.by(() => {
    const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return agents.filter((a) => { const all = [a.name, a.engine, a.host, a.task, a.directory].join(" ").toLowerCase(); return words.every((w) => all.includes(w)); });
  });
  const taker = $derived(agents.find((a) => a.id === who));
  const relative = $derived(who === START && !!directory.trim() && !directory.trim().startsWith("/"));
  const ready = $derived(!!task.trim() && (who === START ? !!host && !!engine && !!title.trim() && !relative : !!taker));

  // A new dialog starts from the start; what the browser chose last is taken when it is still there.
  let filled = false;
  $effect.pre(() => {
    const open = chatUi.handover;
    untrack(() => {
      if (!open) { filled = false; return; }
      search = who = problem = "";
      task = PLAN_TASK;
      title = open.title.slice(0, 120);
      click = null;
    });
  });
  $effect(() => {
    if (!given || !takers.data || filled) return;
    untrack(() => {
      filled = true;
      const last = lastTaker();
      onHost(String((hosts.find((h) => h.id === last.host) ?? hosts[0])?.id ?? ""));
      if (last.to && agents.some((a) => a.id === last.to)) who = last.to;
      else if (hosts.length && (last.host !== undefined && !last.to || !agents.length)) who = START;
    });
  });
  function onHost(next: string) {
    hostId = next;
    const found = hosts.find((h) => String(h.id) === next);
    const last = lastTaker();
    const same = found?.id === last.host;
    engine = (same && found?.engines.includes(last.engine as Engine) ? last.engine : found?.engines[0]) ?? "";
    directory = (same ? last.directory : undefined) ?? found?.directory ?? "";
  }

  async function give() {
    const open = chatUi.handover;
    if (!open || !ready || sending) return;
    const where = who === START
      ? { start: { host_id: host!.id, engine: engine as Engine, title: title.trim(), ...(directory.trim() ? { directory: directory.trim() } : {}) } }
      : { to: who };
    const signature = JSON.stringify([where, task.trim()]);
    if (click?.signature !== signature) click = { signature, id: crypto.randomUUID() };
    const body: Handover = { id: click.id, version: open.version, task: task.trim(), ...where };
    sending = true;
    problem = "";
    try {
      const card = await chatApi.handOver(open.id, body);
      void qc.invalidateQueries({ queryKey: chatKeys.conversation(open.conversation) });
      if (card.state === "failed") {
        // That card is closed for good: another click is another try.
        click = null;
        problem = card.result ?? "It could not be carried out.";
      } else {
        rememberTaker(who === START ? { host: host!.id, engine, directory: directory.trim() } : { ...lastTaker(), to: who });
        // While somebody talks the card shows in the talk view; otherwise the conversation goes to it.
        if (voice.run?.mode !== "talk") chatUi.reveal = card.id;
        if (chatUi.handover === open) chatUi.handover = null;
      }
    } catch (cause) {
      problem = cause instanceof Error ? cause.message : "The server refused.";
    }
    sending = false;
  }
  const close = () => { if (!sending) chatUi.handover = null; };
  const isOpen = () => !!chatUi.handover;
  const setOpen = (next: boolean) => { if (!next) close(); };
</script>

{#snippet form()}
  {#if takers.isError}
    <StateBlock state="error" message="Could not ask who can take it" cause={takers.error} onRetry={() => void takers.refetch()} />
  {:else if !takers.data}
    <StateBlock state="loading" message="Looking for agents" rows={3} tail={false} />
  {:else if !agents.length && !hosts.length}
    <StateBlock state="empty" message="Nobody can take it" description="No agent is there and no host can start one." />
  {:else if given}
    <form id="chat-handover" class="min-w-0 space-y-4" novalidate onsubmit={(event) => { event.preventDefault(); void give(); }}>
      <div class="space-y-2">
        <p class="text-body font-medium" id="handover-who">Who</p>
        {#if agents.length}<Input type="search" aria-label="Search agents" placeholder="Search name, host or work" bind:value={search} onkeydown={(event: KeyboardEvent) => { if (event.key === "Enter") event.preventDefault(); }} />{/if}
        <RadioGroup.Root value={who} onValueChange={(next: string) => (who = next)} aria-labelledby="handover-who" class="max-h-56 gap-0 overflow-y-auto rounded-lg border p-1">
          {#each shown as agent (agent.id)}
            <label class="flex min-h-11 cursor-pointer items-start gap-3 rounded-md px-2 py-1.5 hover:bg-secondary has-[[data-state=checked]]:bg-accent">
              <RadioGroup.Item value={agent.id} class="mt-0.5" />
              <span class="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <span class="flex items-center gap-1.5 text-body font-medium">{#if agent.presence === "listening" || agent.presence === "online"}<StatusDot state="on" /><span class="sr-only">there now: </span>{/if}{agent.name}</span>
                <span class="block text-caption text-muted-foreground">{engineLabel(agent.engine as Engine)} · {agent.host}{agent.directory ? ` · ${agent.directory}` : ""}</span>
                {#if agent.task}<span class="block truncate text-body-sm">{agent.task}</span>{/if}
              </span>
            </label>
          {/each}
          {#if !shown.length && agents.length}<p class="px-2 py-1.5 text-body-sm text-muted-foreground">No agent matches.</p>{/if}
          {#if hosts.length}
            <label class="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2 py-1.5 hover:bg-secondary has-[[data-state=checked]]:bg-accent">
              <RadioGroup.Item value={START} />
              <span class="text-body font-medium">Start a new agent</span>
            </label>
          {/if}
        </RadioGroup.Root>
      </div>
      {#if who === START}
        <div class="grid grid-cols-2 gap-2">
          <div class="min-w-0 space-y-1.5"><span class="text-body-sm text-muted-foreground" id="handover-host">Host</span>
            <SimpleSelect aria-labelledby="handover-host" class="w-full" value={hostId} onValueChange={onHost} options={hosts.map((h) => ({ value: String(h.id), label: h.name }))} /></div>
          <div class="min-w-0 space-y-1.5"><span class="text-body-sm text-muted-foreground" id="handover-engine">Engine</span>
            <SimpleSelect aria-labelledby="handover-engine" class="w-full" value={engine} onValueChange={(next) => (engine = next)} options={(host?.engines ?? []).map((e) => ({ value: e, label: engineLabel(e) }))} /></div>
        </div>
        <div class="space-y-1.5">
          <label class="text-body-sm text-muted-foreground" for="handover-directory">Directory</label>
          <Input id="handover-directory" bind:value={directory} class="font-mono" spellcheck="false" autocapitalize="off" autocomplete="off" aria-invalid={relative} />
          {#if relative}<p class="text-body-sm text-destructive">Start it with /.</p>{/if}
          {#if host?.recent.length}
            <ul class="flex flex-wrap gap-1.5" aria-label="Recent directories">
              {#each host.recent.slice(0, 6) as recent (recent)}
                <li class="min-w-0"><Button type="button" variant="outline" size="sm" class="h-auto max-w-full whitespace-normal font-mono [overflow-wrap:anywhere] pointer-coarse:min-h-11" onclick={() => (directory = recent)}>{recent}</Button></li>
              {/each}
            </ul>
          {/if}
        </div>
        <div class="space-y-1.5">
          <label class="text-body-sm text-muted-foreground" for="handover-title">Title</label>
          <Input id="handover-title" bind:value={title} maxlength={120} />
        </div>
      {/if}
      <div class="space-y-1.5">
        <label class="text-body font-medium" for="handover-task">What should happen with it?</label>
        <Textarea id="handover-task" bind:value={task} rows={3} class="[field-sizing:content] max-h-48" />
      </div>
      <p class="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">Goes along word for word: “{given.title}”, version {given.version}.</p>
    </form>
  {/if}
  {#if problem}<p class="text-body-sm text-destructive" role="alert">{problem}</p>{/if}
{/snippet}

{#snippet buttons()}
  <Button type="button" variant="outline" disabled={sending} onclick={close}>Cancel</Button>
  <Button type="submit" form="chat-handover" class="h-auto max-w-full whitespace-normal pointer-coarse:min-h-11" disabled={!ready || sending}>
    {#if sending}<LoaderCircle class="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />{/if}{who === START ? "Start agent" : taker ? `Give to ${taker.name}` : "Give to an agent"}
  </Button>
{/snippet}

{#if phone.current}
  <Sheet.Root bind:open={isOpen, setOpen}>
    <Sheet.Content side="bottom" class="max-h-[90dvh] space-y-4 overflow-y-auto" focusSelf tabindex={-1}>
      <Sheet.Header><Sheet.Title>Give to an agent</Sheet.Title><Sheet.Description class="sr-only">Choose who gets the document and what should happen with it.</Sheet.Description></Sheet.Header>
      {@render form()}
      <div class="flex flex-wrap justify-end gap-2">{@render buttons()}</div>
    </Sheet.Content>
  </Sheet.Root>
{:else}
  <Dialog.Root bind:open={isOpen, setOpen}>
    <Dialog.Content size="lg">
      <Dialog.Header><Dialog.Title>Give to an agent</Dialog.Title><Dialog.Description class="sr-only">Choose who gets the document and what should happen with it.</Dialog.Description></Dialog.Header>
      {@render form()}
      <Dialog.Footer>{@render buttons()}</Dialog.Footer>
    </Dialog.Content>
  </Dialog.Root>
{/if}
