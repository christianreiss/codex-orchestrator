/**
 * The `versions` row names written here are a contract shared with
 * runner-proxy's status reader, which re-derives them by hand. These tests pin
 * both halves: the exact names/values the writer emits, and that those same
 * names hydrate the admin overview's runner tile.
 */

import { describe, it, expect } from 'vitest';
import { writeRunnerTelemetry, type RunnerTelemetryState } from '../../../src/services/runner-telemetry.js';
import { type RunnerEngineStatus } from '../../../src/services/runner-proxy.js';
import type { Database } from '../../../src/db/client.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, type Engine } from '../../../src/util/engine.js';
import { createDbFake, versionsTable, type DbFake } from '../../helpers/db-fake.js';
import { memoryOwner, persisted } from '../../helpers/memory-owner.js';
import {
  canonicalRow,
  createRunnerTelemetryReaderForFake,
  fakeRunnerValidation,
  makeRunnerProxy,
  readyRunnerEnv,
} from '../../helpers/runner-proxy-factory.js';

interface WrittenVersion {
  name: string;
  version: string;
  updatedAt: string;
}

/** Runs the writer on a fresh owner and returns the rows it stored, which must match the owner's own settings. */
async function recordWrites(
  engine: Engine,
  state: RunnerTelemetryState,
  checkedAt: string,
): Promise<WrittenVersion[]> {
  const { db, fake, owner } = memoryOwner();
  await writeRunnerTelemetry(db, engine, state, checkedAt);
  const written = storedVersions(fake);
  expect([...owner.state.snapshot().settings.all()]).toEqual(written);
  return written;
}

function storedVersions(fake: DbFake): WrittenVersion[] {
  return persisted(fake, versionsTable).map(({ name, version, updatedAt }) => ({ name, version, updatedAt }) as WrittenVersion);
}

function valueOf(written: WrittenVersion[], name: string): string | undefined {
  return written.find((row) => row.name === name)?.version;
}

/**
 * Feeds exactly the rows the writer produced back through the status reader.
 * The verdict comes from the engine's credential, so the written engine holds
 * one in the written state; its check time is left unset so the times can only
 * come from the telemetry rows under test. The other engine holds nothing.
 */
async function readBackStatus(written: WrittenVersion[], engine: Engine, state: RunnerTelemetryState): Promise<{
  codex: RunnerEngineStatus;
  claude: RunnerEngineStatus;
}> {
  const db = createDbFake(new Map([[versionsTable, written.map((row) => ({ ...row }))]]));
  const row = canonicalRow({ id: 1, engine, verificationState: state === 'ok' ? 'verified' : 'failed', checkedAt: null });
  const svc = makeRunnerProxy(readyRunnerEnv(), {
    runnerValidation: fakeRunnerValidation({ [engine]: row }),
    readTelemetry: createRunnerTelemetryReaderForFake(db as unknown as Database),
  });
  const status = await svc.status();
  return status.last_result as { codex: RunnerEngineStatus; claude: RunnerEngineStatus };
}

const IDLE = { state: 'idle', last_check: null, last_ok: null, last_fail: null };

const CHECKED_AT = '2026-05-20T10:09:50Z';

describe('writeRunnerTelemetry', () => {
  it('writes the unsuffixed ok rows for codex', async () => {
    const written = await recordWrites(ENGINE_CODEX, 'ok', CHECKED_AT);

    expect(written.map((row) => row.name)).toEqual(['runner_state', 'runner_last_check', 'runner_last_ok']);
    expect(valueOf(written, 'runner_state')).toBe('ok');
    expect(valueOf(written, 'runner_last_check')).toBe(CHECKED_AT);
    expect(valueOf(written, 'runner_last_ok')).toBe(CHECKED_AT);
    expect(valueOf(written, 'runner_last_fail')).toBeUndefined();
    for (const row of written) expect(row.updatedAt).toBe(CHECKED_AT);
  });

  it('writes the unsuffixed fail rows for codex', async () => {
    const written = await recordWrites(ENGINE_CODEX, 'fail', CHECKED_AT);

    expect(written.map((row) => row.name)).toEqual(['runner_state', 'runner_last_check', 'runner_last_fail']);
    expect(valueOf(written, 'runner_state')).toBe('fail');
    expect(valueOf(written, 'runner_last_check')).toBe(CHECKED_AT);
    expect(valueOf(written, 'runner_last_fail')).toBe(CHECKED_AT);
    expect(valueOf(written, 'runner_last_ok')).toBeUndefined();
    for (const row of written) expect(row.updatedAt).toBe(CHECKED_AT);
  });

  it('suffixes every claude row with _claude on ok', async () => {
    const written = await recordWrites(ENGINE_CLAUDE, 'ok', CHECKED_AT);

    expect(written.map((row) => row.name)).toEqual([
      'runner_state_claude',
      'runner_last_check_claude',
      'runner_last_ok_claude',
    ]);
    expect(valueOf(written, 'runner_state_claude')).toBe('ok');
    expect(valueOf(written, 'runner_last_check_claude')).toBe(CHECKED_AT);
    expect(valueOf(written, 'runner_last_ok_claude')).toBe(CHECKED_AT);
    expect(valueOf(written, 'runner_last_fail_claude')).toBeUndefined();
    for (const row of written) expect(row.updatedAt).toBe(CHECKED_AT);
  });

  it('suffixes every claude row with _claude on fail', async () => {
    const written = await recordWrites(ENGINE_CLAUDE, 'fail', CHECKED_AT);

    expect(written.map((row) => row.name)).toEqual([
      'runner_state_claude',
      'runner_last_check_claude',
      'runner_last_fail_claude',
    ]);
    expect(valueOf(written, 'runner_state_claude')).toBe('fail');
    expect(valueOf(written, 'runner_last_check_claude')).toBe(CHECKED_AT);
    expect(valueOf(written, 'runner_last_fail_claude')).toBe(CHECKED_AT);
    expect(valueOf(written, 'runner_last_ok_claude')).toBeUndefined();
    for (const row of written) expect(row.updatedAt).toBe(CHECKED_AT);
  });

  it('never writes an unsuffixed name for claude', async () => {
    for (const state of ['ok', 'fail'] as const) {
      const written = await recordWrites(ENGINE_CLAUDE, state, CHECKED_AT);
      for (const row of written) expect(row.name.endsWith('_claude')).toBe(true);
    }
  });
});

describe('writeRunnerTelemetry round-trips through RunnerProxyService.status()', () => {
  it('hydrates only the codex engine from an ok write', async () => {
    const { codex, claude } = await readBackStatus(await recordWrites(ENGINE_CODEX, 'ok', CHECKED_AT), ENGINE_CODEX, 'ok');

    expect(codex.state).toBe('ok');
    expect(codex.last_check).toBe(CHECKED_AT);
    expect(codex.last_ok).toBe(CHECKED_AT);
    expect(codex.last_fail).toBeNull();
    expect(claude).toMatchObject(IDLE);
  });

  it('hydrates only the codex engine from a fail write', async () => {
    const { codex, claude } = await readBackStatus(await recordWrites(ENGINE_CODEX, 'fail', CHECKED_AT), ENGINE_CODEX, 'fail');

    expect(codex.state).toBe('fail');
    expect(codex.last_check).toBe(CHECKED_AT);
    expect(codex.last_fail).toBe(CHECKED_AT);
    expect(codex.last_ok).toBeNull();
    expect(claude).toMatchObject(IDLE);
  });

  it('hydrates only the claude engine from an ok write', async () => {
    const { codex, claude } = await readBackStatus(await recordWrites(ENGINE_CLAUDE, 'ok', CHECKED_AT), ENGINE_CLAUDE, 'ok');

    expect(claude.state).toBe('ok');
    expect(claude.last_check).toBe(CHECKED_AT);
    expect(claude.last_ok).toBe(CHECKED_AT);
    expect(claude.last_fail).toBeNull();
    expect(codex).toMatchObject(IDLE);
  });

  it('hydrates only the claude engine from a fail write', async () => {
    const { codex, claude } = await readBackStatus(await recordWrites(ENGINE_CLAUDE, 'fail', CHECKED_AT), ENGINE_CLAUDE, 'fail');

    expect(claude.state).toBe('fail');
    expect(claude.last_check).toBe(CHECKED_AT);
    expect(claude.last_fail).toBe(CHECKED_AT);
    expect(claude.last_ok).toBeNull();
    expect(codex).toMatchObject(IDLE);
  });
});

describe('repeated runner telemetry', () => {
  const LATER = '2026-05-20T10:10:50Z';

  it('keeps a repeated state in memory and stores only a change of state', async () => {
    const { db, fake, owner } = memoryOwner();
    await writeRunnerTelemetry(db, ENGINE_CODEX, 'ok', CHECKED_AT);
    const stored = storedVersions(fake);

    await writeRunnerTelemetry(db, ENGINE_CODEX, 'ok', LATER);
    expect(owner.state.snapshot().setting('runner_last_ok')).toBe(LATER);
    expect(storedVersions(fake)).toEqual(stored);

    await writeRunnerTelemetry(db, ENGINE_CODEX, 'fail', LATER);
    expect(owner.state.snapshot().setting('runner_state')).toBe('fail');
    expect(storedVersions(fake)).toContainEqual({ name: 'runner_state', version: 'fail', updatedAt: LATER });
  });

  it('never lets an older check replace a newer one', async () => {
    const { db, owner } = memoryOwner();
    await writeRunnerTelemetry(db, ENGINE_CODEX, 'ok', LATER);
    await writeRunnerTelemetry(db, ENGINE_CODEX, 'fail', CHECKED_AT);
    const snapshot = owner.state.snapshot();
    expect(snapshot.setting('runner_state')).toBe('ok');
    expect(snapshot.setting('runner_last_check')).toBe(LATER);
  });
});

describe('Grok runner telemetry', () => {
  it.each(['ok', 'fail'] as const)('keeps %s telemetry in the Grok namespace', async (state) => {
    const written = await recordWrites('grok', state, CHECKED_AT);
    expect(written.map((row) => row.name)).toEqual([
      'runner_state_grok',
      'runner_last_check_grok',
      `runner_last_${state}_grok`,
    ]);
    expect(valueOf(written, 'runner_state_grok')).toBe(state);
    for (const row of written) expect(row.updatedAt).toBe(CHECKED_AT);
  });
});
