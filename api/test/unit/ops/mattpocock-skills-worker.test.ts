import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { startMattPocockSkillsWorker } from '../../../src/ops/mattpocock-skills-worker.js';
import { MATTPOCOCK_STATE_KEY, type SkillSourceState } from '../../../src/services/mattpocock-skills.js';
import { ownerWorkerFixture } from '../../helpers/owner-worker.js';

const NOW = Date.parse('2026-07-29T12:00:00Z');
const REFRESH_INTERVAL_MS = 6 * 60 * 60_000;

function state(overrides: Partial<SkillSourceState> = {}): SkillSourceState {
  return {
    source: 'github:mattpocock/skills',
    repository: 'https://github.com/mattpocock/skills',
    ref: 'main',
    enabled: false,
    auto_update: true,
    status: 'disabled',
    revision: null,
    upstream_version: null,
    skill_count: 0,
    file_count: 0,
    last_checked_at: null,
    last_synced_at: null,
    last_error: null,
    ...overrides,
  };
}

/** Start the worker over a stored source state; a refresh is the `skill-source` command. */
async function start(stored: SkillSourceState | null) {
  const versions = stored
    ? [{ name: MATTPOCOCK_STATE_KEY, version: JSON.stringify(stored), updatedAt: new Date(NOW).toISOString() }]
    : [];
  const fixture = await ownerWorkerFixture({ versions } satisfies StateSeed);
  fixture.run.mockResolvedValue({ observed: true });
  startMattPocockSkillsWorker(fixture.app, fixture.db);
  return fixture;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('mattpocock skills update worker', () => {
  it.each([
    ['was never configured', null],
    ['is disabled', state()],
    ['is enabled but pinned', state({ enabled: true, auto_update: false })],
  ])('does no outbound refresh and keeps no timer while the source %s', async (_label, stored) => {
    const f = await start(stored);
    await vi.advanceTimersByTimeAsync(2 * REFRESH_INTERVAL_MS);
    expect(f.run).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await f.close();
  });

  it('refreshes a recently checked source only once the interval has passed', async () => {
    const f = await start(state({ enabled: true, last_checked_at: new Date(NOW - 60_000).toISOString() }));
    await vi.advanceTimersByTimeAsync(REFRESH_INTERVAL_MS - 60_000 - 1);
    expect(f.run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.run).toHaveBeenCalledWith('skill-source', expect.objectContaining({ key: 'mattpocock' }));
    await f.close();
  });

  it.each([
    ['stale', new Date(NOW - REFRESH_INTERVAL_MS).toISOString()],
    ['never checked', null],
  ])('refreshes a %s enabled auto-updating source at once', async (_label, last_checked_at) => {
    const f = await start(state({ enabled: true, last_checked_at }));
    await vi.advanceTimersByTimeAsync(2);
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.error).not.toHaveBeenCalled();
    await f.close();
  });
});
