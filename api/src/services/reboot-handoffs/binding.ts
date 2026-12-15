import { ownerRuntimeFor, mutateOwnerState } from '../../control-plane/state/runtime.js';
import { stageExpireOwnedHandoff } from './owner.js';
import type { AgentMessagingDb } from '../agent-messaging/types.js';
import { active } from './policy.js';

export async function expireRebootHandoffs(db: AgentMessagingDb, now: string) {
  const runtime = ownerRuntimeFor(db);
  await mutateOwnerState(runtime, {
    kind: 'reboot.expire',
    payload: { now },
    prepare: (context) => {
      for (const row of context.draft.table('agentRebootHandoffs').all())
        if (active.includes(row.status) && Date.parse(row.expiresAt) <= Date.parse(now))
          stageExpireOwnedHandoff(context, row, now);
      return null;
    },
  });
  return;
}
