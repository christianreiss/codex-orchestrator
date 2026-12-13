/** A fresh orchestrator serves a useful fleet policy at once: store the default when there is none. */
import type { Database } from '../db/client.js';
import { requireOwnerRuntime } from '../control-plane/state/runtime.js';
import { AgentsService } from '../services/agents.js';
import { defaultAgentPolicyComposition } from '../services/agent-policy-composer.js';
import { ENGINE_CODEX } from '../util/engine.js';

/** Returns the id of the version it created, or null when a policy exists. */
export async function ensureAgentPolicy(db: Database): Promise<number | null> {
  if (requireOwnerRuntime(db).state.snapshot().table('agentsDocuments').by('engine', ENGINE_CODEX).length > 0) return null;
  const stored = await new AgentsService(db).storeComposition(defaultAgentPolicyComposition());
  return stored.version_id;
}
