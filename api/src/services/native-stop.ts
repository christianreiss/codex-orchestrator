import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { ownedControlView, pollOwnedControl, requestOwnedControl } from '../control-plane/streams/native-control.js';
import type { Database } from '../db/client.js';

/** One stop per launch: retries cannot retarget a successor or execute twice. */
export class NativeStopService {
  constructor(private readonly db: Database) {}
  async get(sessionId: string) {
    const owner=ownerRuntimeFor(this.db);return ownedControlView(owner,owner.state.snapshot().table('agentNativeControls').get(sessionId));
  }
  async poll(sessionId: string, instanceId: string, report?: { request_id: string; status: 'accepted' | 'exited' | 'refused' }) {
    const owner=ownerRuntimeFor(this.db);return pollOwnedControl(owner,sessionId,instanceId,report);
  }
  async request(sessionId: string, key: string, expected: { instance_id: string; binding_generation: number }, actor: number) {
    const owner=ownerRuntimeFor(this.db);return requestOwnedControl(owner,sessionId,key,expected,actor);
  }
}
