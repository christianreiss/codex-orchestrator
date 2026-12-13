import type { Engine } from '../../util/engine.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI } from '../../util/engine.js';
import { securityLevelEnforcement, type SecurityLevels } from '../agent-security-levels.js';
import { nativeRecord } from '../codex-native-settings.js';
import { asRecord, normalizeName } from './records.js';

// Host security posture layered over the fleet template, per engine.

/**
 * Layer the host's resolved security posture over the fleet template, right
 * where `applyHostModelOverrides` layers its model columns: before
 * normalization, at bake time, per host.
 *
 * Deliberately an overlay rather than a write back into the stored document.
 * `docs/CONFIG_BUILDER.md` warns against a second editable owner of
 * `config.toml`, and with several profiles pointing at one fleet document there
 * is no sensible answer to "whose values get stored". Nothing is stored: the
 * operator's template stays theirs, and posture wins for the keys it claims —
 * the same ownership model as the Claude `owned_paths` merge.
 *
 * Note what is NOT emitted: `[security].dangerously_bypass_approvals_and_sandbox`.
 * The server renders that key today but no Go code parses it, and the wrapper
 * reads a *signed* `engine_options` variant the baker never emits. Deriving it
 * would be a level that claims to unlock something and silently does nothing.
 * At the top of the scale `approval_policy = never` plus
 * `sandbox_mode = danger-full-access` carry the grant through keys Codex reads.
 */
/** The mode a root host is served when its posture asks for a bypass it cannot boot with. */
export const ROOT_CLAMPED_CLAUDE_PERMISSION_MODE = 'auto';

export interface ClaudePermissionClamp {
  from: string;
  to: string;
  username: string;
}

/**
 * Refuse to serve a root host a permission mode Claude will not start in.
 *
 * Claude Code exits immediately when the resolved mode is `bypassPermissions` and the
 * process is running as root or under sudo:
 *
 *     --dangerously-skip-permissions cannot be used with root/sudo privileges
 *     for security reasons
 *
 * That check is deliberate and has no supported override -- no environment variable and
 * no flag. It is skipped only inside a sandbox Claude Code recognises, and the upstream
 * recommendation is to run as a non-root user instead. So a root host handed
 * `bypassPermissions` does not get a permissive agent; it gets an agent that cannot
 * launch at all, and the failure is invisible: a relay-booted peer dies before it can
 * report anything and its delivery goes terminally `ambiguous`, which reads exactly like
 * a peer that chose not to answer.
 *
 * `auto` is the substitute because it is what upstream recommends in place of a bypass
 * -- reads and working-directory edits are auto-approved and everything else is vetted
 * by a classifier rather than a prompt, so an unattended run still works. It is also
 * already this fleet's default mode, so it is not a new posture for anyone.
 *
 * This is a *delivery* constraint, not a posture change. `securityLevelEnforcement`
 * still reports that the posture asks for `bypassPermissions`, and a non-root host still
 * receives it. Folding this into the posture mapping instead would break its
 * monotonicity guarantee and would lie about what the operator selected.
 *
 * Keyed on the username the wrapper sends with each sync, which is exactly the user
 * whose `~/.claude/settings.json` this render becomes. An older wrapper sends no
 * username; that is treated as non-root and left alone, so an unidentified host is never
 * silently weakened. Those hosts stay broken as they are today, and `clx doctor` names
 * the reason host-side, where the uid is known for certain rather than asserted.
 */
export function clampClaudePermissionModeForUser(
  settings: Record<string, unknown>,
  username: string | null | undefined,
): { settings: Record<string, unknown>; clamped: ClaudePermissionClamp | null } {
  const user = normalizeName(username ?? null);
  if (user !== 'root') return { settings, clamped: null };
  const mode =
    normalizeName(settings['permissionMode']) ??
    normalizeName(asRecord(asRecord(settings['native_settings'])['permissions'])['defaultMode']);
  if (mode !== 'bypassPermissions') return { settings, clamped: null };
  return {
    settings: { ...settings, permissionMode: ROOT_CLAMPED_CLAUDE_PERMISSION_MODE },
    clamped: { from: mode, to: ROOT_CLAMPED_CLAUDE_PERMISSION_MODE, username: user },
  };
}

export function applyPostureToSettings(
  settings: Record<string, unknown>,
  levels: SecurityLevels | null | undefined,
  engine: Engine = ENGINE_CODEX,
): Record<string, unknown> {
  if (!levels) return settings;
  const derived = securityLevelEnforcement(levels);
  const out = { ...settings };

  if (engine === ENGINE_KIMI) {
    out['default_permission_mode'] = derived.kimi.permission_mode.value;
    return out;
  }
  if (engine === ENGINE_GROK) {
    out['permission_mode'] = derived.grok.permission_mode.value;
    return out;
  }

  if (engine === ENGINE_CLAUDE) {
    out['permissionMode'] = derived.claude.permission_mode.value;
    return out;
  }

  if (settings.native_settings) {
    const native = { ...nativeRecord(settings.native_settings) };
    // A selected permission profile supersedes legacy sandbox_mode upstream.
    // The host posture owns that decision, so leave declarations but clear the selector.
    delete native.default_permissions;
    native.approvals_reviewer = derived.codex.guardian_approval.value ? 'auto_review' : 'user';
    out.native_settings = native;
  }

  out['approval_policy'] = derived.codex.approval_policy.value;
  out['sandbox_mode'] = derived.codex.sandbox_mode.value;
  out['web_search'] = derived.codex.web_search.value;

  // Merge rather than replace: the operator's writable_roots and exclusions are
  // theirs, and posture only claims the network switch.
  const workspace = asRecord(out['sandbox_workspace_write']);
  out['sandbox_workspace_write'] = {
    ...workspace,
    network_access: derived.codex.network_access.value,
  };

  const features = asRecord(out['features']);
  out['features'] = {
    ...features,
    guardian_approval: derived.codex.guardian_approval.value,
  };

  return out;
}
