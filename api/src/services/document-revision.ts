/**
 * What an editor opened, so that its save cannot replace somebody else's. `revision` names one stored
 * state of a document; a store that sends it back as `expected_revision` is refused once that state is
 * gone, and an explicit null asks for a name nobody uses yet, deleted documents included. Left out, a
 * store replaces what is there: agents and scripts rely on that.
 */
import { ConflictError, ValidationError } from '../http/errors.js';
import { sha256Hex } from '../security/hash.js';

export const documentRevision = (...state: Array<string | null | undefined>): string => sha256Hex(JSON.stringify(state));

/** Call it where the write is prepared: two saves of one state must not both pass. */
export function assertExpectedRevision(expected: unknown, current: string | null): void {
  if (expected === undefined || expected === current) return;
  if (expected === null) throw new ConflictError('A document with this name exists already', 'already_exists', { current_revision: current });
  if (typeof expected !== 'string' || expected === '')
    throw new ValidationError('expected_revision must be the revision that was loaded, or null for a new document', { param: 'expected_revision' });
  throw new ConflictError('The document changed since it was loaded', 'revision_conflict', { expected_revision: expected, current_revision: current });
}
