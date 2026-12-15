import { describe, expect, it } from 'vitest';
import {
  canAddTestNote,
  canAdministerBoard,
  canAskQuestion,
  canClaim,
  canCloseOrFollowUp,
  canComment,
  canCreateCardIn,
  canEditField,
  canManageCard,
  canTakeOverDetachedLease,
  canTakeOverLiveLease,
  editableFields,
  FIELD_KEYS,
  type CardAccess,
} from '../../../../src/services/board/permissions.js';
import { boardRoleForCapabilities } from '../../../../src/services/board/principal.js';
import { capabilitiesForRole } from '../../../../src/security/capabilities.js';
import { actors } from './fixtures.js';

const lane = (columnKey: string, columnKind: string, userWritable: boolean, extra: Partial<CardAccess> = {}): CardAccess => ({
  columnKey,
  columnKind,
  userWritable,
  createdById: actors.participant.principalId,
  archivedAt: null,
  ...extra,
});
const intake = lane('backlog', 'intake', true);
const work = lane('coding', 'work', false);
const test = lane('to_test', 'work', true);
const archived = lane('backlog', 'intake', true, { archivedAt: '2026-12-15T10:00:00.000Z' });
const othersIntake = lane('backlog', 'intake', true, { createdById: 'agent:x' });

/** The role matrix of the original board's roles document, on board roles (D4). */
describe('board permissions', () => {
  it('maps console roles to board roles through their capabilities', () => {
    const role = (access: string) => boardRoleForCapabilities(capabilitiesForRole(access));
    expect(['owner', 'admin', 'fleet_operator', 'trusted_user', 'viewer', 'user'].map(role)).toEqual([
      'manage',
      'manage',
      'participate',
      'participate',
      'read',
      'read',
    ]);
  });

  it('lets managers and agents edit every field of active cards in every lane', () => {
    for (const actor of [actors.manager, actors.agent])
      for (const card of [intake, work, test, othersIntake]) expect(editableFields(actor, card)).toEqual(FIELD_KEYS);
  });

  it('lets a participant correct only the user fields of their own intake cards', () => {
    expect(editableFields(actors.participant, intake)).toEqual(['title', 'description', 'repro_steps', 'prio', 'affected_version']);
    expect(editableFields(actors.participant, othersIntake)).toEqual([]);
    expect(editableFields(actors.participant, work)).toEqual([]);
    expect(editableFields(actors.participant, test)).toEqual([]);
  });

  it('makes archived cards read-only for fields, for every role', () => {
    for (const actor of Object.values(actors)) expect(canEditField(actor, archived, 'title')).toBe(false);
  });

  it('gives readers nothing that writes', () => {
    const reader = actors.reader;
    for (const card of [intake, work, test]) {
      expect([canComment(reader, card), canAskQuestion(reader, card), canClaim(reader, card), canAddTestNote(reader, card), canManageCard(reader, card)]).toEqual([
        false,
        false,
        false,
        false,
        false,
      ]);
    }
    expect(canCreateCardIn(reader, 'intake')).toBe(false);
  });

  it('lets participants comment and ask only in lanes open to them', () => {
    expect([canComment(actors.participant, intake), canComment(actors.participant, test), canComment(actors.participant, work)]).toEqual([true, true, false]);
    expect([canAskQuestion(actors.participant, intake), canAskQuestion(actors.participant, work)]).toEqual([true, false]);
    expect(canComment(actors.participant, archived)).toBe(false);
  });

  it('keeps comments open to managers and agents even in the archive, questions not', () => {
    expect([canComment(actors.manager, archived), canComment(actors.agent, archived)]).toEqual([true, true]);
    expect([canAskQuestion(actors.manager, archived), canAskQuestion(actors.agent, archived)]).toEqual([false, false]);
  });

  it('allows leases where the role may change something', () => {
    expect([canClaim(actors.participant, intake), canClaim(actors.participant, othersIntake), canClaim(actors.participant, work), canClaim(actors.participant, test)]).toEqual([
      true,
      false,
      false,
      true,
    ]);
    expect([canClaim(actors.agent, work), canClaim(actors.manager, archived), canClaim(actors.participant, archived)]).toEqual([true, true, false]);
  });

  it('allows test notes in the test lane only', () => {
    expect([canAddTestNote(actors.participant, test), canAddTestNote(actors.participant, intake)]).toEqual([true, false]);
  });

  it('lets participants create cards only in intake lanes', () => {
    expect([canCreateCardIn(actors.participant, 'intake'), canCreateCardIn(actors.participant, 'work')]).toEqual([true, false]);
    expect([canCreateCardIn(actors.agent, 'work'), canCreateCardIn(actors.manager, 'terminal')]).toEqual([true, true]);
  });

  it('keeps board administration and live takeovers with managers', () => {
    expect([canAdministerBoard(actors.manager), canAdministerBoard(actors.agent), canAdministerBoard(actors.participant)]).toEqual([true, false, false]);
    expect([canTakeOverLiveLease(actors.manager), canTakeOverLiveLease(actors.agent)]).toEqual([true, false]);
    expect([canTakeOverDetachedLease(actors.agent), canTakeOverDetachedLease(actors.participant)]).toEqual([true, false]);
  });

  it('lets the author, managers and agents close or follow up a question', () => {
    expect(canCloseOrFollowUp(actors.participant, actors.participant.principalId)).toBe(true);
    expect(canCloseOrFollowUp(actors.participant, 'agent:x')).toBe(false);
    expect(canCloseOrFollowUp(actors.agent, 'admin:9')).toBe(true);
    expect(canCloseOrFollowUp(actors.reader, actors.reader.principalId)).toBe(false);
  });
});
