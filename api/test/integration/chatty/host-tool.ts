import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import type { ChattyTool } from '../../../src/services/chatty/tools.js';
import type { SqlOwner } from '../../helpers/test-owner.js';

/** Sets the VIP flag of one host with a single owner command, as every real administration tool does. */
export async function setVip(owner: SqlOwner, id: number, vip: number, write?: () => Promise<void>) {
  await mutateOwnerState(owner.runtime, {
    kind: 'test.host.vip',
    payload: { id, vip },
    prepare: (c) => {
      stageUpdate(c, 'hosts', id, { vip });
      if (write) c.write(write);
      return { vip };
    },
  });
}

/**
 * A change tool on a real host row. The `host_` prefix matters: the owner only
 * runs a tool whose target it can watch between preparation and execution.
 */
export const hostTool = (owner: () => SqlOwner, name: string, confirm: boolean, write?: () => Promise<void>): ChattyTool => ({
  name,
  description: 'Change a test host',
  capability: 'hosts.manage',
  write: true,
  confirm,
  parameters: {},
  parse: (args) => args as Record<string, unknown>,
  snapshot: async (_c, args) => owner().runtime.state.snapshot().table('hosts').get(Number(args.id))?.vip ?? null,
  run: async (_c, args) => {
    await setVip(owner(), Number(args.id), 1, write);
    return { vip: true };
  },
});
