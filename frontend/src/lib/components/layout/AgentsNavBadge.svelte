<script lang="ts">
  /**
   * The Agents entry's "needs you" count: listed agents whose server `needs_operator` is set, by the
   * rule the Overview and Chatty's starters use (agents/inbox.ts `countNeedsOperator`). It reads the
   * session list under the key the Agents page and the Overview already use, so it adds no polling;
   * the shared live-update invalidations keep it current. Zero without `agent_portal.read`, with the
   * module off, while the list fails, and for a role that cannot answer (`agent_portal.manage`,
   * operator decision D-8): a count is a call to action, and the Overview says the rest in words.
   */
  import { createQuery } from "@tanstack/svelte-query";
  import { agentSessionsQueryOptions, type AgentSessionsResponse } from "#lib/api/agentSessions.ts";
  import { countNeedsOperator } from "#lib/agents/inbox.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import NavCount from "./NavCount.svelte";

  let { variant = "rail" }: { variant?: "rail" | "tab" } = $props();

  const auth = $derived($authStore);
  const canRead = $derived(auth.authenticated && auth.can("agent_portal.read") && auth.can("agent_portal.manage"));
  const sessions = createQuery<AgentSessionsResponse>(
    () => ({ ...agentSessionsQueryOptions(), enabled: canRead }),
  );
  const count = $derived(canRead && sessions.data?.enabled !== false ? countNeedsOperator(sessions.data?.sessions ?? []) : 0);
</script>

<NavCount {count} {variant} testId="agents" label={count === 1 ? "1 agent needs you" : `${count} agents need you`} />
