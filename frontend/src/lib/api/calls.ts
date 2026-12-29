import { createQuery } from "@tanstack/svelte-query";
import { fromStore } from "svelte/store";
import { api } from "./client";
import { authStore } from "#lib/stores/auth.ts";

/** Calls of agents to the Android app (`/admin/calls`, docs/calls.md). */
export interface CallsState {
  enabled: boolean;
  /** The voice agents speak with, which is Iris Chat's. `missing`: its models were never downloaded. */
  voice: "off" | "unreachable" | "missing" | "downloading" | "ready";
  /** Paired phones that can be called. */
  phones: number;
}
export const callsKey = ["calls"] as const;
function checked(value: CallsState): CallsState {
  if (typeof value?.enabled !== "boolean") throw new Error("The server did not confirm the setting for calls.");
  return value;
}
export const readCalls = async () => checked(await api.get<CallsState>("/admin/calls"));
export const writeCalls = async (enabled: boolean) => checked(await api.put<CallsState>("/admin/calls", { enabled }));
export function callsQuery() {
  const auth = fromStore(authStore);
  return createQuery(() => ({ queryKey: callsKey, queryFn: readCalls, enabled: auth.current.can("settings.read"), retry: false }));
}
/** What keeps calls from working although they are switched on; null when nothing does. */
export function callsMissing(state: CallsState): string | null {
  if (!state.enabled) return null;
  if (state.voice === "off") return "Speaking is switched off in Iris Chat, so no agent can call.";
  if (state.voice === "missing") return "The voice is not downloaded yet: press the microphone in Iris Chat once and set it up.";
  if (state.voice === "downloading") return "The voice is still being downloaded.";
  if (state.voice === "unreachable") return "The voice service does not answer right now, so no agent can call.";
  if (!state.phones) return "No phone can be called yet: pair one with app 1.2.0 or newer and allow its notifications.";
  return null;
}
