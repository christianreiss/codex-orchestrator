/** The `host` block of every `/auth` answer. */
import { type Host } from '../../db/schema.js';
import { disabledEngines, hostEnginesList, type FleetEngineState } from '../../services/host-engine-policy.js';

/**
 * `engines`/`engines_list` stay the host *assignment*: wrappers compare them
 * against their signed config for drift. Fleet suspension travels separately
 * in `fleet_disabled_engines`, so a switched-off engine is never mistaken for
 * a removed one. (No comments inside the literal: a contract test parses it.)
 */
export function buildHostPayload(host: Host, fleet: FleetEngineState): Record<string, unknown> {
  return {
    fqdn: host.fqdn,
    status: host.status,
    last_refresh: host.lastRefresh ?? null,
    claude_last_refresh: host.claudeLastRefresh ?? null,
    updated_at: host.updatedAt,
    expires_at: host.expiresAt ?? null,
    client_version: host.clientVersion ?? null,
    client_version_override: host.clientVersionOverride ?? null,
    wrapper_version: host.wrapperVersion ?? null,
    api_calls: Number(host.apiCalls ?? 0),
    allow_roaming_ips: host.allowRoamingIps === 1,
    secure: host.secure === 1,
    vip: host.vip === 1,
    insecure_enabled_until: host.insecureEnabledUntil ?? null,
    insecure_grace_until: host.insecureGraceUntil ?? null,
    insecure_window_minutes: host.insecureWindowMinutes ?? null,
    browseros_mcp_enabled: host.browserosMcpEnabled === 1,
    lane_preference: host.lanePreference === 'spark' ? null : (host.lanePreference ?? null),
    model_override: host.modelOverride ?? null,
    reasoning_effort_override: host.reasoningEffortOverride ?? null,
    auto_update_override:
      host.autoUpdateOverride === null || host.autoUpdateOverride === undefined
        ? null
        : host.autoUpdateOverride === 1,
    last_cron_check: host.lastCronCheck ?? null,
    engines: host.engines,
    engines_list: hostEnginesList(host.engines),
    fleet_disabled_engines: disabledEngines(fleet),
    claude_client_version: host.claudeClientVersion ?? null,
    claude_client_version_override: host.claudeClientVersionOverride ?? null,
    claude_wrapper_version: host.claudeWrapperVersion ?? null,
    claude_auth_digest: host.claudeAuthDigest ?? null,
    claude_model_override: host.claudeModelOverride ?? null,
    claude_reasoning_effort_override: host.claudeReasoningEffortOverride ?? null,
    grok_last_refresh: host.grokLastRefresh ?? null,
    kimi_last_refresh: host.kimiLastRefresh ?? null,
    grok_client_version: host.grokClientVersion ?? null,
    kimi_client_version: host.kimiClientVersion ?? null,
    grok_client_version_override: host.grokClientVersionOverride ?? null,
    kimi_client_version_override: host.kimiClientVersionOverride ?? null,
    grok_wrapper_version: host.grokWrapperVersion ?? null,
    kimi_wrapper_version: host.kimiWrapperVersion ?? null,
    grok_auth_digest: host.grokAuthDigest ?? null,
    kimi_auth_digest: host.kimiAuthDigest ?? null,
    grok_model_override: host.grokModelOverride ?? null,
    kimi_model_override: host.kimiModelOverride ?? null,
    grok_reasoning_effort_override: host.grokReasoningEffortOverride ?? null,
    kimi_reasoning_effort_override: host.kimiReasoningEffortOverride ?? null,
  };
}
