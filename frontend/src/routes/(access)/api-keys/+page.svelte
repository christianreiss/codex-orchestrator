<script lang="ts">
  /**
   * API keys: one page for the gateway APIs. Gateway keys (who may call), Routing
   * (who answers each API) and one tab per provider (the provider accounts a
   * provider answer spends; OpenAI and Anthropic never share a table). The tab
   * lives in `?tab=` so a link, reload or Back lands on it; a hash from an older
   * link picks the tab that holds it, and the retired `?tab=provider-keys` opens
   * its provider tab. A provider whose engine is switched off has no tab (INT-1).
   */
  import { onMount, tick, untrack } from "svelte";
  import { goto } from "$app/navigation";
  import { base } from "$app/paths";
  import { page } from "$app/state";
  import { PageShell } from "$lib/components/page";
  import * as Tabs from "$lib/components/ui/tabs";
  import type { ApiKeyEngine } from "$lib/api/types";
  import GatewayKeysPanel from "$lib/components/api-keys/GatewayKeysPanel.svelte";
  import RoutingPanel from "$lib/components/api-keys/RoutingPanel.svelte";
  import ProviderKeysPanel from "$lib/components/provider-keys/ProviderKeysPanel.svelte";
  import { useFleetEngines } from "$lib/engines/fleet-engines";
  import {
    API_KEYS_TAB_LABEL,
    LEGACY_PROVIDER_TAB,
    PROVIDER_TABS,
    PROVIDER_TAB_ENGINE,
    apiKeysTabForHash,
    apiKeysTabSearch,
    isApiKeysTab,
    resolveApiKeysTab,
    type ApiKeysTab,
  } from "$lib/components/api-keys/tabs";

  const fleet = useFleetEngines();
  const shownProviders = $derived(PROVIDER_TABS.filter((tab) => $fleet.isEnabled(PROVIDER_TAB_ENGINE[tab])));
  const requested = $derived(page.url.searchParams.get("tab") ?? "");
  const current = $derived<ApiKeysTab>(resolveApiKeysTab(requested, page.url.hash, shownProviders));
  // A provider tab opened by link while its engine is off stays visible, so the page says why.
  const tabs = $derived<ApiKeysTab[]>(["keys", "routing", ...PROVIDER_TABS.filter((tab) => shownProviders.includes(tab) || tab === current)]);

  // The retired single Provider keys tab: rewrite the URL to the provider tab it opened.
  $effect(() => {
    if (requested !== LEGACY_PROVIDER_TAB) return;
    const target = current;
    untrack(() => void goto(tabHref(target, page.url.hash), { replaceState: true, noScroll: true, keepFocus: true }));
  });

  // A tab mounts on first visit and then stays, so a draft or filter in one tab survives a look at
  // another, and a direct link to a provider tab never waits on the Routing queries (`settings.read`).
  let visited = $state<Set<ApiKeysTab>>(new Set());
  $effect(() => { if (!visited.has(current)) visited = new Set([...visited, current]); });

  let vendor = $state<ApiKeyEngine | "all">("all");

  const tabHref = (tab: ApiKeysTab, hash = "") => `${base}/api-keys${apiKeysTabSearch(page.url.searchParams, tab)}${hash}`;

  function selectTab(tab: string) {
    if (!isApiKeysTab(tab) || tab === current) return;
    // A new history entry, so Back returns to the previous tab.
    void goto(tabHref(tab), { noScroll: true, keepFocus: true });
  }

  function showKeys(next: ApiKeyEngine) {
    vendor = next;
    void goto(tabHref("keys"), { noScroll: true }).then(() => tick()).then(() => document.getElementById("api-keys")?.scrollIntoView({ block: "start" }));
  }

  let followedHash = "";

  async function follow(hash: string) {
    followedHash = hash;
    const tab = apiKeysTabForHash(hash);
    if (tab && tab !== current) await goto(tabHref(tab, hash), { replaceState: true, noScroll: true, keepFocus: true });
    const id = decodeURIComponent(hash.replace(/^#/, ""));
    if (!id) return;
    await tick();
    // A lazily mounted tab renders its rows after the first paint and pushes the target down.
    for (const delay of [0, 250, 700]) {
      setTimeout(() => requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: "start" })), delay);
    }
  }

  // A client-side navigation (a link to another tab's section) changes the hash without `hashchange`.
  $effect(() => {
    const hash = page.url.hash;
    untrack(() => { if (hash && hash !== followedHash) void follow(hash); });
  });

  onMount(() => {
    void follow(location.hash);
    const onHash = () => void follow(location.hash);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  });
</script>

<PageShell title="API keys" description="Who may call the fleet's API endpoints, who answers each API, and the provider API keys a provider answer spends." width="wide">
  <Tabs.Root value={current} onValueChange={selectTab} class="flex flex-col gap-4">
    <!-- At 320 px the tabs scroll inside this strip, never the page. -->
    <div class="-m-1 max-w-full overflow-x-auto p-1">
      <Tabs.List class="w-max justify-start" aria-label="API keys sections">
        {#each tabs as tab (tab)}
          <Tabs.Trigger value={tab} class="shrink-0">{API_KEYS_TAB_LABEL[tab]}</Tabs.Trigger>
        {/each}
      </Tabs.List>
    </div>

    <Tabs.Content value="keys">{#if visited.has("keys") || current === "keys"}<GatewayKeysPanel bind:vendor />{/if}</Tabs.Content>
    <Tabs.Content value="routing">{#if visited.has("routing") || current === "routing"}<RoutingPanel onShowKeys={showKeys} />{/if}</Tabs.Content>
    {#each PROVIDER_TABS as tab (tab)}
      <Tabs.Content value={tab}>{#if visited.has(tab) || current === tab}<ProviderKeysPanel provider={tab} />{/if}</Tabs.Content>
    {/each}
  </Tabs.Root>
</PageShell>
