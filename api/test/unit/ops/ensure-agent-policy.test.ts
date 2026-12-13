import { describe, expect, it } from 'vitest';
import { agentsDocuments } from '../../../src/db/schema.js';
import { ensureAgentPolicy } from '../../../src/ops/ensure-agent-policy.js';
import { defaultAgentPolicyComposition } from '../../../src/services/agent-policy-composer.js';
import { memoryOwner, persisted } from '../../helpers/memory-owner.js';

describe('ensureAgentPolicy', () => {
  it('stores the builder default once for a fresh database', async () => {
    const { db, fake, state } = memoryOwner();
    const version = await ensureAgentPolicy(db);
    expect(version).toBeGreaterThan(0);
    expect(await ensureAgentPolicy(db)).toBeNull();

    const rows = persisted(fake, agentsDocuments);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.builderState).toEqual(defaultAgentPolicyComposition());
    expect(state.snapshot().table('agentsDocuments').by('engine', 'codex')).toHaveLength(1);
  });

  it('keeps a policy the operator wrote', async () => {
    const { db, fake } = memoryOwner({
      agentsDocuments: [{
        id: 55, sha256: 'a'.repeat(64), body: 'own text', builderState: null, sourceHostId: null, engine: 'codex',
        createdAt: '2026-08-02T00:00:00Z', updatedAt: '2026-08-02T00:00:00Z',
      }],
    });
    expect(await ensureAgentPolicy(db)).toBeNull();
    expect(persisted(fake, agentsDocuments)).toHaveLength(1);
  });
});
