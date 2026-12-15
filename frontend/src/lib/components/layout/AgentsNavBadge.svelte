<script lang="ts">
  /**
   * The Agents hub's "needs you" count in the rail: listed agents whose server
   * `needs_operator` is set, by the rule the Overview and Chatty's starters use
   * (agents/inbox.ts `countNeedsOperator`). It reads the session list under the
   * key the Agents page and the Overview already use, so it adds no polling;
   * the shared live-update invalidations keep it current. Hidden at zero,
   * without `agent_portal.read`, with the module off and while the list fails,
   * and for a role that cannot answer (`agent_portal.manage`, operator decision
   * D-8): a badge is a call to action, and the Overview says the rest in words.
   * `rail` sits after the hub label (a dot when the rail is collapsed); `tab`
   * is the phone tab bar's count on the icon, its words in the link name.
   */
  import { createQuery } from "@tanstack/svelte-query";
  import { agentSessionsQueryOptions, type AgentSessionsResponse } from "#lib/api/agentSessions.ts";
  import { countNeedsOperator } from "#lib/agents/inbox.ts";
  import { authStore } from "#lib/stores/auth.ts";

  let { variant = "rail" }: { variant?: "rail" | "tab" } = $props();

  const auth = $derived($authStore);
  const canRead = $derived(auth.authenticated && auth.can("agent_portal.read") && auth.can("agent_portal.manage"));
  const sessions = createQuery<AgentSessionsResponse>(
    () => ({ ...agentSessionsQueryOptions(), enabled: canRead }),
  );
  const count = $derived(canRead && sessions.data?.enabled !== false ? countNeedsOperator(sessions.data?.sessions ?? []) : 0);
  const label = $derived(count === 1 ? "1 agent needs you" : `${count} agents need you`);
</script>

{#if count > 0 && variant === "tab"}
  <span class="sr-only">({label})</span>
  <span class="absolute left-1/2 top-1 ml-1.5 grid h-4 min-w-4 place-items-center rounded-full bg-warning px-1 text-overline tabular-nums text-warning-foreground ring-2 ring-card @max-[19.5rem]:hidden" aria-hidden="true" data-testid="agents-tab-badge">{count > 99 ? "99+" : count}</span>
  <!-- Icon-only tab bar (large text on a narrow phone): no room for the number beside the icon, so a dot as in the collapsed rail; the count stays in the name. -->
  <span class="absolute left-1/2 top-[6px] ml-[6px] hidden h-[10px] w-[10px] rounded-full bg-warning ring-2 ring-card @max-[19.5rem]:block" aria-hidden="true" data-testid="agents-tab-dot"></span>
{:else if count > 0}
  <span class="sr-only">({label})</span>
  <span class="ml-auto grid h-5 min-w-5 shrink-0 place-items-center rounded-full bg-warning px-1.5 text-caption tabular-nums text-warning-foreground md:max-lg:hidden" aria-hidden="true" data-testid="agents-nav-badge">{count}</span>
  <!-- The collapsed rail has no room for the number: a dot on the icon, the count in the name. -->
  <span class="absolute right-1 top-1 hidden h-2 w-2 rounded-full bg-warning md:max-lg:block" aria-hidden="true"></span>
{/if}
