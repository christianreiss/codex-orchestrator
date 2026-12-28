/**
 * Whether somebody is looking at the open conversation, and how many others hold something new. Shares the
 * list's first read, so `chat.changed` keeps the count current.
 */
import { createInfiniteQuery, createQuery } from "@tanstack/svelte-query";
import { get } from "svelte/store";
import { chatApi, chatKeys } from "#lib/api/chat.ts";
import { authStore } from "#lib/stores/auth.ts";
import { chatUi } from "./state.svelte.ts";

export function useUnread(current: () => string | null): { readonly looking: boolean; readonly count: number } {
  let visible = $state(typeof document === "undefined" || document.visibilityState === "visible");
  $effect(() => {
    const change = () => (visible = document.visibilityState === "visible");
    document.addEventListener("visibilitychange", change);
    return () => document.removeEventListener("visibilitychange", change);
  });
  const may = () => get(authStore).can("chat.use");
  const status = createQuery(() => ({ queryKey: chatKeys.status, queryFn: chatApi.status, enabled: may(), retry: false }));
  const list = createInfiniteQuery(() => ({
    queryKey: chatKeys.list(false, ""),
    queryFn: ({ pageParam }) => chatApi.list(false, "", pageParam),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.next_cursor,
    enabled: may() && !!status.data?.enabled,
  }));
  // On a phone the list covers the conversation.
  const looking = () => visible && !chatUi.list;
  return {
    get looking() { return looking(); },
    get count() {
      const open = looking() ? current() : null;
      return (list.data?.pages ?? []).flatMap((page) => page.conversations).filter((c) => c.unread && c.id !== open).length;
    },
  };
}
