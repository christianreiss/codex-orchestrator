import { afterEach, describe, expect, it } from 'vitest';
import {
  applyCxxUpdateReport, cxxUpdateKey, cxxUpdateView, hostCxxUpdateView, parseCxxUpdate,
  recordCxxUpdateReport, validateCxxUpdateReport, CXX_UPDATE_STALL_MS, type CxxUpdateReport,
} from '../../../src/services/cxx-update.js';
import type { SettingsService } from '../../../src/services/settings.js';
import { wsPublisher } from '../../../src/ws/publisher.js';

const ID = '11111111-2222-4333-8444-555555555555';
const report = (phase: CxxUpdateReport['phase'], reason: string | null = null): CxxUpdateReport => ({ attempt_id: ID, target_version: '1.2.0', phase, reason });
const T0 = '2026-12-15T10:00:00.000Z';

function fakeSettings() {
  const store = new Map<string, string>();
  return { store, settings: { getRaw: async (k: string) => store.get(k) ?? null, set: async (k: string, v: string) => void store.set(k, v) } as unknown as SettingsService };
}

describe('cxx self-update reports', () => {
  const unsub: Array<() => void> = [];
  afterEach(() => unsub.splice(0).forEach((u) => u()));

  it('walks the phases in order and stamps each with its own time', async () => {
    const { settings, store } = fakeSettings();
    const host = { id: 7, wrapperVersion: '1.1.0' };
    const events: Array<{ type: string; payload: unknown }> = [];
    unsub.push(wsPublisher.subscribe((e) => events.push({ type: e.type, payload: e.payload })));
    for (const [i, phase] of (['started', 'downloaded', 'verified', 'swapped'] as const).entries()) {
      expect(await recordCxxUpdateReport(settings, host, report(phase), `2026-12-15T10:0${i}:00.000Z`)).toEqual({ recorded: true });
    }
    const rec = parseCxxUpdate(store.get(cxxUpdateKey(7)))!;
    expect(rec.from_version).toBe('1.1.0');
    expect(Object.keys(rec.reached)).toEqual(['started', 'downloaded', 'verified', 'swapped']);
    expect(events.filter((e) => e.type === 'host.cxx_update')).toHaveLength(4);
  });

  it('ignores a repeated phase and anything after the end of the attempt', () => {
    let rec = applyCxxUpdateReport(null, report('started'), T0, null)!;
    expect(applyCxxUpdateReport(rec, report('started'), T0, null)).toBeNull();
    rec = applyCxxUpdateReport(rec, report('failed', 'disk full'), T0, null)!;
    expect(rec.failed).toMatchObject({ after: 'started', reason: 'disk full' });
    expect(applyCxxUpdateReport(rec, report('downloaded'), T0, null)).toBeNull();
  });

  it('a new attempt replaces the old record', () => {
    const old = applyCxxUpdateReport(null, report('failed', 'x'), T0, '1.0.0')!;
    const next = applyCxxUpdateReport(old, { ...report('started'), attempt_id: ID.replace('1111', '9999') }, T0, '1.0.0')!;
    expect(next.failed).toBeNull();
    expect(next.reached.started).toBe(T0);
  });

  it('shows the new version running only once the host reports it, and a failure with its reason', () => {
    let rec = applyCxxUpdateReport(null, report('started'), T0, '1.1.0')!;
    rec = applyCxxUpdateReport(rec, report('swapped'), T0, '1.1.0')!;
    expect(cxxUpdateView(rec, '1.1.0', Date.parse(T0))!.status).toBe('swapped');
    expect(cxxUpdateView(rec, '1.2.0', Date.parse(T0))!.status).toBe('running');
    const failed = applyCxxUpdateReport(null, report('failed', 'sha256 mismatch'), T0, null)!;
    expect(cxxUpdateView(failed, '1.2.0', Date.parse(T0))).toMatchObject({ status: 'failed', reason: 'sha256 mismatch' });
  });

  it('marks a silent unfinished attempt stalled, never a finished one', () => {
    const rec = applyCxxUpdateReport(null, report('started'), T0, null)!;
    expect(cxxUpdateView(rec, null, Date.parse(T0) + CXX_UPDATE_STALL_MS)!.stalled).toBe(true);
    expect(cxxUpdateView(rec, null, Date.parse(T0) + 1000)!.stalled).toBe(false);
  });

  it('an old host that never reported has no view, so the console draws no steps', () => {
    expect(hostCxxUpdateView(() => null, { id: 3, wrapperVersion: '1.0.0' })).toBeNull();
    expect(cxxUpdateView(parseCxxUpdate('not json'), null, 0)).toBeNull();
  });

  it('validates the body', () => {
    expect(() => validateCxxUpdateReport({ ...report('started'), extra: 1 })).toThrow();
    expect(() => validateCxxUpdateReport({ ...report('started'), phase: 'running' })).toThrow();
    expect(() => validateCxxUpdateReport({ ...report('started'), attempt_id: 'x' })).toThrow();
    expect(validateCxxUpdateReport({ attempt_id: ID, target_version: '1.2.0', phase: 'failed', reason: 'a\nb' }).reason).toBe('a b');
    expect(validateCxxUpdateReport({ attempt_id: ID, target_version: '1.2.0', phase: 'failed' }).reason).toMatch(/without a reason/);
  });
});
