import type { Host } from '../../db/schema.js';
import type { Engine } from '../../util/engine.js';
import type { ModelPolicy } from '../model-policy.js';
import type { NormalizedSettings } from '../config-normalizer.js';
import type { ResponseVerbosityLevel } from '../agent-response-style.js';
import type { SecurityLevels } from '../agent-security-levels.js';
import type { ClaudeSessionSwitches } from '../claude-session-switches.js';

export interface HostRenderOptions {
  settings: unknown;
  host: Host | null;
  baseUrl: string | null | undefined;
  apiKey: string | null | undefined;
  engine?: Engine;
  modelPolicy?: ModelPolicy;
  managedMcpToken?: string | null;
  home?: string | null;
  username?: string | null;
  /** Effective global + secure-host gate for the local agent transport. */
  agentMessagingEnabled?: boolean;
  /** Resolved security posture for this host. Omitted leaves the template untouched. */
  securityLevels?: SecurityLevels | null;
  /** Fleet response-verbosity level (Claude only). 0/omitted leaves `outputStyle` untouched. */
  responseVerbosityLevel?: ResponseVerbosityLevel;
  /** Fleet switches for Claude's own memory and its feedback questions (Claude only). Omitted sends neither. */
  claudeSwitches?: ClaudeSessionSwitches;
}

/** A Codex profile shipped as its own `<name>.config.toml`. */
export interface RenderedProfile {
  name: string;
  sha256: string;
  content: string;
}

export interface RenderResult {
  /** Grok TOML merge ownership; MCP names are literal suffixes. */
  owned_paths?: string[];
  /** Present (possibly empty) only for a host whose Codex takes profiles as files. */
  profiles?: RenderedProfile[];
  content: string;
  sha256: string;
  size_bytes: number;
  settings: NormalizedSettings;
}

export interface AdminFetchResult {
  status: 'missing' | 'ok';
  /** Canonical document id; unlike sha256, also changes for settings-only edits. */
  revision: string | null;
  sha256?: string;
  updated_at?: string | null;
  size_bytes?: number;
  content?: string;
  /** Raw authored settings when validation_error is present; never treat them as renderable. */
  settings?: NormalizedSettings | null;
  validation_error?: { code: 'validation_failed'; message: string; param?: string };
}

export interface StoreResult extends AdminFetchResult {
  status: 'ok';
  revision: string;
  sha256: string;
  updated_at: string | null;
  size_bytes: number;
  content: string;
  settings: NormalizedSettings;
  change: 'created' | 'updated' | 'unchanged';
}
