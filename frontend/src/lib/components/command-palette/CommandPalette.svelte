<script lang="ts">
  import { onDestroy } from "svelte";
  import { get } from "svelte/store";
  import { authStore } from "#lib/stores/auth.ts";
  import { chattyKeys, fetchChattyStatus } from "#lib/api/chatty.ts";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import KeyRound from "@lucide/svelte/icons/key-round";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { accountsApi, accountsKeys } from "#lib/api/accounts.ts";
  import { displayName, loginNeedsRenewal } from "#lib/components/accounts/account-state.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import ArrowUpRight from "@lucide/svelte/icons/arrow-up-right";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import * as Command from "#lib/components/ui/command/index.ts";
  import ShortcutsModal from "#lib/components/shortcuts/ShortcutsModal.svelte";
  import { commandPalette } from "#lib/stores/command-palette.ts";
  import { getRecentCommandIds, recordRecentCommand } from "#lib/stores/recent-commands.ts";
  import {
    STATIC_COMMANDS,
    buildDynamicSources,
    buildRecentCommands,
    forFleet,
    forRole,
    groupOrder,
    type CommandGroup,
    type CommandSource,
    type PaletteCommand,
  } from "./commands";

  // Resolve the query client synchronously during component init so its
  // `getContext` lookup succeeds. Built dynamic sources fetch their data
  // lazily and cache it.
  let sources: CommandSource[] = [];
  const fleet = useFleetEngines();
  try {
    const qc = useQueryClient();
    sources = buildDynamicSources(qc);
    sources.push(async (query) => {
      const auth = get(authStore);
      if (!auth.can('chatty.use')) return [];
      const named = !query || ['chatty', 'assistant', 'help', 'history', 'conversations'].some(word => word.includes(query.toLowerCase()));
      // Any other query of a few characters can become a question: it opens Chatty with the text in the composer, unsent.
      const question = query.trim();
      if (!named && question.length < 3) return [];
      const status = await qc.fetchQuery({ queryKey: [...chattyKeys.status, auth.user?.id], queryFn: fetchChattyStatus, staleTime: 30000 });
      if (!status.visible) return [];
      if (!named) return [{ id: 'action:ask-chatty', label: `Ask Chatty: ${question}`, description: 'Opens Chatty with this question ready to send', group: 'Actions', run() {
        commandPalette.close();
        window.dispatchEvent(new CustomEvent('codex:open-chatty', { detail: { text: question } }));
      } }];
      return [{ id: 'action:chatty', label: 'Open Chatty', description: 'Ask product questions or get help with administration (C)', group: 'Actions', run() {
        commandPalette.close();
        window.dispatchEvent(new CustomEvent('codex:open-chatty'));
      } }, { id: 'nav:chatty-conversations', label: 'Chatty conversations', description: 'The full Chatty page with your past conversations', group: 'Actions', run() {
        commandPalette.close();
        void goto(resolve("assistant"));
      } }];
    });
    // "Renew sign-in" for each account, opening its renewal on Accounts. With no query only the
    // accounts whose login needs renewal are offered, so the palette does not list the whole pool.
    sources.push(async (query) => {
      const auth = get(authStore);
      if (!auth.can("auth.login") || !auth.can("auth.manage") || !auth.can("auth.read_metadata")) return [];
      const q = query.trim().toLowerCase();
      const generic = ["renew", "login", "log in", "sign in", "account"].some((word) => word.includes(q) || q.includes(word));
      const data = await qc.fetchQuery({ queryKey: accountsKeys.all(), queryFn: accountsApi.list, staleTime: 30_000 });
      const fleetState = get(fleet);
      return (data.accounts ?? [])
        .filter((account) => account.state !== "removing" && fleetState.isEnabled(account.engine))
        .filter((account) => (q ? generic || [account.label, account.email ?? "", displayName(account), engineLabel(account.engine)].some((text) => text.toLowerCase().includes(q)) : loginNeedsRenewal(account)))
        .slice(0, 12)
        .map((account): PaletteCommand => ({
          id: `renew-login:${account.id}`,
          label: `Renew sign-in: ${displayName(account)}`,
          description: `${engineLabel(account.engine)} account${loginNeedsRenewal(account) ? " · sign-in needed" : ""}`,
          group: "Actions",
          icon: KeyRound,
          run() {
            void goto(resolve(`accounts?login=${account.id}`));
            commandPalette.close();
          },
        }));
    });
  } catch {
    sources = [];
  }

  let open = $state(false);
  let query = $state("");
  let dynamicCommands = $state<PaletteCommand[]>([]);
  let dynamicLoading = $state(false);
  let dynamicError = $state(false);
  let recentIds = $state<string[]>([]);

  // Track the latest in-flight request so out-of-order resolutions don't
  // clobber the rendered list.
  let inflightToken = 0;

  const unsubscribe = commandPalette.subscribe((s) => {
    open = s.open;
    if (s.open) {
      query = "";
      dynamicCommands = [];
      recentIds = getRecentCommandIds(get(authStore).user?.id);
    }
  });

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  function refreshDynamic(q: string): void {
    if (debounceTimer) clearTimeout(debounceTimer);
    // Invalidate immediately, including the debounce interval. A slow result
    // for the previous query must never become selectable under the new one.
    const token = ++inflightToken;
    dynamicCommands = [];
    dynamicError = false;
    dynamicLoading = sources.length > 0;
    if (sources.length === 0) return;
    debounceTimer = setTimeout(() => {
      // Resolve each source independently and merge into state as they
      // arrive so the palette stays interactive while requests are flying.
      const pending: PaletteCommand[] = [];
      Promise.allSettled(
        sources.map(async (src) => {
          const r = await src(q);
          if (token !== inflightToken) return;
          pending.push(...r);
          // Stream partial results into the rendered list.
          dynamicCommands = [...pending];
        }),
      ).then((results) => {
        if (token !== inflightToken) return;
        dynamicLoading = false;
        dynamicError = results.some((result) => result.status === "rejected");
      });
    }, 150);
  }

  $effect(() => {
    if (!open) {
      if (debounceTimer) clearTimeout(debounceTimer);
      inflightToken++;
      dynamicLoading = false;
      return;
    }
    refreshDynamic(query);
  });

  onDestroy(() => {
    unsubscribe();
    if (debounceTimer) clearTimeout(debounceTimer);
    inflightToken++;
  });

  function handleOpenChange(next: boolean): void {
    if (next) commandPalette.open();
    else commandPalette.close();
  }

  // Dynamic commands are already filtered against `query` by their source
  // (e.g. project/skill descriptions), which can include fields not present
  // in `cmd.keywords`. Track their ids so the rendered `value` can force a
  // match in cmdk's own re-filtering below, instead of silently losing
  // results that matched on a field cmdk doesn't know about.
  const dynamicIds = $derived(new Set(dynamicCommands.map((c) => c.id)));

  // Static (and by extension "Recent", which only ever wraps static
  // entries) command ids, used to decide what's eligible to be recorded
  // into recent-command history below.
  const staticIds = new Set(STATIC_COMMANDS.map((c) => c.id));

  // Merge static + dynamic commands, group, and order. "Recent" only makes
  // sense as a jump-back-in aid on the empty-query default view — it's
  // dropped once the user is actively searching.
  const grouped = $derived.by(() => {
    const recent = query === "" && recentIds.length > 0 ? buildRecentCommands(recentIds) : [];
    const all = [...forRole(forFleet([...recent, ...STATIC_COMMANDS], $fleet.isEnabled), $authStore.can), ...dynamicCommands];
    const map = new Map<CommandGroup, PaletteCommand[]>();
    for (const cmd of all) {
      const list = map.get(cmd.group) ?? [];
      list.push(cmd);
      map.set(cmd.group, list);
    }
    return [...map.entries()].sort(([a], [b]) => groupOrder(a) - groupOrder(b));
  });

  function selectCommand(cmd: PaletteCommand): void {
    const originalId = cmd.id.startsWith("recent:") ? cmd.id.slice("recent:".length) : cmd.id;
    if (staticIds.has(originalId)) recordRecentCommand(get(authStore).user?.id, originalId);
    void cmd.run();
  }

  function onInput(event: Event): void {
    query = (event.currentTarget as HTMLInputElement).value;
  }
</script>

<Dialog.Root bind:open onOpenChange={handleOpenChange}>
  <Dialog.Content size="xl" class="top-[max(1rem,12dvh)] max-h-[calc(100dvh-2rem)] translate-y-0 gap-0 overflow-hidden p-0 sm:p-0">
    <Dialog.Title class="sr-only">Command palette</Dialog.Title>
    <Dialog.Description class="sr-only">Search pages, hosts, projects, skills and people. Use arrow keys to choose a result and Enter to open it.</Dialog.Description>
    <Command.Root shouldFilter={true} class="[&_[data-cmdk-input-wrapper]]:pl-4 [&_[data-cmdk-input-wrapper]]:pr-14">
      <Command.Input
        autofocus
        value={query}
        oninput={onInput}
        placeholder="Search fleet or run a command…"
        aria-label="Search fleet and commands"
        class="h-16"
      />
      <Command.List class="max-h-[min(420px,55dvh)] overscroll-contain">
        <Command.Empty>
          {#if dynamicLoading}
            <span class="text-muted-foreground">Searching the fleet…</span>
          {:else}
            <span class="block font-medium">No results found</span>
            <span class="mt-1 block text-body-sm text-muted-foreground">Try a host name, project, skill, or page.</span>
          {/if}
        </Command.Empty>
        {#each grouped as [group, items] (group)}
          {#if items.length > 0}
            <Command.Group heading={group}>
              {#each items as cmd (cmd.id)}
                <Command.Item
                  value={`${cmd.id} ${cmd.label} ${cmd.description ?? ""} ${(cmd.keywords ?? []).join(" ")}${
                    dynamicIds.has(cmd.id) ? ` ${query}` : ""
                  }`}
                  onSelect={() => selectCommand(cmd)}
                  class="group min-h-12 rounded-md px-3"
                >
                  {#if cmd.icon}
                    {@const Icon = cmd.icon}
                    <span class="grid h-8 w-8 shrink-0 place-items-center rounded-md border bg-background"><Icon class="h-4 w-4 text-muted-foreground" /></span>
                  {/if}
                  <span class="min-w-0 flex-1">
                    <span class="block truncate font-medium">{cmd.label}</span>
                    {#if cmd.description}<span class="block truncate text-body-sm text-muted-foreground">{cmd.description}</span>{/if}
                  </span>
                  {#if cmd.hint}
                    <kbd
                      class="keyboard-key ml-auto"
                    >
                      {cmd.hint}
                    </kbd>
                  {/if}
                  {#if cmd.group === "Navigation" || dynamicIds.has(cmd.id)}<ArrowUpRight class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />{/if}
                </Command.Item>
              {/each}
            </Command.Group>
          {/if}
        {/each}
      </Command.List>
    </Command.Root>
    <div class="flex items-center justify-between gap-3 border-t bg-muted/40 px-4 py-2 text-caption text-muted-foreground">
      <span role="status" class="flex min-w-0 items-center gap-2">
        {#if dynamicLoading}<LoaderCircle class="h-3.5 w-3.5 shrink-0 animate-spin" />Searching fleet…
        {:else if dynamicError}Some fleet results are unavailable.
        {:else}Navigate your workspace{/if}
      </span>
      <span class="hidden shrink-0 items-center gap-3 sm:flex" aria-hidden="true"><span><kbd class="keyboard-key">↑ ↓</kbd> select</span><span><kbd class="keyboard-key">↵</kbd> open</span><span><kbd class="keyboard-key">Esc</kbd> close</span></span>
    </div>
  </Dialog.Content>
</Dialog.Root>

<!-- Globally mounted shortcuts modal. Opens via the `codex:open-shortcuts`
     window event, dispatched by single-key `?` and navigation help controls. -->
<ShortcutsModal />
