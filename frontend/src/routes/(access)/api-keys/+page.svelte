<script lang="ts">
  /**
   * API keys, one tab per question: which apps may use the server's AI, who answers them, and which
   * provider accounts that spends. The tab lives in `?tab=`, a hash opens the tab that holds its section,
   * and links from older versions of the page still land (`tabs.ts`).
   */
  import { untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import BookOpen from "@lucide/svelte/icons/book-open";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import Link from "@lucide/svelte/icons/link";
  import Plus from "@lucide/svelte/icons/plus";
  import Replace from "@lucide/svelte/icons/replace";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import AddressesSheet from "#lib/components/api-keys/AddressesSheet.svelte";
  import KeyRequests from "#lib/components/api-keys/KeyRequests.svelte";
  import KeysList from "#lib/components/api-keys/KeysList.svelte";
  import NewKeyDialog from "#lib/components/api-keys/NewKeyDialog.svelte";
  import RoutingPanel from "#lib/components/api-keys/RoutingPanel.svelte";
  import { GATEWAY_SURFACES } from "#lib/components/api-keys/gateway-model.ts";
  import { API_KEYS_TABS, API_KEYS_TAB_LABEL, apiKeysTabForHash, apiKeysTabSearch, isApiKeysTab, isProvider, providerForHash, resolveApiKeysTab, type ApiKeysTab } from "#lib/components/api-keys/tabs.ts";
  import { IconAction, Notice, PageShell, ReadOnly } from "#lib/components/page/index.ts";
  import ProviderKeysPanel from "#lib/components/provider-keys/ProviderKeysPanel.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import * as Tabs from "#lib/components/ui/tabs/index.ts";
  import { apiStateQuery } from "#lib/api/settings.ts";
  import type { ApiKeyEngine } from "#lib/api/types.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { followHash } from "#lib/utils/follow-hash.svelte.ts";
  import type { Verdict } from "#lib/verdict/verdict.ts";

  const apiState = apiStateQuery();
  const canManage = $derived($authStore.can("keys.manage"));

  const requested = $derived(page.url.searchParams.get("tab") ?? "");
  const current = $derived(resolveApiKeysTab(requested));
  const tabHref = (tab: ApiKeysTab, hash = "", search: string | URLSearchParams = page.url.search) => resolve(`api-keys${apiKeysTabSearch(new URLSearchParams(search), tab)}${hash}`);

  // The tab each provider once had: rewrite the URL to its group on the Provider keys tab.
  $effect(() => {
    if (!isProvider(requested)) return;
    const hash = providerForHash(page.url.hash) ? page.url.hash : `#provider-${requested}`;
    untrack(() => void goto(tabHref("provider-keys", hash), { replace: true, reset: false }));
  });
  followHash(async (hash) => {
    const tab = apiKeysTabForHash(hash);
    if (tab && tab !== current) await goto(tabHref(tab, hash), { replace: true, reset: false });
  });

  // A tab mounts on its first visit and then stays, so a draft or filter survives a look at another one.
  let visited = $state<Set<ApiKeysTab>>(new Set());
  $effect(() => { if (!visited.has(current)) visited = new Set([...visited, current]); });
  const shown = (tab: ApiKeysTab) => visited.has(tab) || current === tab;

  /** A new history entry, so Back returns to the previous tab. */
  function selectTab(tab: string): void {
    if (isApiKeysTab(tab) && tab !== current) void goto(tabHref(tab), { reset: false });
  }
  function showKeys(engine: ApiKeyEngine): void {
    const search = new URLSearchParams(page.url.search);
    search.delete("q");
    search.set("api", engine);
    void goto(tabHref("keys", "", search), { reset: false });
  }

  const verdicts = $state<Record<ApiKeysTab, Verdict | null>>({ keys: null, routing: null, "provider-keys": null });
  let addressesOpen = $state(false);
  let setAllOpen = $state(false);
  let setAllReason = $state<string | null>(null);
  let addingProviderKey = $state(false);

  let newKeyOpen = $state(false);
  let newKeyEngine = $state<ApiKeyEngine>("openai");
  function newKey(engine?: ApiKeyEngine): void {
    newKeyEngine = engine ?? GATEWAY_SURFACES.find((entry) => entry.keys === page.url.searchParams.get("api"))?.keys ?? "openai";
    newKeyOpen = true;
  }
  function forgetLink(): void {
    if (page.url.searchParams.get("dialog") !== "new") return;
    const url = new URL(page.url.href);
    url.searchParams.delete("dialog");
    url.searchParams.delete("engine");
    void goto(url, { replace: true, reset: false });
  }
  // `?dialog=new&engine=…` opens the sheet, but never what the button would not.
  $effect(() => {
    if (page.url.searchParams.get("dialog") !== "new") return;
    const engine = GATEWAY_SURFACES.find((entry) => entry.keys === page.url.searchParams.get("engine"))?.keys;
    untrack(() => {
      if (canManage) newKey(engine ?? "openai");
      else { toast.info(readOnlyReason("keys.manage").replace("Changing this", "Creating a key")); forgetLink(); }
    });
  });
</script>

<PageShell title="API keys" description="Let your apps use AI through this server." verdict={verdicts[current]} phoneVerdict={["warning", "danger"].includes(verdicts[current]?.lead.tone ?? "") ? "lead" : "hidden"} width="wide" inlineActions>
  {#snippet actions()}
    {#if current === "keys"}
      <IconAction label="Addresses" onclick={() => (addressesOpen = true)} class={canManage ? "max-sm:hidden" : undefined}><Link aria-hidden="true" /></IconAction>
      {#if canManage}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>{#snippet child({ props })}<Button {...props} variant="ghost" size="icon" class="pointer-coarse:h-11 pointer-coarse:w-11" aria-label="More actions"><Ellipsis class="h-4 w-4" aria-hidden="true" /></Button>{/snippet}</DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" class="w-56">
            <DropdownMenu.Item class="sm:hidden" onclick={() => (addressesOpen = true)}><Link aria-hidden="true" />Addresses</DropdownMenu.Item>
            <DropdownMenu.Item disabled={setAllReason !== null} title={setAllReason ?? undefined} onclick={() => (setAllOpen = true)}><Replace aria-hidden="true" />Set all to…</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
        <Button onclick={() => newKey()}><Plus class="h-4 w-4" aria-hidden="true" />New key</Button>
      {/if}
    {:else if current === "routing"}
      <IconAction label="How answers work (manual)" href={resolve("manual/shortcuts-api")}><BookOpen aria-hidden="true" /></IconAction>
    {:else if canManage}
      <Button onclick={() => (addingProviderKey = true)}><Plus class="h-4 w-4" aria-hidden="true" />Add key</Button>
    {/if}
  {/snippet}

  <Tabs.Root value={current} onValueChange={selectTab}>
    <Tabs.List aria-label="API keys sections">
      {#each API_KEYS_TABS as tab (tab)}<Tabs.Trigger value={tab}>{API_KEYS_TAB_LABEL[tab]}</Tabs.Trigger>{/each}
    </Tabs.List>
    <Tabs.Content value="keys">
      {#if shown("keys")}
        <div id="api-keys" class="scroll-mt-20 space-y-4">
          {#if !canManage}<ReadOnly needs="keys.manage" />{/if}
          {#if apiState.data?.disabled}
            <Notice tone="warning" title="All API traffic is off" description="No app gets an answer until it is back on.">
              {#snippet action()}<Button variant="outline" size="sm" href={resolve("api-keys?tab=routing#service-availability")}>Open the switch</Button>{/snippet}
            </Notice>
          {/if}
          <KeyRequests />
          <KeysList bind:setAllOpen bind:setAllReason bind:verdict={verdicts.keys} />
        </div>
      {/if}
    </Tabs.Content>
    <Tabs.Content value="routing">{#if shown("routing")}<RoutingPanel onShowKeys={showKeys} bind:verdict={verdicts.routing} />{/if}</Tabs.Content>
    <Tabs.Content value="provider-keys">{#if shown("provider-keys")}<ProviderKeysPanel bind:adding={addingProviderKey} bind:verdict={verdicts["provider-keys"]} />{/if}</Tabs.Content>
  </Tabs.Root>
</PageShell>

<AddressesSheet open={addressesOpen} onOpenChange={(next) => (addressesOpen = next)} />
{#if canManage}<NewKeyDialog open={newKeyOpen} defaultEngine={newKeyEngine} onOpenChange={(next) => { newKeyOpen = next; if (!next) forgetLink(); }} />{/if}
