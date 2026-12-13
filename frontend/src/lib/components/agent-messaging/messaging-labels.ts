import type { AgentAddress } from "#lib/api/agentMessaging.ts";
import { SERVER_TOPIC } from "#lib/api/agentGroups.ts";

/** The reserved address the server's own services send from (Git Director, claim and room notices, publications). */
export const SERVER_ADDRESS_ID = SERVER_TOPIC.slice("agent:".length);

export function routeLabel(address: Pick<AgentAddress, "id" | "address" | "name" | "alias"> | undefined | null): string {
  if (!address) return "unknown";
  if (address.id === SERVER_ADDRESS_ID) return "Server";
  return address.name ?? address.alias ?? address.address;
}
