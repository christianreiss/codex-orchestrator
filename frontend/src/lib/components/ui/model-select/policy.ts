import type { ModelOption } from '#lib/constants/models.ts';
import type { Engine } from '#lib/constants/engines.ts';
import type { ModelPolicy } from '#lib/api/model-policy.ts';
export function modelOptionsEngine(options: ModelOption[]): Engine | null {
  if (options.some(option => option.value.startsWith('gpt-'))) return 'codex';
  if (options.some(option => option.value.startsWith('claude-'))) return 'claude';
  if (options.some(option => option.value.startsWith('grok-'))) return 'grok';
  if (options.some(option => option.value.startsWith('k3') || option.value.startsWith('kimi-'))) return 'kimi';
  return null;
}
/**
 * The options a picker may offer as a new choice. Two rules, one place:
 * - "latest only" hides a model the policy replaces;
 * - an account-gated model (`gate`, e.g. Mythos) is hidden unless the server reports that gate open
 *   (`policy.entitlements`; while the policy is unknown the gate counts as closed).
 * `keep` names the stored value(s) of the picker: a gated one stays listed while its gate is closed, so a
 * stored choice never silently changes (the latest-only rule is unaffected: its picker shows the successor). Returns the same array when nothing is hidden.
 */
export function filterModelOptions<T extends ModelOption>(options: T[], policy?: Pick<ModelPolicy, 'latest_only' | 'latest_models' | 'replacements' | 'entitlements'>, keep?: string | null | readonly string[]): T[] {
  const kept = keep === undefined || keep === null ? [] : typeof keep === 'string' ? [keep] : keep;
  const open = policy?.entitlements ?? [];
  const latestOnly = policy?.latest_only === true;
  const visible = options.filter(option => {
    if (option.gate && !open.includes(option.gate) && !kept.includes(option.value)) return false;
    return !latestOnly || !Object.hasOwn(policy!.replacements, option.value) || policy!.latest_models.includes(option.value);
  });
  return visible.length === options.length ? options : visible;
}

/**
 * The sentence for a stored gated model that hosts get replaced because its gate is closed
 * (`gated_fallback` of the model defaults). `name` turns a model id into its label.
 */
export function gatedFallbackText(fallback: { stored: string; rendered: string }, name: (id: string) => string = (id) => id): string {
  return `The stored default ${name(fallback.stored)} is currently rendered as ${name(fallback.rendered)}: no CVP-verified Claude account is enabled. Mark an enabled Claude account as CVP-verified under Accounts to serve it again.`;
}
