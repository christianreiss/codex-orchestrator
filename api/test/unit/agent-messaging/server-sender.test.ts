import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SERVER_ADDRESS_ID } from "../../../src/services/agent-messaging/groups.js";
import { deliveryView } from "../../../src/services/agent-messaging/views.js";
import { stageServerAddress } from "../../../src/control-plane/state/messages.js";

type View = Parameters<typeof deliveryView>;

// Both claims, of a session and of a relay, answer with this view.
describe("the server as the sender of a delivery", () => {
  const now = "2026-12-12T00:00:00.000Z";
  const rows = new Map<string, unknown>();
  const server = stageServerAddress(
    {
      draft: {
        table: () => ({ get: (id: string) => rows.get(id) }),
        upsert: (_: string, row: { id: string }) => rows.set(row.id, row),
      },
      write: () => undefined,
    } as never,
    now,
  );

  it("carries the id and engine the wrapper decides by", () => {
    const view = deliveryView(
      { id: "m", kind: "message", senderName: "Server" } as View[0],
      "text",
      server,
      server,
    );
    expect(view["sender" as keyof typeof view]).toMatchObject({
      id: SERVER_ADDRESS_ID,
      engine: "server",
      address: `agent:${SERVER_ADDRESS_ID}`,
    });
    const wrapper = readFileSync(
      resolve(
        import.meta.dirname,
        "../../../../wrappers/cxx/internal/agentbus/receiver_prompt.go",
      ),
      "utf8",
    );
    expect(wrapper).toMatch(
      new RegExp(`serverSenderID\\s+= "${SERVER_ADDRESS_ID}"`),
    );
    expect(wrapper).toMatch(/serverSenderEngine = "server"/);
  });
});
