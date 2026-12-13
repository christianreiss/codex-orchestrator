/**
 * Pins the one rule that decides what a `versions` row value means. Before
 * `isTruthyFlagValue` existed the kill switches accepted "on" while
 * `SettingsService.getFlag` did not, so a row valued `on` made /v1/* answer 503
 * while the admin state endpoints (which read through getFlag) still reported
 * `disabled: false`. This suite reads the same table of values through all
 * three callers and fails if any of them drifts.
 */
import { describe, expect, it } from 'vitest';
import { SettingsService, isTruthyFlagValue } from '../../../src/services/settings.js';
import { makeOpenAiKillSwitch } from '../../../src/services/openai-kill-switch.js';
import { memoryOwner } from '../../helpers/memory-owner.js';

const OPENAI_FLAG = 'openai_api_disabled';
const CLAUDE_FLAG = 'claude_api_disabled';

/** A database whose owner holds one stored flag. */
const stored = (name: string, version: string) =>
  memoryOwner({ versions: [{ name, version, updatedAt: '2026-07-28T00:00:00Z' }] }).db;

/** Every reader of a `versions` flag, fed the same stored value. */
const readers = [
  {
    label: 'SettingsService.getFlag',
    read: (value: string) =>
      new SettingsService(stored(OPENAI_FLAG, value)).getFlag(OPENAI_FLAG),
  },
  {
    label: 'makeOpenAiKillSwitch',
    read: (value: string) =>
      makeOpenAiKillSwitch(stored(OPENAI_FLAG, value)).isDisabled(),
  },
  {
    label: 'makeOpenAiKillSwitch (claude flag)',
    read: (value: string) =>
      makeOpenAiKillSwitch(stored(CLAUDE_FLAG, value), CLAUDE_FLAG, 'Claude').isDisabled(),
  },
];

const VALUES: Array<[value: string, truthy: boolean]> = [
  ['1', true],
  ['true', true],
  ['TRUE', true],
  ['True', true],
  ['yes', true],
  ['YES', true],
  ['on', true],
  ['ON', true],
  [' on ', true],
  ['\tOn\n', true],
  [' 1 ', true],
  ['  yes  ', true],
  ['0', false],
  ['false', false],
  ['FALSE', false],
  ['off', false],
  ['OFF', false],
  ['no', false],
  ['onward', false],
  ['maybe', false],
  ['enabled', false],
  ['', false],
  ['   ', false],
];

describe.each(VALUES)('a versions value of %j', (value, truthy) => {
  it(`is ${truthy ? 'truthy' : 'falsy'} for every reader`, async () => {
    const seen = await Promise.all(
      readers.map(async (reader) => [reader.label, await reader.read(value)] as const),
    );
    expect(Object.fromEntries(seen)).toEqual(
      Object.fromEntries(readers.map((reader) => [reader.label, truthy])),
    );
    expect(isTruthyFlagValue(value)).toBe(truthy);
  });
});

describe('isTruthyFlagValue', () => {
  it('yields the default only for an unset value', () => {
    for (const unset of [null, undefined, '', '   ', '\n\t']) {
      expect(isTruthyFlagValue(unset, true)).toBe(true);
      expect(isTruthyFlagValue(unset)).toBe(false);
    }
    expect(isTruthyFlagValue('0', true)).toBe(false);
    expect(isTruthyFlagValue('on', false)).toBe(true);
  });
});
