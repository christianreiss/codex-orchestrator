import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
import { fromStore } from "svelte/store";
import { workflowsApi, workflowKeys } from "#lib/api/workflows.ts";
import { authStore } from "#lib/stores/auth.ts";

/**
 * The Workflows module's switch, the same in both halves of the page: what `PageShell toggle` needs, and
 * whether it is off. A repeated click after a lost answer sends the same request again.
 */
export function workflowModule() {
  const client = useQueryClient();
  const auth = fromStore(authStore);
  const canManage = $derived(auth.current.can("workflows.manage"));
  const state = createQuery(() => ({ queryKey: workflowKeys.state, queryFn: workflowsApi.state, enabled: auth.current.can("workflows.read") }));
  let request: { enabled: boolean; id: string } | null = null;
  const change = createMutation(() => ({
    mutationFn: (enabled: boolean) => {
      if (request?.enabled !== enabled) request = { enabled, id: crypto.randomUUID() };
      return workflowsApi.setState(enabled, request.id);
    },
    onSuccess: async () => {
      request = null;
      await client.invalidateQueries({ queryKey: workflowKeys.all });
    },
  }));
  return {
    state,
    change,
    get off() { return state.data?.enabled === false; },
    get canManage() { return canManage; },
    get toggle() {
      if (!state.data) return undefined;
      return {
        label: "Workflows",
        checked: state.data.enabled,
        disabled: !canManage || change.isPending || state.isError,
        disabledReason: canManage ? undefined : "Switching this needs workflows.manage.",
        hint: "Off: no new runs. Runs under way can finish.",
        onChange: (next: boolean) => change.mutate(next),
      };
    },
  };
}
