/**
 * Live-updates WebSocket connection status, mirrored from the WsClientHandle
 * created in the root layout so the shell can render a
 * connectivity indicator without needing a reference to the ws client itself.
 */
import { readable, writable } from "svelte/store";

export type WsStatus = "idle" | "connecting" | "open" | "closed" | "disabled";

const { subscribe, set } = writable<WsStatus>("disabled");

export const wsStatus = {
  subscribe,
};

/** A page load or a quick reconnect settles within this time and is not mentioned. */
export const GRACE_MS = 1500;

/** Live updates are missing and it is worth saying: they are off, or did not come back within the grace period. */
export const updatesMissing = readable(false, (set) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waited = false;
  const stop = wsStatus.subscribe((status) => {
    if (status === "open" || status === "disabled") {
      clearTimeout(timer);
      timer = undefined;
      waited = false;
      set(status === "disabled");
      return;
    }
    set(waited);
    timer ??= setTimeout(() => { waited = true; set(true); }, GRACE_MS);
  });
  return () => { stop(); clearTimeout(timer); };
});

export function setWsStatus(status: WsStatus): void {
  set(status);
}
