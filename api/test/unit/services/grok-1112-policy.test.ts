import { describe, expect, it } from 'vitest';
import { normalizeGrokNativeSettings } from '../../../src/services/grok-native-settings.js';

describe('Grok 1.0.108–1.0.112 policy-only keys and hook names', () => {
  it.each([
    [{ features: { headless_team_check: false } }, 'native_settings.features.headless_team_check: set by the team administrator in requirements.toml only'],
    [{ features: { first_party_plugin_list_check: false } }, 'native_settings.features.first_party_plugin_list_check: set by the team administrator in requirements.toml only'],
    [{ features: { third_party_plugin_import_check: true } }, 'native_settings.features.third_party_plugin_import_check: set by the team administrator in requirements.toml only'],
    [{ version_overrides: [{ minimum_version: '1.0.111', features: { headless_team_check: true } }] }, 'native_settings.features.headless_team_check: set by the team administrator'],
    [{ endpoints: { backend_url: 'https://example.invalid' } }, 'native_settings.endpoints.backend_url: set by the team administrator in requirements.toml only'],
    [{ sandbox: { profiles: { strict2: { mode: 'read-only' } } } }, 'native_settings.sandbox.profiles: custom sandbox profile definitions stay host-local'],
  ])('refuses %j with its reason', (native, message) => {
    expect(() => normalizeGrokNativeSettings(native)).toThrow(message);
  });

  it('keeps accepting features.remote_fetch (user scope since 1.0.112) and any hook event name', () => {
    const native = {
      features: { remote_fetch: false },
      hooks: { afterAgentThought: [{ hooks: [{ type: 'command', command: 'true', timeout: 5 }] }] },
    };
    expect(normalizeGrokNativeSettings(native)).toEqual(native);
  });
});
