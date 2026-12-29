/**
 * Whether the Plans page is listed in the rail and the phone menu: always for a
 * reader with `plans.manage`, who switches the module on that page; otherwise while
 * the module is on, or while an open plan exists (an off module drains its plans, so
 * their page must stay reachable). One shared read under the `plans` query root, so
 * `plan.changed` and `plans.changed` refresh it; no polling. Hidden for a reader
 * without `plans.read`, while the read is pending and when it failed.
 */
import { createQuery } from "@tanstack/svelte-query";
import { plansApi, planKeys } from "#lib/api/plans.ts";
import { authStore } from "#lib/stores/auth.ts";
import { get } from "svelte/store";

export function usePlansNav(): { readonly visible: boolean; /** Plans an agent is on right now; 0 while that is not known. */ readonly working: number } {
  const state = createQuery(() => ({
    queryKey: planKeys.state,
    queryFn: () => plansApi.state(),
    enabled: get(authStore).authenticated && get(authStore).can("plans.read"),
    retry: false,
  }));
  return {
    get visible() {
      if (get(authStore).can("plans.manage")) return true;
      return Boolean(state.data && (state.data.enabled || state.data.open_plans > 0));
    },
    get working() {
      return state.data?.working_plans ?? 0;
    },
  };
}
