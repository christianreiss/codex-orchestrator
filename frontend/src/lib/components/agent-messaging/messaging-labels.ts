import type { AgentAddress } from "$lib/api/agentMessaging";
import { SERVER_TOPIC } from "$lib/api/agentGroups";
import type { BadgeVariant } from "$lib/components/ui/badge";

/** The reserved address the server's own services send from (Git Director, claim and room notices, publications). */
export const SERVER_ADDRESS_ID = SERVER_TOPIC.slice("agent:".length);

export function routeLabel(address: Pick<AgentAddress, "id" | "address" | "name" | "alias"> | undefined | null): string {
  if (!address) return "unknown";
  if (address.id === SERVER_ADDRESS_ID) return "Server";
  return address.name ?? address.alias ?? address.address;
}

/** Delivery status colour: trouble is red, in flight is amber, the rest is quiet. */
export function statusVariant(status: string): BadgeVariant {
  if (status === "dead" || status === "ambiguous") return "destructive";
  if (status === "leased" || status === "accepted") return "warning";
  if (status === "completed") return "success";
  return "secondary";
}
