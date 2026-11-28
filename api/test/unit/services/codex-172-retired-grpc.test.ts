import { describe, expect, it } from 'vitest';
import { ClientConfigService } from '../../../src/services/client-config.js';
import { normalizeCodexNativeSettings } from '../../../src/services/codex-native-settings.js';
import { normalizeSettings } from '../../../src/services/config-normalizer.js';

const service = new ClientConfigService({} as never);
describe('Codex 0.172 retired code_mode_host_grpc', () => {
  // Native 0.172 moves the feature to Stage::Removed: any configured value loads silently and does nothing.
  for (const value of [false, true]) {
    for (const native of [false, true]) {
      for (const profile of [false, true]) {
        const features = { code_mode_host_grpc: value, hooks: false };
        const scope = native ? { native_settings: { features } } : { features };
        const settings = profile ? { profiles: [{ name: 'review', ...scope }] } : scope;
        const path = `${profile ? 'settings.profiles[0].' : native ? '' : 'settings.'}${native ? 'native_settings.' : ''}features.code_mode_host_grpc`;
        it(`rejects ${value} in ${native ? 'native' : 'structured'} ${profile ? 'profile' : 'root'} with a concrete explanation`, () => {
          expect(() => service.render(settings)).toThrow(/removed in Codex 0\.172\.0; the native CLI ignores it/);
          try { service.render(settings); } catch (error) { expect(error).toMatchObject({ param: path }); }
          const before = structuredClone(settings);
          const stored = normalizeSettings(settings);
          const healed = profile ? stored.profiles[0]! : stored;
          const healedFeatures = (native ? healed.native_settings as Record<string, unknown> : healed).features as Record<string, unknown>;
          expect(healedFeatures).not.toHaveProperty('code_mode_host_grpc');
          expect(healedFeatures.hooks).toBe(false);
          expect(settings).toEqual(before);
        });
      }
    }
  }
  it('keeps literal map names that merely look like the retired path', () => {
    const native = { mcp_servers: { 'features.code_mode_host_grpc': { command: '/bin/echo' } },
      plugins: { 'code_mode_host_grpc@test': { enabled: false } } };
    expect(normalizeCodexNativeSettings(native)).toEqual(native);
    expect(service.render({ native_settings: native }).content).toContain('[mcp_servers."features.code_mode_host_grpc"]');
  });
});
