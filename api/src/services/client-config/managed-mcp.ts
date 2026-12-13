import type { Host } from '../../db/schema.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_COMMANDS, ENGINE_GROK, ENGINE_KIMI, type Engine } from '../../util/engine.js';
import { codexMcpServers } from '../codex-native-settings.js';
import type { NormalizedSettings } from '../config-normalizer.js';
import { isSafeVersion, versionCompare } from '../wrapper-bin-registry.js';
import { normalizeName } from './records.js';

// The fleet-managed MCP entries (orchestrator, BrowserOS, local agent messaging).

const COMMUNICATOR_MCP_MIN_WRAPPER = '0.9.71';

// versionCompare is intentionally loose. A legacy shell wrapper reports a
// calendar date (`2025.11.03`) or `dev`, and those must not look newer than
// cxx 0.9.71. Only a bakery release qualifies. A year-sized major is still a
// date when the day is not zero-padded (`2025.11.3`).
function communicatorWrapperReady(version: string | null | undefined): boolean {
  const trimmed = (version ?? '').trim();
  if (!isSafeVersion(trimmed)) return false;
  const comparable = trimmed.replace(/^v/, '').split('+')[0] ?? '';
  const major = Number(comparable.split('.')[0]);
  if (!Number.isInteger(major) || major > 99) return false;
  return versionCompare(comparable, COMMUNICATOR_MCP_MIN_WRAPPER) >= 0;
}

export function injectManagedMcp(
  settings: NormalizedSettings,
  opts: {
    host: Host | null;
    baseUrl: string | null | undefined;
    apiKey: string | null | undefined;
    engine: Engine;
    managedMcpToken?: string | null;
    agentMessagingEnabled?: boolean;
  },
): NormalizedSettings {
  const availability = managedMcpAvailability({
    settings,
    host: opts.host,
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
  });
  const managedNames = new Set<string>();
  const managedEntries: Array<Record<string, unknown>> = [];
  if (availability.enabled) {
    const base = normalizeName(opts.baseUrl ?? null)!.replace(/\/+$/, '');
    const key = normalizeName(opts.apiKey ?? null)!;
    const secure = opts.host ? Boolean(opts.host.secure) : true;
    const bearerToken = secure ? key : normalizeName(opts.managedMcpToken ?? null);
    if (bearerToken) {
      const name = ENGINE_COMMANDS[opts.engine];
      const wrapperVersion =
        opts.engine === ENGINE_CLAUDE
          ? opts.host?.claudeWrapperVersion
          : opts.engine === ENGINE_KIMI ? opts.host?.kimiWrapperVersion : opts.engine === ENGINE_GROK
            ? opts.host?.grokWrapperVersion
            : opts.host?.wrapperVersion;
      const communicator = communicatorWrapperReady(wrapperVersion);
      managedEntries.push(
        communicator
          ? {
              name,
              command: 'cxx',
              args: ['communicator', 'mcp', opts.engine],
              env: { CXX_MCP_BEARER: bearerToken },
              // Codex filters inherited MCP environments; the private socket
              // binds native-owned tools without putting bridge tokens in config.
              ...(opts.engine === ENGINE_CODEX ? { env_vars: ['CXX_AGENT_PORTAL_SOCKET'] } : {}),
              startup_timeout_sec: 30,
            }
          : {
              name,
              url: `${base}/mcp`,
              http_headers: { Authorization: `Bearer ${bearerToken}`, 'X-Engine': opts.engine },
              startup_timeout_sec: 30,
            },
      );
      for (const reserved of opts.engine !== ENGINE_CODEX
        ? ['codex-memory', 'codex-orchestrator', 'cdx', 'clx', 'cgx']
        : ['codex-memory', 'codex-orchestrator', 'cdx']) {
        managedNames.add(reserved);
      }
    }
  }
  // BrowserOS is a local host capability and needs no fleet MCP bearer.
  if (opts.host?.browserosMcpEnabled === 1) {
    managedNames.add('browseros');
    managedEntries.push({
      name: 'browseros',
      url: 'http://127.0.0.1:9000/mcp',
      startup_timeout_sec: 30,
    });
  }
  // Provisioning, not authorization. The MCP server is injected whenever the
  // fleet switch is on so the agent_* tools are stably present; an insecure
  // host's calls are authorized per operation against its allowed window,
  // which would otherwise add and remove tools every few minutes.
  const agentMessagingEnabled = opts.agentMessagingEnabled === true;
  if (agentMessagingEnabled) {
    // The name stays managed on both engines so an operator-configured entry of
    // the same name never reaches a host. Only Codex gets the entry itself:
    // `clx` now ships the same stdio server inside its per-launch `cxx-receiver`
    // plugin, because a plugin-provided server is the only kind Claude Code will
    // register as a channel without the development-channels confirmation. A
    // second, identically-named user-scope entry would duplicate all eighteen
    // tools across two processes, only one of which holds the delivery lease.
    managedNames.add('cxx-agent');
    if (opts.engine !== ENGINE_CLAUDE) {
      managedEntries.push({
        name: 'cxx-agent',
        command: 'cxx',
        args: ['agent', 'mcp'],
        startup_timeout_sec: 30,
        tool_timeout_sec: 35,
      });
    }
  }
  let effective = settings;
  if (opts.engine === ENGINE_CODEX && settings.native_settings) {
    const native = { ...settings.native_settings };
    delete native.mcp_servers;
    // Keep the merged servers ephemeral and remove the native source before
    // rendering, so a filtered managed name cannot be resurrected by a merge.
    effective = {
      ...settings,
      native_settings: native,
      mcp_servers: codexMcpServers(settings as unknown as Record<string, unknown>),
    };
  }
  if (managedEntries.length === 0) return effective;
  const filtered = effective.mcp_servers.filter((server) => {
    const name = normalizeName(server['name']);
    return !name || !managedNames.has(name.toLowerCase());
  });
  return { ...effective, mcp_servers: [...managedEntries, ...filtered] };
}

export interface ManagedMcpAvailability {
  enabled: boolean;
  reason: 'ok' | 'mcp_disabled' | 'service_unavailable';
}

/**
 * Whether the fleet-managed orchestrator MCP entry is enabled and can be
 * provisioned for a host on its next config sync.
 *
 * Keep this predicate shared with the AGENTS/CLAUDE feature supplement: a
 * document must never advertise MCP-backed capabilities when the matching
 * client settings cannot contain the managed MCP server. An insecure host
 * intentionally qualifies without passing its ephemeral bearer here: the
 * config-sync caller mints that bearer immediately before rendering, while
 * feature activation itself depends on the stable URL/key/toggle inputs.
 */
export function managedMcpAvailability(opts: {
  settings: NormalizedSettings;
  host: Host | null;
  baseUrl: string | null | undefined;
  apiKey: string | null | undefined;
}): ManagedMcpAvailability {
  if (opts.settings.orchestrator_mcp_enabled === false) {
    return { enabled: false, reason: 'mcp_disabled' };
  }
  const base = normalizeName(opts.baseUrl ?? null);
  const key = normalizeName(opts.apiKey ?? null);
  if (!base || !key) {
    return { enabled: false, reason: 'service_unavailable' };
  }
  return { enabled: true, reason: 'ok' };
}
