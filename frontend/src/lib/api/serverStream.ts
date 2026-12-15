import { api } from "./client";
import type { AgentMessageMetadata } from "./agentMessaging";
import { SERVER_TOPIC } from "./agentGroups";

/** The Server address: the sender of account, plan, quota and presence notices (the server's reserved agent address). */
export const SERVER_ADDRESS_ID = SERVER_TOPIC.slice("agent:".length);

/**
 * The newest messages the server sent to agents, read only. Uses the Messaging page's listing
 * (service traffic of the Server address): decoded with `agent_messaging.reveal_content` (one audited
 * read per call), metadata without it.
 *
 * Not a query: every read of decoded bodies is an audited row, and the transport's resync invalidates
 * every query (`transport.resync`), so a cached query would read again on each reconnect. The pane
 * calls this when it opens and when the operator asks to refresh.
 */
export async function readServerStream(reveal: boolean, signal?: AbortSignal): Promise<AgentMessageMetadata[]> {
  const result = reveal
    ? await api.post<{ messages: AgentMessageMetadata[] }>("/admin/agent-messaging/messages/read", { participant: SERVER_ADDRESS_ID, include_service: true, limit: 100 }, { signal })
    : await api.get<{ messages: AgentMessageMetadata[] }>(`/admin/agent-messaging/messages?participant=${SERVER_ADDRESS_ID}&include_service=1&limit=100`, { signal });
  // The listing matches either side; the stream is what the server sent.
  return result.messages.filter((message) => message.sender.engine === "server");
}
