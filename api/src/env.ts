import { canonicalConnectorOrigin } from './util/connector-origin.js';
import { PRODUCT_NAME } from './util/product.js';
import { z } from 'zod';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Parses .env from the project root (one directory above /api). Process env
 * always wins over .env values. Required values fail fast with a structured
 * error listing every missing var.
 */

function loadDotEnv(): void {
  const envFile = process.env.ENV_FILE ?? resolve(import.meta.dirname, '..', '..', '.env');
  if (!existsSync(envFile)) return;
  const raw = readFileSync(envFile, 'utf8');
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!key || key in process.env) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadDotEnv();

const boolish = z
  .union([z.boolean(), z.string()])
  .transform((v) => {
    if (typeof v === 'boolean') return v;
    const s = v.toLowerCase().trim();
    return s === '1' || s === 'true' || s === 'yes' || s === 'on';
  });

const intish = (def?: number) =>
  z
    .union([z.string(), z.number(), z.undefined()])
    .transform((v) => {
      if (v === undefined || v === '') return def;
      const n = typeof v === 'number' ? v : Number(v);
      return Number.isFinite(n) ? n : def;
    })
    .pipe(z.number().int().or(z.undefined())).prefault('');

const schema = z
  .object({
    NODE_ENV: z.string().default('production'),
    APP_ENV: z.string().default('production'),

    CXX_PEER_BATCH_V1_ENABLED: boolish.default(true),
    CXX_QUEUE_DELIVERY_V1_ENABLED: boolish.default(false),
    CXX_QUEUE_DELIVERY_V1_HOST_IDS: z.string().default(''),
    // On by default from 1.0.0: agent messaging needs the control-state transport, and every
    // supported cxx (>= 0.9.248) speaks it. Set false to opt out (no agent messages then).
    CXX_COMMUNICATOR_ENABLED: boolish.default(true),
    CXX_COMMUNICATOR_SYNC_ENABLED: boolish.default(true),
    CXX_COMMUNICATOR_UPDATE_ENABLED: boolish.default(false),
    /** Staged cxx rollout (services/wrapper-rollout.ts): canary hosts, then percentage waves. */
    CXX_WRAPPER_ROLLOUT_ENABLED: boolish.default(false),
    CXX_WRAPPER_ROLLOUT_STAGES: z.string().default('canary,10,50,100'),
    CXX_WRAPPER_ROLLOUT_SOAK_MINUTES: intish(30).pipe(z.number().int().min(0).max(10080)),

    LISTEN_HOST: z.string().default('0.0.0.0'),
    LISTEN_PORT: intish(8080),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    LOG_PRETTY: boolish.default(false),
    STATIC_ROOT: z.string().default(resolve(import.meta.dirname, '..', '..', 'public', 'admin')),

    DB_HOST: z.string().default('mysql'),
    DB_PORT: intish(3306).pipe(z.number().int()),
    DB_DATABASE: z.string(),
    DB_USERNAME: z.string(),
    DB_PASSWORD: z.string(),
    DB_CHARSET: z.string().default('utf8mb4'),
    DB_POOL_SIZE: intish(10),
    // Empty means: allow only for the bundled `mysql` service (see db/client.ts).
    DB_ALLOW_PUBLIC_KEY_RETRIEVAL: z.string().optional(),

    // Encryption (kept compatible with legacy AUTH_ENCRYPTION_KEY / KEYS / ACTIVE_KID)
    ENCRYPTION_ACTIVE_KEY: z.string().optional(),
    ENCRYPTION_KEYS: z.string().optional(),
    ENCRYPTION_ACTIVE_KID: z.string().optional(),
    AUTH_ENCRYPTION_KEY: z.string().optional(),
    AUTH_ENCRYPTION_KEYS: z.string().optional(),
    AUTH_ENCRYPTION_ACTIVE_KID: z.string().optional(),

    // Runner
    AUTH_RUNNER_URL: z.string().optional(),
    AUTH_RUNNER_SHARED_SECRET: z.string().optional(),
    AUTH_RUNNER_TIMEOUT: intish(8),
    // Credential probes must fail quickly, but compatibility API calls run a
    // full CLI turn and may legitimately take minutes. Keep the two budgets
    // independent so a slow completion cannot inherit the probe deadline.
    AUTH_RUNNER_EXEC_TIMEOUT: intish(600).pipe(z.number().int().min(1).max(600)),
    AUTH_RUNNER_IP_BYPASS: boolish.default(false),
    AUTH_RUNNER_BYPASS_SUBNETS: z.string().default(''),
    // Start-side launch-gate freshness: when a wrapper retrieves auth and the
    // served canonical was last runner-verified longer ago than this, the
    // background auth-verification worker refreshes it. Host startup reads the
    // stored verdict and never waits on a live runner probe.
    AUTH_RUNNER_VERIFY_TTL_SECONDS: intish(900),
    // Ceiling for the worker's dynamic probe schedule: the re-check interval
    // grows with how long the credential has been proven good (factor-2
    // ladder starting at the TTL) and is capped here. Successful gateway
    // traffic also counts as proof and resets the clock.
    AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS: intish(21600),
    AUTH_SEED_TOKEN_TTL_SECONDS: intish(900),
    // Console provider sign-in sidecar (`auth-login`, docs/auth-runner.md).
    // Optional: without a URL, or without the secret, the console reports
    // "Sign in here" unavailable and Upload keeps working. Deliberately no
    // superRefine pairing: a missing sidecar secret must not stop the API.
    AUTH_LOGIN_URL: z.string().optional(),
    AUTH_LOGIN_SHARED_SECRET: z.string().optional(),
    // The bundled browser container (docs/browser.md): its MCP address and the
    // folder its host socket appears in. Compose sets neither; the defaults fit.
    BROWSER_LOCAL_URL: z.string().optional(),
    BROWSER_HOST_SOCKET: z.string().optional(),
    // The networks of the browser and the chat runner, set by Compose: never a
    // trusted proxy (http/proxy-trust.ts).
    SIDECAR_SUBNETS: z.string().optional(),
    SIDECAR_GATEWAYS: z.string().optional(),
    // Iris Chat runner sidecar (docs/chat.md). It takes AUTH_RUNNER_SHARED_SECRET.
    // CHAT_TOOLS_URL is how that sidecar reaches this API's /internal/chat/mcp.
    CHAT_RUNNER_URL: z.string().optional(),
    CHAT_TOOLS_URL: z.string().default('http://api:8080/internal/chat/mcp'),
    // Where chat-sandbox listens, on the volume it shares with this API only.
    CHAT_SANDBOX_SOCKET: z.string().default('/run/sandbox/sandbox.sock'),
    // Where chat-voice listens, on the volume it shares with this API only.
    CHAT_VOICE_SOCKET: z.string().default('/run/voice/voice.sock'),

    // Gateway upstream source (real provider API keys). Bodies up to
    // REPLAY_BYTES are buffered so failover can resend them; larger multipart
    // uploads stream once without failover, up to MAX_UPLOAD_BYTES. Timeouts
    // are seconds: connect, time to response headers, idle gap between body
    // chunks. PRIVATE_HOSTS (comma/space separated) may be plain http and skip
    // the private-address guard — for a self-hosted proxy or tests only.
    GATEWAY_UPSTREAM_REPLAY_BYTES: intish(8 * 1024 * 1024).pipe(z.number().int().min(0).max(64 * 1024 * 1024)),
    GATEWAY_UPSTREAM_MAX_UPLOAD_BYTES: intish(512 * 1024 * 1024).pipe(z.number().int().min(1)),
    GATEWAY_UPSTREAM_CONNECT_TIMEOUT: intish(10).pipe(z.number().int().min(1).max(120)),
    GATEWAY_UPSTREAM_HEADERS_TIMEOUT: intish(900).pipe(z.number().int().min(1).max(3600)),
    GATEWAY_UPSTREAM_BODY_IDLE_TIMEOUT: intish(300).pipe(z.number().int().min(1).max(3600)),
    GATEWAY_UPSTREAM_PRIVATE_HOSTS: z.string().default(''),

    // Admin
    ADMIN_SESSION_COOKIE: z.string().default('codex_admin_session'),
    ADMIN_SESSION_TTL_MINUTES: intish(60 * 24 * 30),
    ADMIN_WS_ENABLED: boolish.default(false),
    ADMIN_WS_PUBLIC_URL: z.string().optional(),
    ADMIN_WS_HEARTBEAT_SECONDS: intish(30),
    ADMIN_WS_BACKLOG_LIMIT: intish(200),
    ADMIN_WEBAUTHN_RP_ID: z.string().optional(),
    ADMIN_WEBAUTHN_ORIGIN: z.string().optional(),
    ADMIN_WEBAUTHN_RP_NAME: z.string().default(PRODUCT_NAME),

    // Public base URL
    PUBLIC_BASE_URL: z.string().optional(),
    CONNECTOR_PUBLIC_BASE_URL: z.preprocess(
      (v) => (typeof v === 'string' && !v.trim() ? undefined : v),
      z.string()
        .refine(v => canonicalConnectorOrigin(v) !== null, 'Connector URL must be an HTTPS origin without credentials, path, query or fragment')
        .transform(v => canonicalConnectorOrigin(v)!)
        .optional(),
    ),
    PUBLIC_BASE_URL_REQUIRED: boolish.default(true),
    CODEX_SYNC_BASE_URL: z.string().optional(),

    // Shared agent sessions for Active Clients, Android and wrapper receivers.
    // The existing switch and bounded bridge/retention timers retain their
    // contract names; the /go magic-link browser surface has been removed.
    AGENT_PORTAL_RETENTION_HOURS: intish(24).pipe(z.number().int().positive()),
    // Fleet Advisor: parallel advisor sessions in the `advisor` container.
    ADVISOR_MAX_PARALLEL: intish(8).pipe(z.number().int().min(1).max(64)),
    AGENT_PORTAL_BRIDGE_TTL_SECONDS: intish(900).pipe(z.number().int().positive()),

    // Agent file transfer: the module switch and every byte/TTL bound live in
    // `versions` (console-managed); the sweeper is deadline-driven. Bytes land
    // under DATA_ROOT/transfers.

    // The two windows that actually decide what the operator sees. They used to
    // be hardcoded constants while the far coarser TTLs above were tunable,
    // which was backwards.
    //
    // Heartbeat freshness answers "is the wrapper process alive": the Go ticker
    // posts every 15s, so 45s tolerates two lost beats.
    //
    // Relay freshness answers "is a model turn polling right now". A live
    // `#afk` loop refreshes on every `cxx portal wait` iteration: a <=25s park
    // plus one model turn to re-invoke it, so real cadence is ~35s. 60s leaves
    // room for a slow turn without claiming an agent is reachable long after
    // its loop stopped.
    AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS: intish(45).pipe(z.number().int().positive()),
    AGENT_PORTAL_RELAY_FRESH_SECONDS: intish(60).pipe(z.number().int().positive()),

    // Git Director clones with no live registration, no open merge request and
    // no activity for this many days are archived (hidden from git_list and the
    // console; a returning git_register revives them). See git-director.ts.
    GIT_DIRECTOR_CLONE_ARCHIVE_DAYS: intish(14).pipe(z.number().int().min(1).max(3650)),

    // Cross-site origins (comma-separated) allowed to make credentialed CORS
    // requests against admin/host routes. Empty by default: those routes are
    // same-origin only. Does not affect /v1 and /anthropic/v1, which stay
    // open to any origin regardless of this setting.
    CORS_ALLOWED_ORIGINS: z.string().default(''),

    // Proxy trust
    TRUST_X_FORWARDED: boolish.default(false),
    TRUSTED_PROXY_CIDRS: z.string().default(''),

    // OpenTelemetry tracing. Off by default, and "off" is total: with
    // OTEL_TRACES_ENABLED unset no OpenTelemetry package is imported, no
    // provider is registered and no exporter connection exists. Where the spans
    // go is configured with the spec-standard OTEL_EXPORTER_OTLP_* /
    // OTEL_TRACES_SAMPLER* variables, which the SDK reads directly — only the
    // switch and the service name belong to this schema.
    OTEL_TRACES_ENABLED: boolish.default(false),
    OTEL_SERVICE_NAME: z.string().default('codex-orchestrator-api'),
    // Traffic census (observability/traffic-census.ts): one `traffic census`
    // log line per interval. 0 turns the line off; GET /admin/traffic still reads.
    TRAFFIC_CENSUS_INTERVAL_SECONDS: intish(900).pipe(z.number().int().min(0).max(86_400)),

    // Behavior toggles
    MCP_ALLOW_REQUEST_HOST_ORIGIN: boolish.default(false),
    INSECURE_GRACE_MINUTES: intish(60),
    // Schema convergence. On by default: the API applies every pending file in
    // db/migrations before it opens a listener. Turning it off does not turn
    // off the *check* — boot still fails when a migration is pending, because a
    // schema the code does not expect is worse than a refused start.
    RUN_MIGRATIONS_ON_BOOT: boolish.default(true),
    // Seconds to wait for the migration advisory lock when several API
    // instances boot at once. An index build on a populated table can take a
    // while, so this is deliberately generous; it still fits inside the api
    // container's 300 s start_period in docker-compose.yml.
    MIGRATIONS_LOCK_TIMEOUT: intish(120),
    // Escape hatch for a non-standard layout; empty means "next to the bundle".
    MIGRATIONS_DIR: z.string().optional(),

    // MCP operator-capability auth + filesystem tools.
    // When MCP_OPERATOR_TOKEN is set, requests presenting `Authorization:
    // Bearer <token>` matching it are granted operator capability (full tool
    // registry). All other authenticated callers stay at host capability.
    MCP_OPERATOR_TOKEN: z.string().optional(),
    // fs_* tools are only registered when MCP_FS_ROOT resolves to an existing
    // directory. Every path argument is confined to this root after symlink
    // resolution.
    MCP_FS_ROOT: z.string().optional(),
    // Off: MCP tool arguments that miss the advertised input schema in a way
    // the older validator let through are logged once (tool, field, keyword,
    // value type) and accepted. On: every advertised keyword refuses.
    MCP_SCHEMA_ENFORCE: boolish.default(false),
    MCP_FS_MAX_READ_BYTES: intish(1024 * 1024),
    MCP_FS_MAX_LIST_ENTRIES: intish(1000),
    MCP_FS_MAX_SEARCH_HITS: intish(200),

    // Default engines
    DEFAULT_HOST_ENGINES: z.string().default('codex'),

    // Quota cron
    CHATGPT_USAGE_CRON_INTERVAL: intish(900),
    CHATGPT_BASE_URL: z.string().default('https://chatgpt.com/backend-api'),
    CHATGPT_USAGE_TIMEOUT: z
      .union([z.string(), z.number(), z.undefined()])
      .transform((v) => {
        if (v === undefined || v === '') return 10;
        const n = typeof v === 'number' ? v : Number(v);
        return Number.isFinite(n) && n > 0 ? n : 10;
      }).prefault(''),

    INSTALLATION_ID: z.string().optional(),
    DATA_ROOT: z.string().optional(),

    // Android companion: public Firebase app identifiers and mounted server credential.
    COMPANION_FIREBASE_CONFIG_FILE: z.string().optional(),
    COMPANION_FIREBASE_PROJECT_ID: z.string().optional(),
    COMPANION_FIREBASE_APP_ID: z.string().optional(),
    COMPANION_FIREBASE_API_KEY: z.string().optional(),
    COMPANION_FIREBASE_SENDER_ID: z.string().optional(),
    COMPANION_FIREBASE_CREDENTIAL_FILE: z.string().optional(),
    // The speech-to-text service the app dictates to, sent in `/companion/v1/me.dictation_url`. HTTPS origin only.
    COMPANION_DICTATION_URL: z.preprocess(
      (v) => (typeof v === 'string' && !v.trim() ? undefined : v),
      z.string()
        .refine(v => canonicalConnectorOrigin(v) !== null, 'Dictation URL must be an HTTPS origin without credentials, path, query or fragment')
        .transform(v => canonicalConnectorOrigin(v)!)
        .optional(),
    ),

    // SMTP
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: intish(),
    SMTP_USERNAME: z.string().optional(),
    SMTP_PASSWORD: z.string().optional(),
    SMTP_FROM: z.string().optional(),
    SMTP_SECURE: boolish.default(false),
  })
  .superRefine((env, ctx) => {
    const activeKey = env.ENCRYPTION_ACTIVE_KEY ?? env.AUTH_ENCRYPTION_KEY;
    if (!activeKey) {
      ctx.addIssue({
        code: 'custom',
        path: ['ENCRYPTION_ACTIVE_KEY'],
        message:
          'Either ENCRYPTION_ACTIVE_KEY or AUTH_ENCRYPTION_KEY must be set (32 raw bytes, base64-encoded)',
      });
    }
    if (env.AUTH_RUNNER_URL && !env.AUTH_RUNNER_SHARED_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_RUNNER_SHARED_SECRET'],
        message: 'AUTH_RUNNER_SHARED_SECRET is required when AUTH_RUNNER_URL is set',
      });
    }
    if (env.ADMIN_WEBAUTHN_RP_ID && !env.ADMIN_WEBAUTHN_ORIGIN) {
      ctx.addIssue({
        code: 'custom',
        path: ['ADMIN_WEBAUTHN_ORIGIN'],
        message: 'ADMIN_WEBAUTHN_ORIGIN is required when ADMIN_WEBAUTHN_RP_ID is set',
      });
    }
  });

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

export function loadEnv(): Env {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const messages = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${messages}`);
  }
  cached = parsed.data;
  return cached;
}

export function resetEnvCache(): void {
  cached = undefined;
}
