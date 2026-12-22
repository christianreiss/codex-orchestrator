import { cliTooOld, ValidationError } from '../http/errors.js';
import type { ModelPolicy } from './model-policy.js';
import type { Host } from '../db/schema.js';
import { CODEX_MODEL_MIN_CLI_VERSIONS } from './codex-model-capabilities.js';
import { LEGACY_MODEL_UPGRADES } from './codex-model-upgrades.js';
import { versionCompare } from './wrapper-bin-registry.js';

function observedVersion(version: unknown): string | undefined {
  return typeof version === 'string' ? version.match(/\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/)?.[0] : undefined;
}

/** Selection checks use observed native versions; desired pins are not evidence. */
export function assertCodexModelVersion(model: unknown, version: unknown, param = 'settings.model'): void {
  const minimum = typeof model === 'string' ? CODEX_MODEL_MIN_CLI_VERSIONS[model.trim()] : undefined;
  if (!minimum) return;
  const observed = observedVersion(version);
  if (!observed || versionCompare(observed, minimum) < 0) {
    throw new ValidationError(`${model} requires Codex CLI ${minimum} or newer; observed ${observed ?? 'unreported'}. Run cdx update (or cron run to report an installed version), then retry.`, { param, extra: cliTooOld('codex', minimum, observed) });
  }
}

export function assertCodexSettingsModelSupport(settings: Record<string, unknown>, host: Host | null, policy?: ModelPolicy): void {
  if (!host) return; // Fleet authoring and provisioning have no observed host yet.
  const effective = (model: unknown) => typeof model === 'string' && policy?.latest_only && Object.hasOwn(policy.replacements, model) ? policy.replacements[model] : model;
  assertCodexModelVersion(effective(settings.model), host.clientVersion);
  if (Array.isArray(settings.profiles)) settings.profiles.forEach((value, index) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      assertCodexModelVersion(effective((value as Record<string, unknown>).model), host.clientVersion, `settings.profiles[${index}].model`);
    }
  });
}

/**
 * Retired-id upgrades one host may receive. An upgrade whose successor has a
 * CLI floor above the host's observed Codex is skipped, so that host keeps the
 * stored retired id instead of being healed onto a model it cannot run (and
 * the strict check above never sees a successor nobody selected). Unreported
 * counts as not proven, like `assertCodexModelVersion`. No host (fleet
 * authoring, admin reads, saves) keeps the full host-blind map.
 */
export function codexModelUpgradesForHost(host: Pick<Host, 'clientVersion'> | null | undefined): Readonly<Record<string, string>> {
  if (!host) return LEGACY_MODEL_UPGRADES;
  const observed = observedVersion(host.clientVersion);
  let out: Record<string, string> | null = null;
  for (const [from, to] of Object.entries(LEGACY_MODEL_UPGRADES)) {
    const minimum = CODEX_MODEL_MIN_CLI_VERSIONS[to];
    if (minimum && (!observed || versionCompare(observed, minimum) < 0)) {
      out ??= { ...LEGACY_MODEL_UPGRADES };
      delete out[from];
    }
  }
  return out ?? LEGACY_MODEL_UPGRADES;
}
