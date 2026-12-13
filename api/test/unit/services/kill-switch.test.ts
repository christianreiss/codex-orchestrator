/**
 * Direct coverage for the proxy kill switch (OpenAI, Claude and Kimi flags all
 * use `makeOpenAiKillSwitch`). Every route-level test injects a hand-written
 * stub, so the real flag parsing is only exercised here.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeOpenAiKillSwitch } from '../../../src/services/openai-kill-switch.js';
import { OwnerUnavailableError } from '../../../src/control-plane/commands.js';
import { ApiError } from '../../../src/http/errors.js';
import { SettingsService } from '../../../src/services/settings.js';
import type { Database } from '../../../src/db/client.js';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';

const OPENAI_FLAG = 'openai_api_disabled';
const CLAUDE_FLAG = 'claude_api_disabled';

const flagRow = (name: string, version: string) => ({ name, version, updatedAt: '2026-07-28T00:00:00.000Z' });

const owners: MemoryOwner[] = [];
function versionsOwner(rows: Array<ReturnType<typeof flagRow>> = []): MemoryOwner {
  const memory = memoryOwner({ versions: rows });
  owners.push(memory);
  return memory;
}
afterEach(() => {
  for (const memory of owners.splice(0)) memory.close();
});

/** What every read sees after the process lost its owner lock. */
function loseOwner(memory: MemoryOwner): void {
  vi.spyOn(memory.owner, 'assertOwner').mockImplementation(() => {
    throw new OwnerUnavailableError('Control-plane owner lost');
  });
}

/** Both flag configurations share one implementation. */
interface Subject {
  isDisabled(): Promise<boolean>;
  guard(): Promise<void>;
}

const implementations = [
  {
    label: 'makeOpenAiKillSwitch',
    flag: OPENAI_FLAG,
    make: (db: Database): Subject => {
      const killSwitch = makeOpenAiKillSwitch(db);
      return { isDisabled: () => killSwitch.isDisabled(), guard: () => killSwitch.throwIfDisabled() };
    },
  },
  {
    label: 'makeOpenAiKillSwitch (claude flag)',
    flag: CLAUDE_FLAG,
    make: (db: Database): Subject => {
      const killSwitch = makeOpenAiKillSwitch(db, CLAUDE_FLAG, 'Claude');
      return { isDisabled: () => killSwitch.isDisabled(), guard: () => killSwitch.throwIfDisabled() };
    },
  },
];

const TRUTHY = ['1', 'true', 'TRUE', 'yes', 'on', ' 1 ', '  TRUE\t', '\nYes\n'];
const FALSY = ['false', '0', 'off', 'FALSE', '', '   ', 'maybe', 'enabled'];

describe.each(implementations)('$label', ({ flag, make }) => {
  it.each(TRUTHY)('treats %j as disabled', async (value) => {
    const stub = versionsOwner([flagRow(flag, value)]);
    await expect(make(stub.db).isDisabled()).resolves.toBe(true);
  });

  it.each(FALSY)('treats %j as enabled', async (value) => {
    const stub = versionsOwner([flagRow(flag, value)]);
    await expect(make(stub.db).isDisabled()).resolves.toBe(false);
  });

  it('stays enabled when the flag row is missing', async () => {
    const stub = versionsOwner([]);
    await expect(make(stub.db).isDisabled()).resolves.toBe(false);
  });

  it('ignores the other proxy’s flag row', async () => {
    const other = flag === OPENAI_FLAG ? CLAUDE_FLAG : OPENAI_FLAG;
    const stub = versionsOwner([flagRow(other, 'true')]);
    await expect(make(stub.db).isDisabled()).resolves.toBe(false);
  });

  it('never answers from a lost owner', async () => {
    const stub = versionsOwner([flagRow(flag, 'false')]);
    loseOwner(stub);
    const subject = make(stub.db);
    await expect(subject.isDisabled()).rejects.toThrow('Control-plane owner lost');
    await expect(subject.guard()).rejects.toThrow('Control-plane owner lost');
  });

  it('guards with a 503 api_disabled ApiError when set', async () => {
    const stub = versionsOwner([flagRow(flag, 'true')]);
    const error = await make(stub.db)
      .guard()
      .then(
        () => null,
        (err: unknown) => err,
      );
    expect(error).toBeInstanceOf(ApiError);
    const apiError = error as ApiError;
    expect(apiError.status).toBe(503);
    expect(apiError.code).toBe('api_disabled');
    expect(apiError.type).toBe('api_error');
  });

  it('guards without throwing when the flag is off', async () => {
    const stub = versionsOwner([flagRow(flag, 'false')]);
    await expect(make(stub.db).guard()).resolves.toBeUndefined();
  });
});

describe('makeOpenAiKillSwitch', () => {
  it('follows the flag without a restart', async () => {
    const { db } = versionsOwner([flagRow(OPENAI_FLAG, 'false')]);
    const killSwitch = makeOpenAiKillSwitch(db);

    await expect(killSwitch.isDisabled()).resolves.toBe(false);
    await new SettingsService(db).set(OPENAI_FLAG, 'on');
    await expect(killSwitch.isDisabled()).resolves.toBe(true);
    await new SettingsService(db).delete(OPENAI_FLAG);
    await expect(killSwitch.isDisabled()).resolves.toBe(false);
  });
});

describe('Kimi opt-in surface switch', () => {
  it('stays disabled until explicitly enabled', async () => {
    const { db } = versionsOwner();
    const settings = new SettingsService(db);
    const kill = makeOpenAiKillSwitch(db, 'kimi_api_disabled', 'Kimi Code', true);
    expect(await kill.isDisabled()).toBe(true);
    await settings.set('kimi_api_disabled', '0');
    expect(await kill.isDisabled()).toBe(false);
    await settings.set('kimi_api_disabled', '1');
    await expect(kill.throwIfDisabled()).rejects.toMatchObject({ status: 503, code: 'api_disabled' });
  });
});
