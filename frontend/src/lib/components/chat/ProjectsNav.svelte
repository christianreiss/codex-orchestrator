<script lang="ts">
  /** The projects in the list: each opens to its conversations, and its name leads to its page. */
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import Plus from "@lucide/svelte/icons/plus";
  import RadioTower from "@lucide/svelte/icons/radio-tower";
  import SquarePen from "@lucide/svelte/icons/square-pen";
  import { createQueries, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { SvelteSet } from "svelte/reactivity";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { IconAction } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { chatApi, chatKeys, projectListQuery } from "#lib/api/chat.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { sideCell, sideHead } from "#lib/components/layout/side-rows.ts";
  import ShareTarget from "./ShareTarget.svelte";
  import { chatUi } from "./state.svelte.ts";

  const qc = useQueryClient();
  const projects = createQuery(() => ({ queryKey: chatKeys.projects, queryFn: chatApi.projects }));
  const rows = $derived(projects.data?.projects ?? []);
  const here = $derived(page.url.pathname.includes("/chat/project/") ? (page.params as { id?: string }).id : null);
  const conversationId = $derived(here ? null : (page.params as { id?: string }).id);

  const open = new SvelteSet<string>();
  const shown = $derived(rows.filter((p) => open.has(p.id)));
  const lists = createQueries(() => ({ queries: shown.map((p) => projectListQuery(p.id)) }));
  const listOf = (id: string) => lists[shown.findIndex((p) => p.id === id)];

  let adding = $state(false);
  let name = $state("");
  let shared = $state(false);
  let target = $state("");
  let busy = $state(false);
  let problem = $state("");
  async function create(event: Event) {
    event.preventDefault();
    if (!name.trim() || busy) return;
    busy = true;
    problem = "";
    try {
      const made = await chatApi.createProject(name.trim());
      adding = false;
      name = "";
      // It exists now, and its page offers sharing again.
      if (shared) await chatApi.shareProject(made.id, target).catch((cause: unknown) => (problem = `Created, but not shared: ${cause instanceof Error ? cause.message : "the server refused"}`));
      shared = false;
      target = "";
      await qc.invalidateQueries({ queryKey: chatKeys.projects });
      // With a problem to read, a list that covers the page stays.
      if (!problem) chatUi.list = false;
      await goto(resolve(`chat/project/${made.id}`));
    } catch (cause) {
      problem = `Not created: ${cause instanceof Error ? cause.message : "the server refused"}`;
    }
    busy = false;
  }
  const close = () => (chatUi.list = false);
  const link = "flex min-h-(--nav-row) min-w-0 flex-1 items-center gap-2 rounded-md text-body outline-hidden focus-visible:ring-2 focus-visible:ring-ring";
</script>

<div>
  <div class="flex items-end justify-between">
    <h2 class={sideHead} id="chat-projects">Projects</h2>
    <IconAction label="New project" size="sm" class="h-(--nav-row)" onclick={() => { adding = !adding; problem = ""; }}><Plus aria-hidden="true" /></IconAction>
  </div>
  {#if adding}
    <form onsubmit={create} class="space-y-2 pb-2" novalidate>
      <Input {@attach (node: HTMLInputElement) => node.focus()} aria-label="Project name" placeholder="Project name" maxlength={200} bind:value={name}
        onkeydown={(event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); adding = false; } }} />
      {#if projects.data?.can_connect}
        <label class="flex min-h-8 items-center gap-2.5 px-2.5 text-body pointer-coarse:min-h-11"><Checkbox bind:checked={shared} />Share with agents</label>
        {#if shared}<ShareTarget bind:value={target} />{/if}
        <div class="flex justify-end"><Button type="submit" variant="outline" size="sm" class="pointer-coarse:min-h-11" disabled={busy}>Create project</Button></div>
      {/if}
    </form>
  {/if}
  {#if problem}<p class="px-2.5 text-body-sm text-destructive" role="alert">{problem}</p>{/if}
  {#if projects.isError && !projects.data}
    <p class="px-2.5 text-body-sm text-destructive">Could not load projects. <button type="button" class="link" onclick={() => void projects.refetch()}>Retry</button></p>
  {/if}
  <ul class="space-y-px" aria-labelledby="chat-projects">
    {#each rows as project (project.id)}
      <li>
        <div class={cn("flex items-center rounded-md transition-colors duration-operator", here !== project.id && "hover:bg-foreground/5")} data-current={here === project.id ? "" : undefined}>
          <button type="button" class={cn(sideCell, "rounded-md text-muted-foreground outline-hidden hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring")}
            aria-expanded={open.has(project.id)} aria-label={`Conversations of ${project.name}`} onclick={() => { if (!open.delete(project.id)) open.add(project.id); }}>
            <ChevronRight class={cn("h-4 w-4 transition-transform duration-operator", open.has(project.id) && "rotate-90")} aria-hidden="true" />
          </button>
          <a class={link} href={resolve(`chat/project/${project.id}`)} aria-current={here === project.id ? "page" : undefined} onclick={close}><span class="min-w-0 truncate">{project.name}</span>{#if project.fleet}<RadioTower class="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /><span class="sr-only">shared with agents</span>{/if}</a>
        </div>
        {#if open.has(project.id)}
          {@const list = listOf(project.id)}
          <ul class="ml-[1.0625rem] space-y-px border-l pl-2" aria-label={`In ${project.name}`}>
            {#each list?.data?.conversations ?? [] as conversation (conversation.id)}
              <li><a class={cn(link, "px-2", conversationId !== conversation.id && "hover:bg-foreground/5")} data-current={conversationId === conversation.id ? "" : undefined} href={resolve(`chat/${conversation.id}`)} aria-current={conversationId === conversation.id ? "page" : undefined} onclick={close}><span class="min-w-0 truncate">{conversation.title || "New chat"}</span></a></li>
            {/each}
            {#if list?.isError}<li class="px-2 text-body-sm text-destructive">Could not load them.</li>{/if}
            {#if list?.data?.next_cursor != null}<li><a class={cn(link, "px-2 text-muted-foreground hover:text-foreground")} href={resolve(`chat/project/${project.id}`)} onclick={close}>All conversations</a></li>{/if}
            <li><a class={cn(link, "px-2 text-muted-foreground hover:text-foreground")} href={`${resolve("chat")}?project=${project.id}`} onclick={close}><SquarePen class="h-4 w-4 shrink-0" aria-hidden="true" />New chat here</a></li>
          </ul>
        {/if}
      </li>
    {/each}
  </ul>
</div>
