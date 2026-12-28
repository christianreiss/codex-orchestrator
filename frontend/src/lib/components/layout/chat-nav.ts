/**
 * Whether "Chat" is listed in the rail, the phone menu and the palette: for a reader with `chat.use`, while
 * the module is on. Shares the chat page's status read, so `chat.changed` and `settings.changed` refresh it.
 */
import { createQuery } from "@tanstack/svelte-query";
import { get } from "svelte/store";
import { chatApi, chatKeys } from "#lib/api/chat.ts";
import { authStore } from "#lib/stores/auth.ts";

export function useChatNav(): { readonly visible: boolean } {
  const status = createQuery(() => ({
    queryKey: chatKeys.status,
    queryFn: chatApi.status,
    enabled: get(authStore).authenticated && get(authStore).can("chat.use"),
    retry: false,
  }));
  return { get visible() { return Boolean(get(authStore).can("chat.use") && status.data?.enabled); } };
}
