import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import type { Database } from '../../db/client.js';

/** Fetch only the latest naming event for each peer on the returned page. */
export async function sessionTaskTitles(
  db: Pick<Database, 'select'>,
  sessions: { id: string; upstreamSessionId: string | null }[],
) {
  const titles = new Map<string, string>();
  const owner = ownerRuntimeFor(db);
  owner.assertOwner();
  for (const session of sessions) {
    const current = owner.state.snapshot().sessions.get(session.id);
    if (current?.taskTitle && current.taskTitleNativeId === session.upstreamSessionId) titles.set(session.id, current.taskTitle);
  }
  return titles;
}
