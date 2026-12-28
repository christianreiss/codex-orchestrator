<script lang="ts">
  /** The console's search (Ctrl K, /): pages and the views inside them, actions, and the fleet's hosts, projects, skills and people. */
  import { onDestroy } from "svelte";
  import { get } from "svelte/store";
  import { fade } from "svelte/transition";
  import { computeCommandScore } from "bits-ui";
  import { useQueryClient } from "@tanstack/svelte-query";
  import KeyRound from "@lucide/svelte/icons/key-round";
  import { useChatNav } from "#lib/components/layout/chat-nav.ts";
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { accountsApi, accountsKeys } from "#lib/api/accounts.ts";
  import { chattyKeys, fetchChattyStatus } from "#lib/api/chatty.ts";
  import { displayName, loginNeedsRenewal } from "#lib/components/accounts/account-state.ts";
  import ChattyMascot from "#lib/components/chatty/ChattyMascot.svelte";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { StatusDot } from "#lib/components/page/index.ts";
  import ShortcutsModal from "#lib/components/shortcuts/ShortcutsModal.svelte";
  import * as Command from "#lib/components/ui/command/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { commandPalette } from "#lib/stores/command-palette.ts";
  import { getRecentCommandIds, recordRecentCommand } from "#lib/stores/recent-commands.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import { STATIC_COMMANDS, buildDynamicSources, buildRecentCommands, forFleet, forRole, type CommandSource, type PaletteCommand } from "./commands";
  import { listCommands } from "./rank";

  // Resolve the query client synchronously during component init so its
  // `getContext` lookup succeeds. The sources fetch lazily and cache.
  let sources: CommandSource[] = [];
  const fleet = useFleetEngines();
  const chatNav = useChatNav();
  try {
    const qc = useQueryClient();
    sources = buildDynamicSources(qc);
    sources.push(async (query) => {
      const auth = get(authStore);
      if (!auth.can("chatty.use")) return [];
      const question = query.trim();
      const named = !question || ["ask chatty", "assistant", "help", "history", "conversations"].some((word) => word.includes(question.toLowerCase()));
      // Any other text of a few characters can become a question: it opens Chatty with the text in the composer, unsent.
      if (!named && question.length < 3) return [];
      const status = await qc.fetchQuery({ queryKey: [...chattyKeys.status, auth.user?.id], queryFn: fetchChattyStatus, staleTime: 30000 });
      if (!status.visible) return [];
      const ask = (detail?: { text: string }) => () => {
        commandPalette.close();
        window.dispatchEvent(new CustomEvent("codex:open-chatty", { detail }));
      };
      if (!named) return [{ id: "action:ask-chatty", label: `Ask Chatty: ${question}`, group: "Chatty", icon: ChattyMascot, run: ask({ text: question }) }];
      return [
        { id: "action:chatty", label: "Ask Chatty", hint: "C", group: "Actions", icon: ChattyMascot, run: ask() },
        { id: "nav:chatty-conversations", label: "Go to Chatty conversations", name: "Chatty conversations", description: "Past conversations on a page of their own", group: "Navigation", icon: ChattyMascot, run() {
          commandPalette.close();
          void goto(resolve("assistant"));
        } },
      ];
    });
    // "Renew sign-in" for each account, opening its renewal on Accounts. With no query only the
    // accounts whose login needs renewal are offered, so the search does not list the whole pool.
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
  let found = $state<PaletteCommand[]>([]);
  let searching = $state(false);
  let failed = $state(false);
  let recentIds = $state<string[]>([]);
  // The best match is the selected row, also when it arrives late, until the reader picks another.
  let selected = $state("");
  let chosen = false;

  // Track the latest in-flight request so out-of-order resolutions don't
  // clobber the rendered list.
  let inflightToken = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const unsubscribe = commandPalette.subscribe((s) => {
    open = s.open;
    if (s.open) {
      query = "";
      found = [];
      chosen = false;
      recentIds = getRecentCommandIds(get(authStore).user?.id);
    }
  });

  function refresh(q: string): void {
    if (debounceTimer) clearTimeout(debounceTimer);
    // Invalidate immediately, including the debounce interval. A slow result
    // for the previous query must never become selectable under the new one.
    const token = ++inflightToken;
    found = [];
    failed = false;
    searching = sources.length > 0;
    if (sources.length === 0) return;
    debounceTimer = setTimeout(() => {
      // Each source adds its results as they arrive, so the list stays usable meanwhile.
      const pending: PaletteCommand[] = [];
      void Promise.allSettled(
        sources.map(async (source) => {
          const rows = await source(q);
          if (token !== inflightToken) return;
          pending.push(...rows);
          found = [...pending];
        }),
      ).then((results) => {
        if (token !== inflightToken) return;
        searching = false;
        failed = results.some((result) => result.status === "rejected");
      });
    }, q ? 150 : 0);
  }

  function stop(): void {
    if (debounceTimer) clearTimeout(debounceTimer);
    inflightToken++;
  }

  $effect(() => {
    if (open) refresh(query);
    else { stop(); searching = false; }
  });

  onDestroy(() => { unsubscribe(); stop(); });

  // Iris Chat is offered only to who may use it, while its module is on.
  const offered = $derived(forRole(forFleet([...buildRecentCommands(recentIds), ...STATIC_COMMANDS], $fleet.isEnabled), $authStore.can).filter((command) => chatNav.visible || !command.id.endsWith("nav:/chat")));
  const listed = $derived(listCommands(query.trim() ? offered.filter((command) => command.group !== "Recent") : offered, found, query, computeCommandScore));
  const count = $derived(listed.reduce((sum, [, commands]) => sum + commands.length, 0));

  const best = $derived(listed[0]?.[1][0]?.id ?? "");
  $effect(() => { if (!chosen) selected = best; });
  function select(value: string): void {
    if (value && value !== best) chosen = true;
    selected = value;
  }

  // Only commands known here can come back as "Recent".
  const staticIds = new Set(STATIC_COMMANDS.map((command) => command.id));

  function runCommand(command: PaletteCommand): void {
    const id = command.id.replace(/^recent:/, "");
    if (staticIds.has(id)) recordRecentCommand(get(authStore).user?.id, id);
    void command.run();
  }

  function onInput(event: Event): void {
    chosen = false;
    query = (event.currentTarget as HTMLInputElement).value;
  }

  function retry(event: MouseEvent): void {
    (event.currentTarget as HTMLElement).closest("[role=dialog]")?.querySelector("input")?.focus();
    refresh(query);
  }
</script>

<Dialog.Root bind:open onOpenChange={(next) => (next ? commandPalette.open() : commandPalette.close())}>
  <Dialog.Content size="xl" class="top-4 translate-y-0 gap-0 overflow-hidden p-0 pointer-coarse:[&>button]:top-2.5 sm:top-[12dvh] sm:p-0">
    <Dialog.Title class="sr-only">Search</Dialog.Title>
    <Dialog.Description class="sr-only">Search pages, hosts, projects, skills and people. Use arrow keys to choose a result and Enter to open it.</Dialog.Description>
    <p class="sr-only" role="status">{searching ? "" : failed ? "Some results are missing." : query.trim() ? `${count} ${count === 1 ? "result" : "results"}` : ""}</p>
    <Command.Root shouldFilter={false} value={selected} onValueChange={select} class="[&_[data-cmdk-input-wrapper]]:pl-4 [&_[data-cmdk-input-wrapper]]:pr-14">
      <Command.Input autofocus value={query} oninput={onInput} placeholder="Search fleet or run a command…" aria-label="Search fleet and commands" class="h-16" />
      <Command.List class="max-h-[min(30rem,60dvh)] overscroll-contain">
        <Command.Empty class="px-4 py-10 text-body text-muted-foreground [overflow-wrap:anywhere]">{searching ? "Searching the fleet…" : `Nothing matches “${query.trim()}”.`}</Command.Empty>
        {#each listed as [group, commands] (group)}
          <!-- The typed text as a question needs no heading: its row says what it does. -->
          <Command.Group heading={group === "Chatty" ? undefined : group} class={group === "Chatty" && listed.length > 1 ? "mt-1 border-t pt-2" : undefined}>
            {#each commands as command (command.id)}
              <Command.Item value={command.id} onSelect={() => runCommand(command)} class="group/row gap-3 data-[selected]:bg-accent pointer-coarse:min-h-11">
                {#if command.engine}<EngineMark engine={command.engine} class="text-muted-foreground group-data-[selected]/row:text-primary" />
                {:else if command.icon}{@const Icon = command.icon}<Icon class="h-4 w-4 shrink-0 text-muted-foreground group-data-[selected]/row:text-primary" aria-hidden="true" />{/if}
                <span class="min-w-0 flex-1 sm:flex sm:items-baseline sm:gap-2.5">
                  <span class="block truncate font-medium sm:shrink-0 sm:max-w-full">{#if command.name}<span class="sr-only">{command.label.slice(0, -command.name.length)}</span>{/if}{command.name ?? command.label}</span>
                  {#if command.description}{" "}<span class="block min-w-0 truncate text-body-sm text-muted-foreground">{command.description}</span>{/if}
                </span>
                {#if command.place}<span class="shrink-0 text-body-sm text-muted-foreground" aria-hidden="true">{command.place}</span>{/if}
                {#if command.hint}<kbd class="keyboard-key pointer-coarse:hidden">{command.hint}</kbd>{/if}
              </Command.Item>
            {/each}
          </Command.Group>
        {/each}
      </Command.List>
    </Command.Root>
    <div class={["flex min-h-9 items-center justify-between gap-3 border-t px-4 text-caption font-normal text-muted-foreground", !failed && "max-sm:hidden"]}>
      <span class="flex min-w-0 items-center gap-2">
        {#if failed}<StatusDot state="attention" />Some results are missing.<button type="button" class="link" onclick={retry}>Try again</button>
        {:else if searching}<span class="flex items-center gap-2" in:fade={{ delay: motionMs(300), duration: motionMs(150) }}><LoaderCircle class="h-3.5 w-3.5 animate-spin" aria-hidden="true" />Searching</span>{/if}
      </span>
      <span class="hidden shrink-0 items-center gap-4 sm:flex" aria-hidden="true">
        <span class="flex items-center gap-1.5"><kbd class="keyboard-key">↑</kbd><kbd class="keyboard-key">↓</kbd>choose</span><span class="flex items-center gap-1.5"><kbd class="keyboard-key">↵</kbd>open</span><span class="flex items-center gap-1.5"><kbd class="keyboard-key">Esc</kbd>close</span>
      </span>
    </div>
  </Dialog.Content>
</Dialog.Root>

<!-- Opened by `?` and the account menu through the `codex:open-shortcuts` window event. -->
<ShortcutsModal />
