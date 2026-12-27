/**
 * The switch of the messaging service. Both directions ask first: `pendingTarget` is the position the
 * open question is about, the switch itself shows what the server has stored.
 *
 * Must be called during component initialisation (it owns queries/mutations).
 */
import { fromStore } from "svelte/store";
import { toast } from "svelte-sonner";
import { authStore } from "#lib/stores/auth.ts";
import { agentMessagingStateMutation, agentMessagingStateQuery } from "#lib/api/agentMessaging.ts";
import { hostsListQuery } from "#lib/api/hosts.ts";
import { rowReport } from "#lib/components/page/row-report.ts";
import {
  agentMessagingConfirmCopy,
  type AgentMessagingBlastRadius,
} from "#lib/components/settings/agent-messaging-consequences.ts";

export function createServiceToggle() {
  const query = agentMessagingStateQuery();
  // Unconditional on purpose: gating on a capability captured at mount would
  // leave the query disabled if the auth store resolves later. Shares the
  // ["hosts","list"] key, so it is free once Hosts has been visited.
  const hosts = hostsListQuery();
  const auth = fromStore(authStore);
  let pendingTarget = $state<boolean | null>(null);

  const mutation = agentMessagingStateMutation({
      onSuccess: (data) => {
        pendingTarget = null;
        toast.success(
          data.enabled
            ? "Messages enabled; hosts pick up the new instructions on their next launch"
            : "Messages disabled; open conversations and in-flight work canceled",
        );
      },
      onError: () => {
        pendingTarget = null;
      },
    });

  const data = $derived(query.data);
  const currentEnabled = $derived(data?.enabled ?? false);
  const radius = $derived<AgentMessagingBlastRadius>({
    activeHosts: hosts.data?.hosts?.filter((host) => host.status === "active").length ?? null,
    openConversations: data?.open_conversations ?? 0,
    pendingDeliveries: (data?.messages.queued ?? 0) + (data?.messages.leased ?? 0),
    acceptedDeliveries: data?.messages.accepted ?? 0,
    relays: data?.relays ?? 0,
  });

  return {
    get state() {
      return data;
    },
    /** Why the state is unknown or possibly outdated. */
    get error() {
      return query.error;
    },
    retry() {
      void query.refetch();
    },
    get canManage() {
      return auth.current.can("agent_messaging.manage");
    },
    /** How the last change went, for the row of the switch. */
    get report() {
      return rowReport(mutation, query);
    },
    get disabled() {
      return !auth.current.can("agent_messaging.manage") || query.isPending || mutation.isPending;
    },
    request(next: boolean) {
      pendingTarget = next;
    },
    /** The pending confirmation: `copy` feeds the shared ConfirmDialog and its consequence list. */
    get dialog() {
      return {
        open: pendingTarget !== null && pendingTarget !== currentEnabled,
        copy: agentMessagingConfirmCopy(pendingTarget === true, radius),
        busy: mutation.isPending,
        onConfirm: () => {
          if (pendingTarget !== null) mutation.mutate(pendingTarget);
        },
        onClose: () => {
          pendingTarget = null;
        },
      };
    },
  };
}
