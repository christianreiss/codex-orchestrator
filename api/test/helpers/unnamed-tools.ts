/**
 * Served tools the managed block deliberately does not name, with the reason.
 * Every word of that block is paid on every turn of every agent, so a tool
 * whose own MCP description carries its whole procedure stays out of it.
 * They are still approved in the Claude allowlist like every other entry.
 */
export const MANAGED_BLOCK_UNNAMED_TOOLS: Readonly<Record<string, string>> = {
  agent_accept:
    'explicit adoption of an already read queued request; its MCP description and docs/interface-cdx.md carry the procedure',
  agent_git_remote:
    'Git Director bookkeeping for an SSH checkout; its MCP description and docs/agent-coordination.md carry the procedure',
  agent_room_send:
    'compatibility alias of agent_chat_send with room_id equal to the scope ID; the managed block names agent_chat_send',
  agent_listen:
    'the wrapper\'s delivery prompt and MCP instructions name it with every delivery it finishes; guidance rules AM-LISTEN and AM-DEAD hold the sources',
  agent_receiver_status:
    'every operator Portal delivery names it as the first call; guidance rules AM-PORTAL and AM-PORTAL-KIMI hold the sources',
  account_status:
    'the engine\'s account pool; QUOTA/1 notices and quota_get name it when a pool exists, and the managed #account-switch Skill carries the procedure',
  account_switch:
    'account switch (live for Claude and engines with live switching on, otherwise the next launch); QUOTA/1 notices and quota_get recommend it when a pool exists, and the managed #account-switch Skill carries the procedure',
};
