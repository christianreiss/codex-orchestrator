import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * `docs/INSTALL.md` and `docs/SECURITY.md` have their own guards; these seven
 * docs describe the same deployment to the same operator, so a name that
 * nothing reads is a knob someone sets that silently does nothing. Five of them
 * presented `INSTALL_TOKEN_TTL_SECONDS` as configurable when it is the fixed
 * constant `INSTALL_TOKEN_TTL_SECONDS_DEFAULT` in
 * `api/src/services/host-management.ts`, and `docs/ADMIN.md` went as far as
 * documenting its invalid-value fallback. Six more came out with it:
 * `ADMIN_SESSION_TTL_SECONDS` and `ADMIN_WS_PING_INTERVAL` (the schema says
 * `_MINUTES` and `ADMIN_WS_HEARTBEAT_SECONDS`), `CODEX_SYNC_ALLOW_INSECURE` and
 * `CODEX_SSH_ALT_SCREEN` (v1 bash-wrapper levers; the Go wrappers read
 * `allow_insecure` off the signed config and have no alt-screen override),
 * `MCP_ALLOWED_ORIGINS` (there is no origin allowlist, only a toggle), and the
 * PHP-isms `REMOTE_ADDR` and `DATE_ATOM`.
 *
 * `docs/LOGIN.md` joined last, still carrying two the others had already shed:
 * `ADMIN_SESSION_TTL_SECONDS` (with a default, 28800, that belonged to no
 * variable at all) and `ADMIN_PASSWORD_MIN_LENGTH`, presented as clamped
 * between 8 and 128 when the minimum is the fixed `PASSWORD_MIN_LENGTH` in
 * `api/src/services/admin-auth.ts`.
 *
 * `docs/MCP.md` was the last one outside the scan, and it kept
 * `MCP_ALLOWED_ORIGINS` alive as the source of an allowlist that
 * `api/src/routes/mcp/index.ts` never had, long after the docs above had
 * corrected the same claim.
 *
 * Name coverage only — every backticked UPPER_SNAKE identifier in each doc has
 * to be declared by the API schema, the compose file, the runner, or the
 * allowlist below. Defaults and prose are not compared.
 */

const ROOT = resolve(import.meta.dirname, '../../../..');
const DOCS = [
  'docs/USAGE.md',
  'docs/ADMIN.md',
  'docs/LOGIN.md',
  'docs/OVERVIEW.md',
  'docs/interface-api.md',
  'docs/MCP.md',
];
const ENV_TS = resolve(ROOT, 'api/src/env.ts');
const COMPOSE = resolve(ROOT, 'docker-compose.yml');
const RUNNER = resolve(ROOT, 'runner/app.py');

/**
 * Names the env schema cannot declare, because they are read outside the API
 * or are not env vars at all. Each entry names the file that consumes it; the
 * stale guard below deletes the excuse once the docs stop mentioning it.
 */
const NON_API_VARS: Record<string, string> = {
  ENGINE_KIMI: 'api/src/util/engine.ts (engine constant, not an environment variable)',
  KIMI_CODE_HOME: 'api/src/services/install-token.ts (generated Kimi seed script)',
  ANTHROPIC_API_KEY: 'api/src/services/runner-validation.ts (a field of an uploaded Claude credential, not an API setting)',
  ANTHROPIC_MODEL: 'wrappers/cxx/internal/persona/claude/summary/local_settings.go',
  BIN_DIR: 'api/src/services/wrapper-transition.ts (generated installer)',
  CXX_AGENT_NAME: 'wrappers/cxx/internal/agentportal/broker.go (launch name exported to child processes)',
  CXX_REDUCED_MOTION: 'wrappers/cxx/internal/launchpad/model.go (wrapper animation opt-out)',
  CODEX_HOME: 'wrappers/cxx/internal/codex/auth_writer.go',
  CLAUDE_CONFIG_DIR: 'wrappers/cxx/internal/homeowner/homeowner.go (repair root of the Claude config dir)',
  CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: 'wrappers/cxx/internal/claude/runtime_auth.go (set in the Claude --settings overlay, read by Claude Code)',
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: 'api/src/services/claude-session-switches.ts (sent in the managed settings.json, read by Claude Code)',
  CLAUDE_CODE_DISABLE_ADVISOR_TOOL: 'wrappers/cxx/internal/claude/runtime_auth.go (set in the Claude --settings overlay, read by Claude Code)',
  CLAUDE_CODE_ENABLE_DEPRECATED_ADVISOR: 'wrappers/cxx/internal/claude/env.go (blanked in the Claude --settings overlay, read by Claude Code)',
  CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL: 'wrappers/cxx/internal/claude/env.go (blanked in the Claude --settings overlay, read by Claude Code)',
  CODEX_INSTALL_CURL_INSECURE: 'api/src/services/wrapper-transition.ts (generated installer)',
  GROK_CONFIG: 'wrappers/cxx/internal/grok/runtime_overlay.go (native process overlay)',
  GROK_CONFIG_PATH: 'wrappers/cxx/internal/grok/runtime_overlay.go (native process overlay file)',
  GROK_HOME: 'wrappers/cxx/internal/grok/native.go (Home)',
  CKX_CONFIG_PATH: 'wrappers/cxx/cmd/cxx/main.go (ckx signed config path override)',
  CKX_KIMI_BIN: 'wrappers/cxx/cmd/cxx/update.go (explicit Kimi Code binary)',
  GROK_SEED_AUTH_PATH: 'api/src/services/install-token.ts (generated Grok seed script)',
  GROK_LOGIN_DPOP: 'wrappers/cxx/internal/grok/native.go and api/src/services/install-token.ts (set to 0 for native Grok runs)',
  GROK_LOGIN_DPOP_UPGRADE: 'wrappers/cxx/internal/grok/native.go and api/src/services/install-token.ts (set to 0 for native Grok runs)',
  NO_COLOR: 'wrappers/cxx/internal/terminalui/ansi.go (wrapper colour opt-out)',
  OPENAI_API_KEY: 'wrappers/cxx/internal/codex/env.go (exported into the Codex process)',
  PASSWORD_MIN_LENGTH: 'api/src/services/admin-auth.ts (a constant behind passwordMinLength(), not an env var)',
  TOKEN_MIN_LENGTH: 'api/src/services/runner-validation.ts (read off process.env)',
  VALID_ACCESS_LEVELS: 'api/src/services/admin-auth.ts (an exported constant, not an env var)',
};

/** `SMTP_HOST`, but not the `X-MTLS-*` header prefix or a bare `TLS`. */
const ENV_NAME = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;

/**
 * Inline code spans only, keyed by name so a failure names the doc to fix. The
 * `[^`\n]` keeps a fenced block's ``` from pairing with the next backtick and
 * swallowing half the document.
 */
const documentedVars = (): Map<string, string[]> => {
  const names = new Map<string, string[]>();
  for (const doc of DOCS) {
    const text = readFileSync(resolve(ROOT, doc), 'utf8');
    for (const span of text.matchAll(/`([^`\n]+)`/g)) {
      for (const name of span[1]!.matchAll(ENV_NAME)) {
        const seen = names.get(name[0]) ?? [];
        if (!seen.includes(doc)) seen.push(doc);
        names.set(name[0], seen);
      }
    }
  }
  return new Map([...names].sort(([a], [b]) => a.localeCompare(b)));
};

/**
 * Top-level keys of the zod object literal, which are the only lines indented
 * exactly four spaces inside it — nested `z.enum([...])` members and the
 * `superRefine` body sit deeper or start lower.
 */
const schemaKeys = (): Set<string> => {
  const src = readFileSync(ENV_TS, 'utf8');
  const start = src.indexOf('.object({');
  const end = src.indexOf('.superRefine(', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const body = src.slice(start, end);
  return new Set([...body.matchAll(/^ {4}([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1]!));
};

/** Compose `${VAR}` interpolations plus the env keys each service passes down. */
const composeVars = (): Set<string> => {
  const yml = readFileSync(COMPOSE, 'utf8');
  const names = new Set([...yml.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]!));
  for (const key of yml.matchAll(/^ {6}([A-Z][A-Z0-9_]*):/gm)) names.add(key[1]!);
  return names;
};

const runnerVars = (): Set<string> => {
  const py = readFileSync(RUNNER, 'utf8');
  const reads = py.matchAll(/(?:getenv|environ\.get|setdefault)\(\s*"([A-Z][A-Z0-9_]*)"/g);
  return new Set([...reads].map((m) => m[1]!));
};

describe('operator docs environment reference', () => {
  it('names only variables something reads', () => {
    const declared = new Set([...schemaKeys(), ...composeVars(), ...runnerVars()]);
    const unknown = [...documentedVars()]
      .filter(([name]) => !declared.has(name) && !(name in NON_API_VARS))
      .map(([name, docs]) => `${name} (${docs.join(', ')})`);

    // Each entry is a var these docs present to operators that no source
    // declares: fix the name in the doc, drop the claim, or add it to
    // NON_API_VARS with the file that consumes it.
    expect(unknown).toEqual([]);
  });

  it('keeps the non-API allowlist to vars the docs still mention', () => {
    const documented = documentedVars();
    const stale = Object.keys(NON_API_VARS).filter((name) => !documented.has(name));

    // An allowlist entry outlives its bullet the moment the docs drop it, and a
    // stale exemption is how the next wrong name gets waved through.
    expect(stale).toEqual([]);
  });

  // Pins the four extractions, so a regex that quietly stops matching cannot
  // turn the checks above into comparisons of two empty lists.
  it('reads the names out of each doc and each source', () => {
    const documented = documentedVars();
    // Every doc has to contribute names, or one of them goes unchecked. The
    // catalogue is the one deliberate exception (NAME_FREE_DOCS).
    expect([...new Set([...documented.values()].flat())].sort()).toEqual(
      [...DOCS].sort(),
    );
    expect(documented.get('PUBLIC_BASE_URL')).toContain('docs/USAGE.md');
    expect(documented.has('ADMIN_SESSION_TTL_MINUTES')).toBe(true);
    expect(documented.has('RUNNER_SHARED_SECRET')).toBe(true);
    expect(documented.has('MTLS')).toBe(false); // `X-MTLS-*` is a header, not a var.

    // The knob these five docs invented: a fixed constant, never read from env.
    expect(documented.has('INSTALL_TOKEN_TTL_SECONDS')).toBe(false);
    const src = readFileSync(resolve(ROOT, 'api/src/services/host-management.ts'), 'utf8');
    expect(src).toMatch(/export const INSTALL_TOKEN_TTL_SECONDS_DEFAULT = 1800;/);

    const keys = schemaKeys();
    expect(keys.size).toBeGreaterThan(50);
    expect(keys.has('ADMIN_SESSION_TTL_MINUTES')).toBe(true);
    expect(keys.has('SMTP_SECURE')).toBe(true); // The last key before superRefine.
    expect(keys.has('INSTALL_TOKEN_TTL_SECONDS')).toBe(false);

    expect(composeVars().has('DB_ROOT_PASSWORD')).toBe(true);
    expect(composeVars().has('MYSQL_USER')).toBe(true); // A service-level env key.
    expect(runnerVars().has('RUNNER_SHARED_SECRET')).toBe(true);

    // Wrapper overlays are not API settings. Pin their concrete consumer so
    // these entries cannot hide documentation for an unimplemented variable.
    const overlay = readFileSync(resolve(ROOT, 'wrappers/cxx/internal/grok/runtime_overlay.go'), 'utf8');
    for (const name of ['GROK_CONFIG', 'GROK_CONFIG_PATH']) {
      expect(documented.get(name)).toContain('docs/OVERVIEW.md');
      expect(overlay).toContain(`os.Getenv("${name}")`);
    }
  });
});
