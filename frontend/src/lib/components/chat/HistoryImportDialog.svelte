<script lang="ts">
  /**
   * Conversations from an export of claude.ai or ChatGPT. The file is read in a worker and never sent as a
   * whole: the user picks, and only the picked conversations go, in parts.
   */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { SvelteSet } from "svelte/reactivity";
  import { onDestroy } from "svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { chatApi, chatKeys, type ImportSource } from "#lib/api/chat.ts";
  import type { Found, FromReader, ToReader } from "#lib/chat/history-messages.ts";
  import { formatDateTime } from "#lib/utils/format.ts";

  let { open = $bindable() }: { open: boolean } = $props();
  const qc = useQueryClient();
  const projects = createQuery(() => ({ queryKey: chatKeys.projects, queryFn: chatApi.projects, enabled: open }));

  type Step = "pick" | "reading" | "choose" | "sending" | "done";
  let step = $state<Step>("pick");
  let problem = $state("");
  let found = $state.raw<Found[]>([]);
  let known = $state.raw(new Set<string>());
  const picked = new SvelteSet<string>();
  let search = $state("");
  let shown = $state(100);
  let project = $state("");
  let total = $state(0);
  let result = $state({ imported: 0, skipped: 0, tooLarge: 0, shortened: 0 });
  let stopped = $state(false);
  let file: File | null = null;
  let worker: Worker | null = null;
  let abort: AbortController | null = null;

  const source = $derived<ImportSource>(found[0]?.source ?? "claude");
  const matches = $derived.by(() => {
    const word = search.trim().toLowerCase();
    return word ? found.filter((f) => f.title.toLowerCase().includes(word)) : found;
  });
  const selectable = $derived(matches.filter((f) => !known.has(f.key)));
  const all = $derived(selectable.length > 0 && selectable.every((f) => picked.has(f.key)));

  function stop() {
    worker?.terminate();
    worker = null;
    abort?.abort();
  }
  function reset() {
    stop();
    step = "pick";
    problem = search = project = "";
    found = [];
    known = new Set();
    picked.clear();
    shown = 100;
    file = null;
  }
  onDestroy(stop);
  $effect(() => { if (!open && step !== "pick") reset(); });

  function start(onMessage: (message: FromReader) => void) {
    worker?.terminate();
    const made = new Worker(new URL("../../chat/history.worker.ts", import.meta.url), { type: "module" });
    made.onmessage = (event: MessageEvent<FromReader>) => onMessage(event.data);
    made.onerror = () => fail("The file could not be read.");
    worker = made;
    return (message: ToReader) => made.postMessage(message);
  }
  function fail(message: string) {
    worker?.terminate();
    worker = null;
    problem = message;
    step = step === "reading" ? "pick" : "done";
  }

  function read(chosen: File) {
    reset();
    file = chosen;
    step = "reading";
    const items: Found[] = [];
    const post = start((message) => {
      if (message.type === "found") { items.push(...message.items); total = items.length; }
      else if (message.type === "failed") fail(message.message);
      else if (message.type === "scanned") void scanned(items);
    });
    total = 0;
    post({ type: "scan", file: chosen });
  }
  async function scanned(items: Found[]) {
    worker?.terminate();
    if (!items.length) return fail("There is no conversation with messages in this file.");
    abort = new AbortController();
    try {
      const before = new Set<string>();
      for (let at = 0; at < items.length; at += 5000)
        for (const key of (await chatApi.importKnown(items[0]!.source, items.slice(at, at + 5000).map((i) => i.key), abort.signal)).keys) before.add(key);
      known = before;
    } catch (cause) {
      if (step === "reading") fail(`Could not ask what is there already: ${cause instanceof Error ? cause.message : "the server refused"}`);
      return;
    }
    if (step !== "reading") return;
    found = items.toSorted((a, b) => b.created_at.localeCompare(a.created_at));
    for (const item of found) if (!known.has(item.key)) picked.add(item.key);
    step = "choose";
  }

  function send() {
    const keys = [...picked];
    if (!keys.length || !file) return;
    step = "sending";
    stopped = false;
    problem = "";
    total = keys.length;
    result = { imported: 0, skipped: 0, tooLarge: 0, shortened: 0 };
    abort = new AbortController();
    const post = start((message) => {
      if (message.type === "failed") fail(message.message);
      else if (message.type === "part") void chatApi.importConversations(source, message.conversations, abort!.signal).then((sent) => {
        result = { ...result, imported: result.imported + sent.imported, skipped: result.skipped + sent.skipped };
        post({ type: "next" });
      }, (cause) => { if (!stopped) fail(`Not all was imported: ${cause instanceof Error ? cause.message : "the server refused"}`); });
      else if (message.type === "sent") {
        result = { ...result, tooLarge: message.tooLarge, shortened: message.shortened };
        worker?.terminate();
        step = "done";
        void qc.invalidateQueries({ queryKey: chatKeys.all });
      }
    });
    post({ type: "send", file, keys, project: project || null });
  }
  function cancel() {
    stopped = true;
    stop();
    step = "done";
    void qc.invalidateQueries({ queryKey: chatKeys.all });
  }
  function toggleAll() {
    if (all) for (const f of selectable) picked.delete(f.key);
    else for (const f of selectable) picked.add(f.key);
  }
  const done = $derived(result.imported + result.skipped);
</script>

<Dialog.Root bind:open>
  <Dialog.Content size="lg">
    <Dialog.Header>
      <Dialog.Title>Import conversations</Dialog.Title>
      <Dialog.Description>From the data export of claude.ai or ChatGPT. The file is read here; only what you pick is sent.</Dialog.Description>
    </Dialog.Header>
    {#if step === "pick"}
      <div class="space-y-1.5">
        <label class="block text-body font-medium" for="chat-history-file">The export: the ZIP file or conversations.json</label>
        <input id="chat-history-file" type="file" accept=".zip,.json,application/zip,application/json" class="block w-full min-w-0 text-body file:mr-3 file:min-h-9 file:rounded-md file:border file:border-input file:bg-background file:px-3 file:text-body file:text-foreground"
          onchange={(event) => { const chosen = event.currentTarget.files?.[0]; if (chosen) read(chosen); }} />
        {#if problem}<p class="text-body-sm text-destructive" role="alert">{problem}</p>{/if}
      </div>
    {:else if step === "reading"}
      <p class="text-body" role="status">Reading the file… {total ? `${total.toLocaleString("en")} conversations so far` : ""}</p>
    {:else if step === "choose"}
      <Input type="search" aria-label="Search these conversations" placeholder="Search titles" bind:value={search} oninput={() => (shown = 100)} />
      <div class="flex flex-wrap items-center justify-between gap-2 text-body-sm">
        <label class="flex min-h-8 items-center gap-2 pointer-coarse:min-h-11"><Checkbox checked={all} disabled={!selectable.length} onCheckedChange={toggleAll} />{search.trim() ? "All found" : "All"}</label>
        <span class="text-muted-foreground" role="status">{picked.size} of {found.length} selected{known.size ? ` · ${known.size} already here` : ""}</span>
      </div>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -- a region that scrolls is reached by keyboard -->
      <div class="max-h-[40dvh] overflow-y-auto rounded-lg border" role="region" aria-label="Conversations in the file" tabindex="0">
        <ul class="divide-y">
          {#each matches.slice(0, shown) as item (item.key)}
            <li>
              <label class="flex min-h-11 items-center gap-3 px-3 py-1.5">
                <Checkbox checked={picked.has(item.key)} disabled={known.has(item.key)} onCheckedChange={() => { if (!picked.delete(item.key)) picked.add(item.key); }} />
                <span class="min-w-0 flex-1">
                  <span class="block truncate text-body">{item.title}</span>
                  <span class="block text-caption text-muted-foreground">{formatDateTime(item.created_at, { zone: false })} · {item.messages} {item.messages === 1 ? "message" : "messages"}{known.has(item.key) ? " · already here" : ""}</span>
                </span>
              </label>
            </li>
          {/each}
        </ul>
        {#if matches.length > shown}<Button variant="ghost" size="sm" class="w-full" onclick={() => (shown += 200)}>Show more</Button>{/if}
        {#if !matches.length}<p class="px-3 py-3 text-body-sm text-muted-foreground">No title matches.</p>{/if}
      </div>
      {#if projects.data?.projects.length}
        <div class="flex flex-wrap items-center gap-2 text-body">
          <span id="chat-import-project">Put them into</span>
          <SimpleSelect aria-labelledby="chat-import-project" value={project} onValueChange={(next) => (project = next)} options={[{ value: "", label: "No project" }, ...projects.data.projects.map((p) => ({ value: p.id, label: p.name }))]} />
        </div>
      {/if}
    {:else if step === "sending"}
      <div class="space-y-2">
        <p class="text-body" role="status">Importing… {done.toLocaleString("en")} of {total.toLocaleString("en")}</p>
        <progress class="h-2 w-full" max={total} value={done} aria-label="Import progress"></progress>
      </div>
    {:else}
      <div class="space-y-1 text-body" role="status">
        <p>{stopped ? "Cancelled. " : ""}{result.imported.toLocaleString("en")} imported, {result.skipped.toLocaleString("en")} skipped because they were here already.</p>
        {#if result.tooLarge}<p>{result.tooLarge} too large to be sent.</p>{/if}
        {#if result.shortened}<p>Something was cut in {result.shortened}: a text, a file or a very long history was over the import's limit.</p>{/if}
      </div>
      {#if problem}<p class="text-body-sm text-destructive" role="alert">{problem}</p>{/if}
    {/if}
    <Dialog.Footer>
      {#if step === "choose"}
        <Button variant="outline" onclick={() => (open = false)}>Cancel</Button>
        <Button disabled={!picked.size} onclick={send}>Import {picked.size}</Button>
      {:else if step === "sending"}
        <Button variant="outline" onclick={cancel}>Cancel import</Button>
      {:else}
        <Button variant="outline" onclick={() => (open = false)}>{step === "done" ? "Close" : "Cancel"}</Button>
      {/if}
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
