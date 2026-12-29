/**
 * Whether Iris Chat can be reached: the mode switch and the palette offer it to a reader with `chat.use`, while
 * the module is on. Shares the chat page's status read, so `chat.changed` and `settings.changed` refresh it.
 */
import { createQuery } from "@tanstack/svelte-query";
import { get } from "svelte/store";
import { chatApi, chatKeys } from "#lib/api/chat.ts";
import { authStore } from "#lib/stores/auth.ts";

export function useChatNav(): { readonly visible: boolean; /** Not known yet: whoever draws the switch keeps its place free. */ readonly pending: boolean } {
  const may = () => get(authStore).authenticated && get(authStore).can("chat.use");
  const status = createQuery(() => ({
    queryKey: chatKeys.status,
    queryFn: chatApi.status,
    enabled: may(),
    retry: false,
  }));
  return {
    get visible() { return Boolean(may() && status.data?.enabled); },
    get pending() { return may() && status.isPending; },
  };
}
