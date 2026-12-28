/**
 * Whether the Browser page is listed in the rail and the phone menu: always for
 * whoever may control it, because the page holds its switch and its
 * installation; for other readers only while the browser is on. Shares the
 * page's own query, so `browser.changed` refreshes it; no polling.
 */
import { createQuery } from "@tanstack/svelte-query";
import { browserKeys, readBrowserState } from "#lib/api/browser.ts";
import { authStore } from "#lib/stores/auth.ts";
import { get } from "svelte/store";

export function useBrowserNav(): { readonly visible: boolean } {
  const state = createQuery(() => ({
    queryKey: browserKeys.state,
    queryFn: readBrowserState,
    enabled: get(authStore).authenticated && get(authStore).can("admin.read") && !get(authStore).can("browser.control"),
    retry: false,
  }));
  return {
    get visible() {
      return get(authStore).can("browser.control") || Boolean(state.data?.enabled);
    },
  };
}
