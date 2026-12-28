<script lang="ts">
  import "#lib/styles/tokens.css";
  import "#lib/styles/md-prose.css";
  import "../app.css";
  import { onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { base } from "#lib/utils/base-path.ts";
  import { browser } from "$app/env";
  import { QueryClient, QueryClientProvider } from "@tanstack/svelte-query";
  import "#lib/api/query-results.ts";
  import { accessDenied } from "#lib/api/access-denied.ts";
  import { toast } from "svelte-sonner";
  import { ModeWatcher } from "mode-watcher";
  // Not from the page barrel, which would add every page component to the sign-in download.
  import AuthShell from "#lib/components/page/AuthShell.svelte";
  import LoadingFrame from "#lib/components/layout/LoadingFrame.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import Toaster from "#lib/components/feedback/Toaster.svelte";
  import { commandPalette } from "#lib/stores/command-palette.ts";
  import { keepFocus } from "#lib/utils/restore-focus.ts";
  import { bindGlobalShortcuts } from "#lib/utils/shortcuts.ts";
  import { authActions, authStore } from "#lib/stores/auth.ts";
  import { hydrateTheme } from "#lib/stores/theme.ts";
  import { createWsClient, type WsClientHandle } from "#lib/ws/client.ts";
  import { sessionMayHaveChanged, wireWsToQueryClient } from "#lib/ws/events.ts";
  import { setWsStatus } from "#lib/stores/ws-status.ts";
  import { setupStatusOptions } from "#lib/api/setup.ts";

  let { children } = $props();

  const auth = $derived($authStore);
  const path = $derived(page.url.pathname.replace(base, "") || "/");

  // Routes that render outside the AppShell (login, password reset, device-code approval).
  const STANDALONE = ["/setup", "/login", "/password/reset"];
  const standalone = $derived(STANDALONE.some((p) => path === p || path.startsWith(p + "/")));

  // Iris Chat is signed in like the console, but brings its own shell: no console sidebar.
  const chat = $derived(path === "/chat" || path.startsWith("/chat/"));
  // The browser's screen in a window of its own: only the screen, no console around it.
  const detached = $derived(path === "/browser/window");

  // PageShell/AuthShell own titles, including resolved object names.

  // The signed-in shell is its own chunk, so the sign-in screens stay small.
  // A console page starts loading it at once, beside the session check; a
  // standalone screen only once someone is signed in.
  type SignedIn = typeof import("#lib/components/layout/signed-in.ts");
  let shell = $state.raw<SignedIn | null>(null);
  let shellFailed = $state(false);
  let shellRequest: Promise<void> | null = null;
  function loadShell(): void {
    shellRequest ??= import("#lib/components/layout/signed-in.ts").then(
      (module) => { shell = module; shellFailed = false; },
      () => { shellRequest = null; shellFailed = true; },
    );
  }
  const initialPath = page.url.pathname.replace(base, "") || "/";
  if (browser && !STANDALONE.some((p) => initialPath === p || initialPath.startsWith(p + "/"))) loadShell();
  $effect(() => { if (auth.authenticated) loadShell(); });

  function createQueryClient() {
    return new QueryClient({
      defaultOptions: {
        // A 403 will not change on retry; show "No access" at once.
        queries: { staleTime: 30_000, refetchOnWindowFocus: false, retry: (failures, error) => !accessDenied(error) && failures < 1 },
      },
    });
  }

  let queryClient = $state.raw(createQueryClient());
  let wsHandle: WsClientHandle | null = $state(null);
  let stopSessionStream: (() => void) | undefined;
  let setupError = $state<string | null>(null);

  // sessionStorage can throw (private mode, blocked storage); without it we
  // cannot remember the redirect, so fail closed and never redirect rather
  // than bouncing every navigation back to the wizard.
  const SETUP_REDIRECT_KEY = "codex:setup-redirected";
  function setupRedirected(actorId: string): boolean {
    try {
      return sessionStorage.getItem(SETUP_REDIRECT_KEY) === actorId;
    } catch {
      return true;
    }
  }
  function markSetupRedirected(actorId: string): void {
    try {
      sessionStorage.setItem(SETUP_REDIRECT_KEY, actorId);
    } catch {
      // ignored — see above
    }
  }

  function openNewHostSheet(): void {
    void goto(resolve("hosts?dialog=new-host"));
    window.dispatchEvent(new CustomEvent("codex:open-new-host"));
  }

  onMount(() => {
    if (!browser) return;

    let previousScope: string | null = null;
    let previousActor: string | null = null;
    let checkingSetup = false;
    const unsubscribeAuth = authStore.subscribe((state) => {
      const currentPath = window.location.pathname.replace(base, "") || "/";
      const isStandalone = STANDALONE.some((p) => currentPath === p || currentPath.startsWith(p + "/"));
      if (state.loading || state.unreachable) return;
      const actorId = state.authenticated && state.user ? String(state.user.id) : null;
      const scope = actorId === null ? null : JSON.stringify([
        actorId, state.authorizationMode, [...state.capabilities].sort(), [...state.roles].sort(),
      ]);
      if (previousScope !== scope) {
        stopSessionStream?.();
        stopSessionStream = undefined;
        wsHandle = null;
        setWsStatus("disabled");
        if (previousScope !== null) {
          // Late promises and mutation callbacks keep only the retired client.
          queryClient.clear();
          queryClient = createQueryClient();
          commandPalette.close();
          toast.dismiss();
        }
        if (actorId !== null) {
          const handle = createWsClient();
          wsHandle = handle;
          const unwire = wireWsToQueryClient(queryClient, handle.events);
          const unwatch = handle.status.subscribe(setWsStatus);
          const unauth = handle.events.subscribe(event => {
            if (event && sessionMayHaveChanged(event)) void authActions.recheck();
          });
          stopSessionStream = () => { unwire(); unwatch(); unauth(); handle.stop(); };
          if (actorId !== previousActor) void hydrateTheme();
        }
        previousActor = actorId;
        previousScope = scope;
        checkingSetup = false;
        setupError = null;
      }
      if (!state.enforced && currentPath !== "/setup") {
        void goto(resolve("setup"), { replace: true });
      } else if (!state.loading && state.enforced && !state.authenticated && !isStandalone) {
        // Every deep link comes back after sign-in; the login page's own guard
        // keeps `next` to a single-slash base-relative path.
        const target = currentPath + window.location.search + window.location.hash;
        const returnTo = currentPath === "/" || currentPath === "/dashboard" ? "" : `?next=${encodeURIComponent(target)}`;
        void goto(resolve(`login${returnTo}`), { replace: true });
      } else if (!state.loading && state.authenticated && !isStandalone && actorId !== null && !checkingSetup && !setupRedirected(actorId)) {
        // Check first-run setup in the background: infrastructure probes must
        // not hold up authenticated pages. Remember successful checks once per
        // browser session, including established fleets with no wizard history.
        setupError = null;
        checkingSetup = true;
        const client = queryClient;
        void client.fetchQuery({ ...setupStatusOptions, retry: false })
          .then((status) => {
            if (client !== queryClient) return;
            const wizard = status.wizard;
            const open = status.next_actions.some((action) => !action.complete);
            const established = status.owner_created && status.hosts?.total > 0;
            markSetupRedirected(actorId);
            if (!wizard.completed_at && !wizard.dismissed_at && open && !established) {
              void goto(resolve("setup"), { replace: true });
            }
          })
          .catch((err) => {
            if (client === queryClient) setupError = err instanceof Error ? err.message : "API unreachable";
          })
          .finally(() => { if (client === queryClient) checkingSetup = false; });
      }
    });

    const cmdK = (event: KeyboardEvent) => {
      if (auth.authenticated && shell && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        commandPalette.toggle();
      }
    };
    window.addEventListener("keydown", cmdK);

    const recheck = () => { if (auth.authenticated && !auth.loading) void authActions.recheck(); };
    const onVisible = () => { if (document.visibilityState === "visible") recheck(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("codex:session-recheck", recheck);
    const dropFocus = keepFocus();

    return () => {
      dropFocus();
      window.removeEventListener("keydown", cmdK);
      window.removeEventListener("codex:session-recheck", recheck);
      document.removeEventListener("visibilitychange", onVisible);
      stopSessionStream?.();
      unsubscribeAuth();
    };
  });

  // The private shortcuts open parts of the shell (the shortcuts list lives in
  // the palette, Chatty in the shell), so they exist only once it has loaded:
  // a key pressed then always lands.
  $effect(() => {
    if (!auth.authenticated || !shell) return;
    return bindGlobalShortcuts({
      "/": () => commandPalette.open(),
      Escape: () => commandPalette.close(),
      "?": () => window.dispatchEvent(new CustomEvent("codex:open-shortcuts")),
      // Read at the keypress: a role that cannot register a host or use Chatty gets no shortcut for it.
      n: () => { if (!chat && !detached && auth.can("hosts.security_transition")) openNewHostSheet(); },
      c: () => { if (!chat && !detached && auth.can("chatty.use")) window.dispatchEvent(new CustomEvent("codex:toggle-chatty")); },
    });
  });
</script>

<ModeWatcher defaultMode="system" />

{#key queryClient}
  <QueryClientProvider client={queryClient}>
    {#if auth.unreachable}
      <AuthShell title="API unreachable" description={auth.unreachable ?? setupError ?? undefined}>
        <Button onclick={() => { setupError = null; void authActions.refresh(); }}>Retry</Button>
      </AuthShell>
    {:else if standalone}
      {@render children?.()}
    {:else if shellFailed && auth.authenticated}
      <AuthShell title="Console unavailable" description="The console could not be downloaded from this server. Check the connection, then retry.">
        <Button onclick={() => { shellFailed = false; loadShell(); }}>Retry</Button>
      </AuthShell>
    {:else if auth.loading || !auth.enforced || !auth.authenticated || !shell}
      <!-- Settling the session or loading the shell, or the gate above is already sending us to /setup or /login. -->
      <LoadingFrame />
    {:else if detached}
      {@render children?.()}
    {:else if chat}
      {@render children?.()}
      {#if auth.authenticated && wsHandle}
        <shell.InsecureApprovalsAutoPopup events={wsHandle.events} />
      {/if}
    {:else}
      <shell.AppShell>
        {#if setupError}<div role="alert" class="m-4 text-body-sm text-destructive">Setup status unavailable: {setupError}. Your current page and drafts are retained. <Button size="sm" variant="outline" onclick={() => void authActions.recheck()}>Retry setup check</Button></div>{/if}
        {@render children?.()}
      </shell.AppShell>
      {#if auth.authenticated && wsHandle}
        <shell.InsecureApprovalsAutoPopup events={wsHandle.events} />
      {/if}
    {/if}
    {#if auth.authenticated && !auth.unreachable && shell}
      <shell.CommandPalette />
    {/if}
    <Toaster />
  </QueryClientProvider>
{/key}
