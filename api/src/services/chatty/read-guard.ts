/**
 * Replacing a Skill or a shared memory needs a complete, current read of it
 * first. Shared by Chatty and the chat's fleet admin (chat/fleet-admin.ts).
 */
import { ConflictError } from '../../http/errors.js';

export interface ReadState {
  searchedSkills?: boolean;
  reads?: Record<string, { sha256: string; offset: number; complete: boolean }>;
}

export function trackRead(state: ReadState, name: string, args: Record<string, unknown>, result: unknown): void {
  if (name === 'skills_search') state.searchedSkills = true;
  if (!['skill_read', 'shared_memory_read'].includes(name) || !result || typeof result !== 'object') return;
  const value = result as Record<string, unknown>;
  const hash =
    name === 'skill_read' ? value.sha256 : (value.memory as Record<string, unknown> | undefined)?.sha256;
  if (typeof hash !== 'string' || typeof value.offset !== 'number') return;
  const key = `${name}:${String(args.slug)}`;
  const previous = state.reads?.[key];
  const contiguous = value.offset === 0 || (previous?.sha256 === hash && previous.offset === value.offset);
  state.reads ??= {};
  state.reads[key] = {
    sha256: hash,
    offset: Number(value.next_offset ?? value.offset),
    complete: contiguous && value.truncated === false,
  };
  // A noncontiguous read cannot later masquerade as a complete document.
  if (!contiguous) delete state.reads[key];
}

export function checkRead(state: ReadState, name: string, args: Record<string, unknown>): void {
  if (name === 'skill_store' && (!state.searchedSkills || !state.reads?.['skill_read:skill-manager']?.complete))
    throw new ConflictError('Before authoring, search existing skills and read every window of skill-manager.');
  if ((name === 'skill_store' || name === 'shared_memory_store') && args.expected_sha256) {
    const key = `${name === 'skill_store' ? 'skill_read' : 'shared_memory_read'}:${String(args.slug)}`;
    const read = state.reads?.[key];
    if (!read?.complete || read.sha256 !== args.expected_sha256)
      throw new ConflictError('Read the complete current document, starting at offset 0, before replacing it.');
  }
}
