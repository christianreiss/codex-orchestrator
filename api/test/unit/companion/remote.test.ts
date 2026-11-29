import { describe, expect, it } from 'vitest';
import {
  companionStartSchema,
  contactPrompt,
  daemonLiveness,
  fleetHostStatus,
  hostStartable,
} from '../../../src/services/companion/remote.js';

describe('Android remote start contract', () => {
  it('defaults to contact only without granting project work', () => {
    const parsed = companionStartSchema.parse({
      host_id: 1,
      engine: 'claude',
      client_message_id: '2a235f04-d718-4cff-b92f-84ac431e655b',
    });
    expect(parsed.task).toBe('');
    expect(contactPrompt(parsed.task)).toContain('Do not inspect or change project files');
    expect(contactPrompt(parsed.task)).toContain('cxx portal say');
    expect(contactPrompt('Inspect the logs')).toContain('Operator task:\nInspect the logs');
  });
  it('only starts fresh hosts with free capacity and an available engine', () => {
    const host = { health: { reasons: [] as string[] }, engines: ['grok'], free_slots: 1 };
    expect(hostStartable(host)).toBe(true);
    expect(hostStartable({ ...host, health: { reasons: ['engines_partially_ready'] } })).toBe(true);
    for (const reason of ['reconnecting', 'heartbeat_expired', 'daemon_error', 'host_access_blocked'])
      expect(hostStartable({ ...host, health: { reasons: [reason] } })).toBe(false);
    expect(hostStartable({ ...host, free_slots: 0 })).toBe(false);
    expect(hostStartable({ ...host, engines: [] })).toBe(false);
  });
  it('derives one fleet status per host, first match wins', () => {
    const daemon = { startable: true, slots_free: 1 };
    const status = (reasons: string[], extra: Partial<Parameters<typeof fleetHostStatus>[0]> = {}) =>
      fleetHostStatus({ active: true, online: true, reasons, daemon, ...extra });
    expect(status([])).toBe('ready');
    expect(status(['engines_partially_ready'])).toBe('ready');
    expect(status(['busy'], { daemon: { startable: false, slots_free: 0 } })).toBe('busy');
    expect(status([], { daemon: { startable: false, slots_free: 0 } })).toBe('busy');
    expect(status(['installation_pending'])).toBe('setting_up');
    expect(status(['migration_pending'])).toBe('setting_up');
    expect(status(['reconnecting'], { online: false })).toBe('offline');
    expect(status(['heartbeat_expired'], { online: false })).toBe('offline');
    expect(status(['reconnecting'])).toBe('problem');
    for (const reason of ['host_access_blocked', 'messaging_or_api_disabled', 'service_user_mismatch', 'daemon_error', 'no_engine_ready'])
      expect(status([reason])).toBe('problem');
    expect(status(['service_user_mismatch', 'reconnecting'], { online: false })).toBe('problem');
    expect(status(['insecure_window_closed'])).toBe('no_remote_start');
    expect(status([], { daemon: { startable: false, slots_free: 1 } })).toBe('no_remote_start');
    expect(status([], { daemon: null })).toBe('no_remote_start');
    expect(status([], { daemon: null, online: false })).toBe('offline');
    expect(status([], { active: false })).toBe('problem');
    expect(status(['daemon_error'], { degraded: true, daemon: null })).toBe('problem');
  });
  it('maps daemon presence to liveness', () => {
    expect(daemonLiveness('working', false)).toBe('live');
    expect(daemonLiveness('listening', true)).toBe('sleeping');
    expect(daemonLiveness('offline', false)).toBe('offline');
    expect(daemonLiveness('ended', false)).toBe('ended');
  });
});
