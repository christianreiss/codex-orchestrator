<script lang="ts">
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { base } from "#lib/utils/base-path.ts";
  import { ACCOUNT_LINKS } from "./account-links";
  import { MOBILE_NAV_OVERFLOW, MOBILE_NAV_PRIMARY, NAV_FOOTER, NAV_SECTIONS, isActive, navItemVisible } from "#lib/nav.ts";
  import { usePlansNav } from "./plans-nav.ts";
  import { useFleetEngines, fleetDisabledTitle } from "#lib/engines/fleet-engines.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { signOut } from "#lib/auth/sign-out.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import InsecureApprovalsNavAlert from "./InsecureApprovalsNavAlert.svelte";
  import AgentsNavBadge from "./AgentsNavBadge.svelte";
  import ProjectsNavBadge from "./ProjectsNavBadge.svelte";
  import { insecureApprovalsPendingQuery } from "#lib/api/overview.ts";
  import { actionableRequests } from "#lib/components/hosts/access-requests.ts";
  import Menu from "@lucide/svelte/icons/menu";
  import LogOut from "@lucide/svelte/icons/log-out";
  import Keyboard from "@lucide/svelte/icons/keyboard";

  const path = $derived(page.url.pathname.replace(base, "") || "/");
  const auth = $derived($authStore);
  let menuOpen = $state(false);
  // See Sidebar: engine-specific destinations are annotated, never hidden.
  const fleet = useFleetEngines();
  const plansNav = usePlansNav();
  const pendingApprovals = insecureApprovalsPendingQuery();
  // The menu dot is a call to action: only for an operator who may answer a request (D-8).
  const approvalsAlert = $derived(auth.can("hosts.activate_insecure") && (actionableRequests(pendingApprovals.data?.requests).length > 0 || pendingApprovals.isError));
  const menuActive = $derived([...MOBILE_NAV_OVERFLOW, ...NAV_FOOTER].some((item) => isActive(item, path)));
  // The bar links straight to the frequent hubs. The sheet mirrors the desktop
  // rail: every hub in rail order with its pages beneath it (a one-page hub is
  // a single entry), so every page is reachable on a phone.
  const menuSections = $derived([
    ...NAV_SECTIONS.map((section) => ({
      ...section,
      hubs: section.hubs.map((hub) => { const items = hub.items.filter((item) => navItemVisible(item, { plans: plansNav.visible }) || isActive(item, path)); return { ...hub, label: items.length > 1 ? hub.label : "", menuItems: items }; }),
    })),
    { id: "utilities", label: "Utilities" as const, hubs: [{ id: "utilities", label: "", menuItems: NAV_FOOTER }] },
  ]);

  async function signOutFromMenu() {
    menuOpen = false;
    await signOut();
  }
</script>

<!-- The bar is a size container: when it is narrower than 19.5rem (a 320 px phone at 200 % text) the
     labels no longer fit, so the tabs show only their icons and keep the label as their accessible name
     (ACC-4). Spacing, icons and the badge are in px so five 44 px targets still fit beside Chatty. -->
<nav class="mobile-tabbar @container fixed inset-x-0 bottom-0 z-40 border-t bg-card pb-[env(safe-area-inset-bottom)] md:hidden" aria-label="Mobile primary navigation">
  <ul class="grid h-16 grid-cols-5 gap-[4px] px-[8px] py-[4px] @max-[19.5rem]:h-[64px]">
    {#each MOBILE_NAV_PRIMARY as item (item.id)}
      {@const Icon = item.icon}
      {@const active = isActive(item, path)}
      <li>
        <a href={resolve(item.route.slice(1))} class={cn("relative flex h-full min-w-0 flex-col items-center justify-center gap-1 rounded-md text-caption transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring", active ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground")} aria-current={active ? "page" : undefined}>
          <Icon class="h-[20px] w-[20px] shrink-0" /> <span class="max-w-full truncate @max-[19.5rem]:sr-only">{item.label}</span>{#if item.id === "agents"}<AgentsNavBadge variant="tab" />{:else if item.id === "projects"}<ProjectsNavBadge variant="tab" />{/if}
        </a>
      </li>
    {/each}
    <li>
      <button type="button" class={cn("flex h-full w-full flex-col items-center justify-center gap-1 rounded-md text-caption transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring", menuActive ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground")} onclick={() => (menuOpen = true)} aria-label={approvalsAlert ? "Open navigation menu (insecure approvals need attention)" : "Open navigation menu"} aria-expanded={menuOpen} aria-current={menuActive ? "true" : undefined}>
        <span class="relative"><Menu class="h-[20px] w-[20px]" />{#if approvalsAlert}<span class="absolute -right-[4px] -top-[4px] h-[10px] w-[10px] rounded-full bg-warning ring-2 ring-card" aria-hidden="true"></span>{/if}</span> <span class="@max-[19.5rem]:sr-only">Menu</span>
      </button>
    </li>
  </ul>
</nav>

<Sheet.Root bind:open={menuOpen}>
  <Sheet.Content side="bottom" class="max-h-[86dvh] overflow-y-auto overscroll-contain rounded-t-md border-x border-t bg-background px-4 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-5">
    <Sheet.Header class="text-left"><Sheet.Title>Navigation</Sheet.Title><Sheet.Description>Control, coordinate, and sync every engine in the fleet.</Sheet.Description></Sheet.Header>
    <div class="mt-4 space-y-4">
      <InsecureApprovalsNavAlert variant="sheet" onnavigate={() => (menuOpen = false)} />
      {#each menuSections as section (section.id)}
        <section>
          <h2 class="mb-1 px-1 text-caption font-semibold text-muted-foreground">{section.label}</h2>
          <div class="space-y-2">
            {#each section.hubs as hub (hub.id)}
              <div class={hub.label ? "pt-1" : ""}>
                {#if hub.label}<h3 class="mb-1 px-1 text-body-sm font-medium text-foreground">{hub.label}</h3>{/if}
                <ul class={cn("grid gap-1 sm:grid-cols-2", hub.label && "border-l pl-2")} aria-label={hub.label ? `${hub.label} pages` : undefined}>
                  {#each hub.menuItems as item (item.id)}
                    {@const Icon = item.icon}
                    {@const active = isActive(item, path)}
                    <li><a href={resolve(item.route.slice(1))} class={cn("flex min-h-12 items-center gap-3 rounded-md border px-3 py-2 text-body focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring", active ? "border-primary/30 bg-primary/10 text-primary" : "bg-card hover:bg-muted")} onclick={() => (menuOpen = false)} aria-current={active ? "page" : undefined}><Icon class="h-4 w-4 shrink-0" /><span class="min-w-0"><span class="block font-medium">{item.label}</span><span class="block text-body-sm text-muted-foreground">{item.description}{#if item.engine && !$fleet.isEnabled(item.engine)}<span class="block font-medium">{fleetDisabledTitle(engineLabel(item.engine))}</span>{/if}</span></span></a></li>
                  {/each}
                </ul>
              </div>
            {/each}
          </div>
        </section>
      {/each}
      <button type="button" class="flex h-9 w-full items-center gap-3 rounded-md border bg-card px-3 text-body outline-hidden hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring" onclick={() => { menuOpen = false; window.dispatchEvent(new CustomEvent("codex:open-shortcuts")); }}>
        <Keyboard class="h-4 w-4" /> Keyboard shortcuts <kbd class="keyboard-key ml-auto">?</kbd>
      </button>
      {#if auth.authenticated && auth.user}
        <section class="border-t pt-3">
          <p class="mb-1 px-1 text-body-sm text-muted-foreground">{auth.user.name ?? auth.user.username}</p>
          <div class="grid grid-cols-2 gap-2">
            {#each ACCOUNT_LINKS as link (link.hash)}
              <a href={resolve(`account${link.hash}`)} class="flex h-9 items-center justify-center rounded-md border bg-card px-2 text-body-sm outline-hidden hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring" onclick={() => (menuOpen = false)}>{link.label}</a>
            {/each}
            <button type="button" class="flex h-9 items-center justify-center gap-2 rounded-md border bg-card px-2 text-body-sm text-destructive outline-hidden hover:bg-destructive-muted focus-visible:ring-2 focus-visible:ring-ring" onclick={signOutFromMenu}><LogOut class="h-3.5 w-3.5" />Sign out</button>
          </div>
        </section>
      {/if}
    </div>
  </Sheet.Content>
</Sheet.Root>
