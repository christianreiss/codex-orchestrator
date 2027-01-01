import { sql } from 'drizzle-orm';

import type { WorkflowPreparation } from '../services/workflows/contract.js';
/**
 * Drizzle schema mirror of the cumulative MySQL schema produced by the SQL
 * migrations under ./migrations/ (the baseline is ./baseline/schema.sql). Every
 * column, index, FK, and default matches the production schema 1:1 so this code
 * can read existing rows verbatim.
 *
 * Timestamps are stored as VARCHAR(100) ISO 8601 strings everywhere except:
 *   - hosts.insecure_enabled_until / insecure_grace_until (real DATETIME)
 * Booleans are TINYINT(1). SHA-256 digests are CHAR(64). Encrypted blobs use
 * the `*_enc` LONGTEXT convention and hold an `sbox:v1:…` envelope.
 */

import {
  mysqlTable,
  bigint,
  varchar,
  text,
  longtext,
  mediumtext,
  tinyint,
  char,
  int,
  double,
  datetime,
  json,
  varbinary,
  index,
  uniqueIndex,
  primaryKey,
} from 'drizzle-orm/mysql-core';

/** One durable observation accumulator per canonical provider account. */
export const quotaEmulationStates = mysqlTable('quota_emulation_states', {
  accountId: bigint('account_id', { mode: 'number', unsigned: true }).primaryKey(),
  engine: varchar('engine', { length: 16 }).notNull(),
  periodResetAt: varchar('period_reset_at', { length: 100 }).notNull(),
  observedAt: varchar('observed_at', { length: 100 }).notNull(),
  lastUsedPercent: double('last_used_percent').notNull(),
  startedAt: varchar('started_at', { length: 100 }),
  resetsAt: varchar('resets_at', { length: 100 }),
  windowHours: int('window_hours').notNull(),
  consumedPercent: double('consumed_percent').notNull().default(0),
  valid: tinyint('valid').notNull().default(1),
});

// ────────────────────────────────────────────────────────────────────────────
// hosts
// ────────────────────────────────────────────────────────────────────────────

export const hosts = mysqlTable(
  'hosts',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    fqdn: varchar('fqdn', { length: 255 }).notNull(),
    apiKey: char('api_key', { length: 64 }).notNull(),
    apiKeyHash: char('api_key_hash', { length: 64 }),
    apiKeyEnc: longtext('api_key_enc'),
    status: varchar('status', { length: 32 }).notNull().default('active'),
    secure: tinyint('secure').notNull().default(1),
    allowRoamingIps: tinyint('allow_roaming_ips').notNull().default(0),
    reverseDnsMode: tinyint('reverse_dns_mode'),
    lastContactAt: varchar('last_contact_at', { length: 100 }),
    transportPruneGuard: varchar('transport_prune_guard', { length: 100 }),
    lastRefresh: varchar('last_refresh', { length: 100 }),
    authDigest: varchar('auth_digest', { length: 128 }),
    ip4: varchar('ip4', { length: 64 }),
    ip6: varchar('ip6', { length: 64 }),
    clientVersion: varchar('client_version', { length: 64 }),
    clientVersionOverride: varchar('client_version_override', { length: 64 }),
    wrapperVersion: varchar('wrapper_version', { length: 64 }),
    agentsDocumentIdOverride: bigint('agents_document_id_override', { mode: 'number', unsigned: true }),
    /** Optional operator-authored instructions appended to this host's served AGENTS/CLAUDE.md (migration 0126). */
    agentsExtra: text('agents_extra'),
    /** Optional secret allowlist (migration 0183): exact slugs or `prefix*`; NULL = unrestricted, [] = none. See services/secret-scope.ts. */
    secretScope: json('secret_scope'),
    apiCalls: bigint('api_calls', { mode: 'number', unsigned: true }).notNull().default(0),
    insecureEnabledUntil: datetime('insecure_enabled_until'),
    insecureGraceUntil: datetime('insecure_grace_until'),
    insecureWindowMinutes: int('insecure_window_minutes'),
    insecureSessionRenewalBlocked: tinyint('insecure_session_renewal_blocked').notNull().default(0),
    curlInsecure: tinyint('curl_insecure').notNull().default(0),
    /** Retired (migration 0233): no longer read or written; dropped one release later. */
    browserosMcpEnabled: tinyint('browseros_mcp_enabled').notNull().default(0),
    /** Whether agents on this host may use the built-in browser (migration 0233). */
    browserAccess: tinyint('browser_access').notNull().default(1),
    expiresAt: varchar('expires_at', { length: 100 }),
    vip: tinyint('vip').notNull().default(0),
    lanePreference: varchar('lane_preference', { length: 16 }),
    modelOverride: varchar('model_override', { length: 128 }),
    reasoningEffortOverride: varchar('reasoning_effort_override', { length: 32 }),
    autoUpdateOverride: tinyint('auto_update_override'),
    /** Own launch-picker choice (migration 0229); NULL follows the fleet `launch_picker_enabled`. */
    launchPickerOverride: tinyint('launch_picker_override'),
    lastCronCheck: varchar('last_cron_check', { length: 100 }),
    engines: varchar('engines', { length: 32 }).notNull().default('codex'),
    claudeClientVersion: varchar('claude_client_version', { length: 64 }),
    claudeClientVersionOverride: varchar('claude_client_version_override', { length: 64 }),
    claudeWrapperVersion: varchar('claude_wrapper_version', { length: 64 }),
    claudeAuthDigest: varchar('claude_auth_digest', { length: 128 }),
    claudeModelOverride: varchar('claude_model_override', { length: 128 }),
    claudeReasoningEffortOverride: varchar('claude_reasoning_effort_override', { length: 32 }),
    claudeLastRefresh: varchar('claude_last_refresh', { length: 100 }),
    grokClientVersion: varchar('grok_client_version', { length: 64 }),
    kimiClientVersion: varchar('kimi_client_version', { length: 64 }),
    grokClientVersionOverride: varchar('grok_client_version_override', { length: 64 }),
    kimiClientVersionOverride: varchar('kimi_client_version_override', { length: 64 }),
    grokWrapperVersion: varchar('grok_wrapper_version', { length: 64 }),
    kimiWrapperVersion: varchar('kimi_wrapper_version', { length: 64 }),
    grokAuthDigest: varchar('grok_auth_digest', { length: 128 }),
    kimiAuthDigest: varchar('kimi_auth_digest', { length: 128 }),
    grokModelOverride: varchar('grok_model_override', { length: 128 }),
    kimiModelOverride: varchar('kimi_model_override', { length: 128 }),
    grokReasoningEffortOverride: varchar('grok_reasoning_effort_override', { length: 32 }),
    kimiReasoningEffortOverride: varchar('kimi_reasoning_effort_override', { length: 32 }),
    grokLastRefresh: varchar('grok_last_refresh', { length: 100 }),
    kimiLastRefresh: varchar('kimi_last_refresh', { length: 100 }),
    configVersion: bigint('config_version', { mode: 'number', unsigned: true }).notNull().default(0),
    /** Receives a staged cxx rollout before every wave (services/wrapper-rollout.ts). */
    wrapperCanary: tinyint('wrapper_canary').notNull().default(0),
    /** Server-owned host that is never shown or counted ('advisor'; migration 0077). */
    internalRole: varchar('internal_role', { length: 24 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    fqdnUnique: uniqueIndex('fqdn').on(t.fqdn),
    apiKeyUnique: uniqueIndex('api_key').on(t.apiKey),
    apiKeyHashUnique: uniqueIndex('api_key_hash').on(t.apiKeyHash),
    updatedAtIdx: index('idx_hosts_updated_at').on(t.updatedAt),
    lastContactIdx: index('idx_hosts_last_contact').on(t.lastContactAt),
    expiresAtIdx: index('idx_hosts_expires_at').on(t.expiresAt),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// host_auth_digests
// ────────────────────────────────────────────────────────────────────────────

export const hostAuthDigests = mysqlTable(
  'host_auth_digests',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
    digest: varchar('digest', { length: 128 }).notNull(),
    lastSeen: varchar('last_seen', { length: 100 }).notNull(),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    engine: varchar('engine', { length: 16 }).notNull().default('codex'),
  },
  (t) => ({
    uniqueHostDigest: uniqueIndex('unique_host_digest').on(t.hostId, t.engine, t.digest),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// host_users
// ────────────────────────────────────────────────────────────────────────────

export const hostUsers = mysqlTable(
  'host_users',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
    username: varchar('username', { length: 255 }).notNull(),
    hostname: varchar('hostname', { length: 255 }),
    firstSeen: varchar('first_seen', { length: 100 }).notNull(),
    lastSeen: varchar('last_seen', { length: 100 }).notNull(),
  },
  (t) => ({
    uniqHostUser: uniqueIndex('uniq_host_user').on(t.hostId, t.username),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// auth_payloads / auth_entries / host_auth_states
// ────────────────────────────────────────────────────────────────────────────

export const authPayloads = mysqlTable(
  'auth_payloads',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    accountId: bigint('account_id', { mode: 'number', unsigned: true }),
    lastRefresh: varchar('last_refresh', { length: 100 }).notNull(),
    sha256: char('sha256', { length: 64 }).notNull(),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    body: longtext('body'),
    verificationState: varchar('verification_state', { length: 16 }).notNull().default('pending'),
    verificationCheckedAt: varchar('verification_checked_at', { length: 100 }),
    verificationReason: varchar('verification_reason', { length: 500 }),
    engine: varchar('engine', { length: 16 }).notNull().default('codex'),
    generation: bigint('generation', { mode: 'number', unsigned: true }),
    sourceKind: varchar('source_kind', { length: 32 }).notNull().default('legacy'),
    parentPayloadId: bigint('parent_payload_id', { mode: 'number', unsigned: true }),
    credentialKind: varchar('credential_kind', { length: 32 }),
    fingerprintKid: varchar('fingerprint_kid', { length: 191 }),
    accessFingerprint: char('access_fingerprint', { length: 64 }),
    refreshFingerprint: char('refresh_fingerprint', { length: 64 }),
    pairFingerprint: char('pair_fingerprint', { length: 64 }),
    credentialIssuedAt: varchar('credential_issued_at', { length: 100 }),
    accessExpiresAt: varchar('access_expires_at', { length: 100 }),
    refreshExpiresAt: varchar('refresh_expires_at', { length: 100 }),
    supersededAt: varchar('superseded_at', { length: 100 }),
    purgeAfter: varchar('purge_after', { length: 100 }),
  },
  (t) => ({
    lastRefreshIdx: index('idx_auth_payloads_last_refresh').on(t.lastRefresh),
    createdAtIdx: index('idx_auth_payloads_created_at').on(t.createdAt),
    verificationStateIdx: index('idx_auth_payloads_verification_state').on(t.verificationState, t.createdAt),
    generationIdx: uniqueIndex('uq_auth_payloads_engine_generation').on(t.engine, t.accountId, t.generation),
    pairFingerprintIdx: index('idx_auth_payloads_pair_fingerprint').on(t.engine, t.pairFingerprint),
    purgeAfterIdx: index('idx_auth_payloads_purge_after').on(t.purgeAfter),
  }),
);

// One independently synchronized credential lineage per provider account.
export const providerAccounts = mysqlTable(
  'provider_accounts',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    engine: varchar('engine', { length: 16 }).notNull(),
    label: varchar('label', { length: 191 }).notNull(),
    identityKey: varchar('identity_key', { length: 191 }),
    /** The provider's e-mail for this login (Claude/Kimi profile), shown beside a custom label. */
    providerEmail: varchar('provider_email', { length: 254 }),
    mergedIntoAccountId: bigint('merged_into_account_id', { mode: 'number', unsigned: true }),
    state: varchar('state', { length: 16 }).notNull().default('enabled'),
    payloadId: bigint('payload_id', { mode: 'number', unsigned: true }),
    generation: bigint('generation', { mode: 'number', unsigned: true }),
    lastSelectedAt: varchar('last_selected_at', { length: 100 }),
    /**
     * Quota reserve (0-50 %, migration 0178): the share of the subscription the
     * fleet leaves for the operator's own use (web chat). Added to the pool
     * score (`reservedScore`), so the fleet hands over that much earlier.
     */
    reservePercent: tinyint('reserve_percent', { unsigned: true }).notNull().default(0),
    /**
     * Claude only (migration 0231): the operator marked the account's
     * organization as verified in Anthropic's Cyber Verification Program, so it
     * may serve `claude-mythos-*` (services/model-entitlements.ts).
     */
    cvpVerified: tinyint('cvp_verified').notNull().default(0),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({ identityIdx: uniqueIndex('uq_provider_account_identity').on(t.engine, t.identityKey) }),
);

export const providerAccountSessions = mysqlTable(
  'provider_account_sessions',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
    engine: varchar('engine', { length: 16 }).notNull(),
    scopeId: varchar('scope_id', { length: 64 }).notNull(),
    accountId: bigint('account_id', { mode: 'number', unsigned: true }).notNull(),
    ownershipMode: varchar('ownership_mode', { length: 16 }).$type<'timed' | 'connection'>().notNull().default('timed'),
    expiresAt: varchar('expires_at', { length: 100 }).notNull(),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    // Scope-wide (all leases of host/engine/scope carry the same values).
    bindingGeneration: int('binding_generation', { unsigned: true }).notNull().default(1),
    desiredAccountId: bigint('desired_account_id', { mode: 'number', unsigned: true }),
    desiredReason: varchar('desired_reason', { length: 16 }),
    desiredAt: varchar('desired_at', { length: 100 }),
    boundAt: varchar('bound_at', { length: 100 }),
    // The desired_reason of the switch that set bound_at (null: bound at
    // launch). An account drain never pulls a scope an operator, host or
    // agent moved after the drain began (services/account-policy.ts).
    boundReason: varchar('bound_reason', { length: 16 }),
    // Pause rounds (services/account-switch/pause.ts). pauseCapable is this
    // lease's own; round, deadline and readyAt are scope-wide; state and
    // reportedAt are what this lease reported for the round.
    pauseCapable: tinyint('pause_capable').notNull().default(0),
    pauseRound: varchar('pause_round', { length: 36 }),
    pauseDeadline: varchar('pause_deadline', { length: 100 }),
    pauseState: varchar('pause_state', { length: 16 }).$type<'requested' | 'paused' | 'running'>(),
    pauseReportedAt: varchar('pause_reported_at', { length: 100 }),
    pauseReadyAt: varchar('pause_ready_at', { length: 100 }),
    // What this lease's launch can do on a switch (migration 0155): a
    // comma-separated subset of `live`, `restart`; NULL: it cannot switch.
    switchModes: varchar('switch_modes', { length: 32 }),
    // Native adoption (migration 0164): the binding generation this lease's
    // launch reported as adopted by its CLI (`POST /auth/sessions/adopted`).
    adoptedGeneration: int('adopted_generation', { unsigned: true }),
    adoptedAt: varchar('adopted_at', { length: 100 }),
    // Scope-wide: the account bound before the last switch (rollback).
    previousAccountId: bigint('previous_account_id', { mode: 'number', unsigned: true }),
    // This lease's own (migration 0231): the model its launch last reported
    // (`POST /auth/sessions`, heartbeat). A scope with a Mythos lease only
    // moves to a CVP-verified account (services/model-entitlements.ts).
    model: varchar('model', { length: 128 }),
  },
  (t) => ({
    accountIdx: index('idx_account_session_active').on(t.accountId, t.expiresAt),
    scopeIdx: index('idx_account_session_scope').on(t.hostId, t.engine, t.scopeId),
  }),
);

/** Durable fencing survives owner-process or advisory-lock loss. Tokens remain encrypted. */
export const grokAuthRefreshState = mysqlTable('grok_auth_refresh_state', {
  accountId: bigint('account_id', { mode: 'number', unsigned: true }).primaryKey(),
  state: varchar('state', { length: 24 }).notNull().default('idle'),
  attemptId: varchar('attempt_id', { length: 64 }),
  basePayloadId: bigint('base_payload_id', { mode: 'number', unsigned: true }),
  baseGeneration: bigint('base_generation', { mode: 'number', unsigned: true }),
  pendingPayloadId: bigint('pending_payload_id', { mode: 'number', unsigned: true }),
  responseEnc: longtext('response_enc'),
  nextAttemptAt: varchar('next_attempt_at', { length: 100 }),
  errorCode: varchar('error_code', { length: 100 }),
  startedAt: varchar('started_at', { length: 100 }),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
});

export const kimiAuthRefreshState = mysqlTable('kimi_auth_refresh_state', {
  accountId: bigint('account_id', { mode: 'number', unsigned: true }).primaryKey(),
  state: varchar('state', { length: 24 }).notNull().default('idle'),
  attemptId: varchar('attempt_id', { length: 64 }),
  basePayloadId: bigint('base_payload_id', { mode: 'number', unsigned: true }),
  baseGeneration: bigint('base_generation', { mode: 'number', unsigned: true }),
  pendingPayloadId: bigint('pending_payload_id', { mode: 'number', unsigned: true }),
  responseEnc: longtext('response_enc'),
  nextAttemptAt: varchar('next_attempt_at', { length: 100 }),
  errorCode: varchar('error_code', { length: 100 }),
  startedAt: varchar('started_at', { length: 100 }),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
});

export const authCanonicalHeads = mysqlTable('auth_canonical_heads', {
  engine: varchar('engine', { length: 16 }).primaryKey(),
  payloadId: bigint('payload_id', { mode: 'number', unsigned: true }).notNull(),
  generation: bigint('generation', { mode: 'number', unsigned: true }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
});

export const authEntries = mysqlTable(
  'auth_entries',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    payloadId: bigint('payload_id', { mode: 'number', unsigned: true }).notNull(),
    target: varchar('target', { length: 255 }).notNull(),
    token: text('token').notNull(),
    tokenType: varchar('token_type', { length: 32 }).default('bearer'),
    organization: varchar('organization', { length: 255 }),
    project: varchar('project', { length: 255 }),
    apiBase: varchar('api_base', { length: 255 }),
    meta: json('meta'),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
  },
  (t) => ({
    uniqEntryTarget: uniqueIndex('uniq_entry_target').on(t.payloadId, t.target),
  }),
);

export const hostAuthStates = mysqlTable(
  'host_auth_states',
  {
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
    payloadId: bigint('payload_id', { mode: 'number', unsigned: true }).notNull(),
    seenDigest: char('seen_digest', { length: 64 }).notNull(),
    seenAt: varchar('seen_at', { length: 100 }).notNull(),
    engine: varchar('engine', { length: 16 }).notNull().default('codex'),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.hostId, t.engine] }),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// install_tokens / auth_seed_tokens
// ────────────────────────────────────────────────────────────────────────────

export const installTokens = mysqlTable(
  'install_tokens',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    token: char('token', { length: 64 }).notNull(),
    tokenEnc: longtext('token_enc'),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
    fqdn: varchar('fqdn', { length: 255 }).notNull(),
    apiKey: char('api_key', { length: 64 }).notNull(),
    apiKeyEnc: longtext('api_key_enc'),
    baseUrl: varchar('base_url', { length: 255 }),
    expiresAt: varchar('expires_at', { length: 100 }).notNull(),
    usedAt: varchar('used_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    engine: varchar('engine', { length: 16 }).notNull().default('codex'),
  },
  (t) => ({
    tokenUnique: uniqueIndex('token').on(t.token),
    hostIdx: index('idx_install_tokens_host').on(t.hostId),
    expiresIdx: index('idx_install_tokens_expires_at').on(t.expiresAt),
  }),
);

export const hostSpawns = mysqlTable('host_spawns', {
  id: char('id', { length: 36 }).primaryKey(),
  sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }).notNull(),
  targetHostId: bigint('target_host_id', { mode: 'number', unsigned: true }).notNull().references(() => hosts.id, { onDelete: 'cascade' }),
  clientMessageId: char('client_message_id', { length: 36 }).notNull(),
  requestHash: char('request_hash', { length: 64 }).notNull(),
  request: json('request').$type<import('zod').z.infer<typeof import('../services/host-spawn.js').hostSpawnSchema>>().notNull(),
  installerEnc: longtext('installer_enc').notNull(),
  installerRevision: int('installer_revision').notNull().default(0),
  renewalReceipts: json('renewal_receipts').$type<Record<string, string>>().notNull(),
  renewalClientMessageId: char('renewal_client_message_id', { length: 36 }),
  setupCompletedAt: varchar('setup_completed_at', { length: 100 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => ({ client: uniqueIndex('uq_host_spawn_client').on(t.sourceHostId, t.clientMessageId),
  target: uniqueIndex('uq_host_spawn_target').on(t.targetHostId) }));

export const authSeedTokens = mysqlTable(
  'auth_seed_tokens',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    accountId: bigint('account_id', { mode: 'number', unsigned: true }),
    token: char('token', { length: 64 }).notNull(),
    tokenEnc: longtext('token_enc'),
    baseUrl: varchar('base_url', { length: 255 }),
    engine: varchar('engine', { length: 16 }).notNull().default('codex'),
    expiresAt: varchar('expires_at', { length: 100 }).notNull(),
    usedAt: varchar('used_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
  },
  (t) => ({
    tokenUnique: uniqueIndex('token').on(t.token),
    expiresIdx: index('idx_auth_seed_tokens_expires_at').on(t.expiresAt),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// skills
// ────────────────────────────────────────────────────────────────────────────

export const skills = mysqlTable(
  'skills',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    slug: varchar('slug', { length: 255 }).notNull(),
    sha256: char('sha256', { length: 64 }).notNull(),
    displayName: varchar('display_name', { length: 255 }),
    description: text('description'),
    manifest: longtext('manifest').notNull(),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    sourceType: varchar('source_type', { length: 64 }),
    sourceRepository: varchar('source_repository', { length: 512 }),
    sourcePath: varchar('source_path', { length: 512 }),
    sourceRevision: char('source_revision', { length: 40 }),
    sourceLicense: varchar('source_license', { length: 64 }),
    bundleSha256: char('bundle_sha256', { length: 64 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
    deletedAt: varchar('deleted_at', { length: 100 }),
    engine: varchar('engine', { length: 16 }),
  },
  (t) => ({
    slugUnique: uniqueIndex('slug').on(t.slug),
    updatedAtIdx: index('idx_skills_updated_at').on(t.updatedAt),
    engineIdx: index('idx_skills_engine').on(t.engine),
  }),
);

// Auxiliary files belonging to a skill bundle. An external source, or an
// authored skill stored with MCP `skill_store` `files`, may attach
// references/scripts/assets while the parent `skills.manifest` remains the
// canonical SKILL.md body.
export const skillFiles = mysqlTable(
  'skill_files',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    skillId: bigint('skill_id', { mode: 'number', unsigned: true }).notNull(),
    path: varchar('path', { length: 512 }).notNull(),
    sha256: char('sha256', { length: 64 }).notNull(),
    content: longtext('content').notNull(),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    skillPathUnique: uniqueIndex('uq_skill_files_skill_path').on(t.skillId, t.path),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// secrets — fleet credential store (MCP-delivered, never written to disk)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Working credentials agents use once they are running: GitHub PATs, database
 * passwords, Bookstack/Checkmk tokens, SSH keys, third-party API keys for MCP
 * servers and services. Distinct from engine-boot auth (`auth_payloads`,
 * `openai_api_keys`) by lifecycle, consumer, and blast radius, and never merged
 * with it.
 *
 * `valueEnc` is the only copy of the value and always holds an `sbox:v1:`
 * envelope. Nothing outside SecretsService's two decrypting methods may select
 * it — every other read there enumerates its columns for exactly that reason,
 * because a bare `select()` returns the whole row.
 *
 * `engine` is nullable and null means every engine, matching `skills.engine`.
 */
export const secrets = mysqlTable(
  'secrets',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    slug: varchar('slug', { length: 96 }).notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    description: text('description'),
    valueEnc: longtext('value_enc').notNull(),
    /**
     * Which host created this over MCP, and therefore the only host allowed to
     * rotate or delete it through `secret_store` / `secret_delete`. NULL means
     * an operator created it through the admin API; those are read-only to every
     * host, so a shared infrastructure credential cannot be overwritten by
     * whichever agent guesses its slug. Admin CRUD ignores this entirely.
     */
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    /** Provenance only; working secrets are shared across all engines. */
    sourceEngine: varchar('source_engine', { length: 16 }),
    tags: json('tags'),
    tagsText: text('tags_text'),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
    lastRotatedAt: varchar('last_rotated_at', { length: 100 }),
    deletedAt: varchar('deleted_at', { length: 100 }),
  },
  (t) => ({
    slugUnique: uniqueIndex('uniq_secrets_slug').on(t.slug),
    updatedAtIdx: index('idx_secrets_updated_at').on(t.updatedAt),
    deletedAtIdx: index('idx_secrets_deleted_at').on(t.deletedAt),
    sourceHostIdx: index('idx_secrets_source_host').on(t.sourceHostId),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// claude_artifacts — Claude-Code-native fleet collections (subagents,
// slash-commands, output-styles). One table discriminated by `kind`; shares the
// skills lifecycle (slug+sha256 dedup, soft-delete, If-None-Match retrieve).
// `body` is the canonical hashed content (full markdown incl. YAML frontmatter).
// ────────────────────────────────────────────────────────────────────────────

export const claudeArtifacts = mysqlTable(
  'claude_artifacts',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    kind: varchar('kind', { length: 32 }).notNull(), // 'subagent' | 'command' | 'output-style'
    slug: varchar('slug', { length: 255 }).notNull(),
    sha256: char('sha256', { length: 64 }).notNull(),
    displayName: varchar('display_name', { length: 255 }),
    description: text('description'),
    model: varchar('model', { length: 128 }), // per-artifact model, baked into body frontmatter at store time
    frontmatter: json('frontmatter'), // parsed frontmatter so the admin UI renders structured editors
    body: longtext('body').notNull(),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
    deletedAt: varchar('deleted_at', { length: 100 }),
    engine: varchar('engine', { length: 16 }), // nullable; null == all engines (matches skills)
  },
  (t) => ({
    kindSlugUnique: uniqueIndex('uq_claude_artifacts_kind_slug').on(t.kind, t.slug),
    updatedAtIdx: index('idx_claude_artifacts_updated_at').on(t.updatedAt),
    engineIdx: index('idx_claude_artifacts_engine').on(t.engine),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// agents_documents / agents_document_state
// ────────────────────────────────────────────────────────────────────────────

export const agentsDocuments = mysqlTable(
  'agents_documents',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    sha256: char('sha256', { length: 64 }).notNull(),
    body: longtext('body').notNull(),
    builderState: json('builder_state').$type<Record<string, unknown> | null>(),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
    engine: varchar('engine', { length: 16 }).notNull().default('codex'),
  },
  (t) => ({
    updatedAtIdx: index('idx_agents_documents_updated_at').on(t.updatedAt),
    engineIdx: index('idx_agents_documents_engine').on(t.engine),
  }),
);

export const agentsDocumentState = mysqlTable(
  'agents_document_state',
  {
    id: tinyint('id').notNull().primaryKey(),
    mode: varchar('mode', { length: 16 }).notNull(),
    activeDocumentId: bigint('active_document_id', { mode: 'number', unsigned: true }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
    engine: varchar('engine', { length: 16 }).notNull().default('codex'),
  },
  (t) => ({
    updatedAtIdx: index('idx_agents_document_state_updated_at').on(t.updatedAt),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// agent_policy_profiles / agent_policy_profile_assignments
// ────────────────────────────────────────────────────────────────────────────

/**
 * Named security postures. A profile is a level vector, NOT a document: the
 * canonical prose stays one fleet document so a wording fix reaches every
 * profile, while posture varies per host.
 *
 * `levels` is JSON rather than nine columns because the axis set is owned by
 * `agent-security-levels.ts` and normalized on read — adding an axis must not
 * cost a migration.
 */
export const agentPolicyProfiles = mysqlTable(
  'agent_policy_profiles',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    name: varchar('name', { length: 120 }).notNull(),
    description: varchar('description', { length: 500 }),
    levels: json('levels').$type<Record<string, number>>().notNull(),
    isDefault: tinyint('is_default').notNull().default(0),
    revision: int('revision', { unsigned: true }).notNull().default(1),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    nameUnique: uniqueIndex('uniq_agent_policy_profiles_name').on(t.name),
    isDefaultIdx: index('idx_agent_policy_profiles_is_default').on(t.isDefault),
  }),
);

/**
 * Which profile a host is served at. A separate table rather than a `hosts`
 * column: the fleet is mid-refactor retiring per-host capability booleans from
 * that table, so this stays out of the contended definition and out of its
 * hardcoded column-order assertions. One row per host, so `host_id` is the key.
 */
export const agentPolicyProfileAssignments = mysqlTable(
  'agent_policy_profile_assignments',
  {
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).primaryKey(),
    profileId: bigint('profile_id', { mode: 'number', unsigned: true }).notNull(),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    profileIdx: index('idx_agent_policy_profile_assignments_profile').on(t.profileId),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// client_config_documents
// ────────────────────────────────────────────────────────────────────────────

export const clientConfigDocuments = mysqlTable(
  'client_config_documents',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    sha256: char('sha256', { length: 64 }).notNull(),
    body: longtext('body').notNull(),
    settings: json('settings'),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
    engine: varchar('engine', { length: 16 }).notNull().default('codex'),
  },
  (t) => ({
    updatedAtIdx: index('idx_client_config_documents_updated_at').on(t.updatedAt),
    engineIdx: index('idx_client_config_engine').on(t.engine),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// mcp_memories
// ────────────────────────────────────────────────────────────────────────────

export const mcpMemories = mysqlTable(
  'mcp_memories',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
    memoryKey: varchar('memory_key', { length: 128 }).notNull(),
    content: longtext('content').notNull(),
    metadata: json('metadata'),
    tags: json('tags'),
    tagsText: text('tags_text'),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
    deletedAt: varchar('deleted_at', { length: 100 }),
    summary: text('summary'),
    engine: varchar('engine', { length: 16 }),
  },
  (t) => ({
    uniqHostKey: uniqueIndex('uniq_memories_host_key').on(t.hostId, t.memoryKey),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// coord_projects + children
// ────────────────────────────────────────────────────────────────────────────

export const coordProjects = mysqlTable(
  'coord_projects',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    slug: varchar('slug', { length: 255 }).notNull(),
    aboutJson: json('about_json'),
    rosterMarkdown: longtext('roster_markdown'),
    latestEventSeq: bigint('latest_event_seq', { mode: 'number', unsigned: true }).notNull().default(0),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
    archivedAt: varchar('archived_at', { length: 100 }),
  },
  (t) => ({
    slugUnique: uniqueIndex('slug').on(t.slug),
    updatedAtIdx: index('idx_coord_projects_updated_at').on(t.updatedAt),
    archivedAtIdx: index('idx_coord_projects_archived_at').on(t.archivedAt),
  }),
);

export const coordProjectNotes = mysqlTable(
  'coord_project_notes',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    header: varchar('header', { length: 255 }).notNull(),
    body: longtext('body').notNull(),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    projectIdx: index('idx_coord_project_notes_project').on(t.projectId),
    updatedAtIdx: index('idx_coord_project_notes_updated_at').on(t.updatedAt),
  }),
);

export const coordProjectTodos = mysqlTable(
  'coord_project_todos',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    title: varchar('title', { length: 255 }).notNull(),
    detail: longtext('detail').notNull(),
    done: tinyint('done').notNull().default(0),
    doneAt: varchar('done_at', { length: 100 }),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    projectIdx: index('idx_coord_project_todos_project').on(t.projectId),
    updatedAtIdx: index('idx_coord_project_todos_updated_at').on(t.updatedAt),
    doneIdx: index('idx_coord_project_todos_done').on(t.done),
  }),
);

export const coordProjectFiles = mysqlTable(
  'coord_project_files',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    storedName: varchar('stored_name', { length: 255 }).notNull(),
    description: text('description'),
    content: longtext('content').notNull(),
    // What `content` actually holds: 'utf8' (the body is the text) or 'base64'
    // (the body encodes bytes, and the sha256 and size below describe the
    // DECODED bytes, not this column's length). See migration 0031.
    contentEncoding: varchar('content_encoding', { length: 16 }).notNull().default('utf8'),
    contentSha256: char('content_sha256', { length: 64 }).notNull(),
    mimeType: varchar('mime_type', { length: 255 }),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    uniqName: uniqueIndex('uniq_coord_project_file_name').on(t.projectId, t.storedName),
    updatedAtIdx: index('idx_coord_project_files_updated_at').on(t.updatedAt),
  }),
);

export const coordProjectFeedback = mysqlTable(
  'coord_project_feedback',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    type: varchar('type', { length: 32 }).notNull(),
    title: varchar('title', { length: 255 }).notNull(),
    body: longtext('body').notNull(),
    status: varchar('status', { length: 32 }).notNull().default('open'),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    projectIdx: index('idx_coord_project_feedback_project').on(t.projectId),
    updatedAtIdx: index('idx_coord_project_feedback_updated_at').on(t.updatedAt),
  }),
);

/**
 * Durable memories bound to a project (cross-host), as opposed to `mcp_memories`
 * which is keyed on (host_id, memory_key) and therefore host-local.
 *
 * The FKs live in `migrations/0003_add_coord_project_memories.sql`, the source
 * of truth for this table's DDL; this mirror declares none for coord_project_*.
 */
export const coordProjectMemories = mysqlTable(
  'coord_project_memories',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    memoryKey: varchar('memory_key', { length: 128 }).notNull(),
    content: longtext('content').notNull(),
    metadata: json('metadata'),
    tags: json('tags'),
    tagsText: text('tags_text'),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    uniqKey: uniqueIndex('uniq_coord_project_memory_key').on(t.projectId, t.memoryKey),
    updatedAtIdx: index('idx_coord_project_memories_updated_at').on(t.updatedAt),
  }),
);

/**
 * Per-project changelog: agent-written "what changed and why" entries,
 * optionally tied to a board card (`card_id`, not enforced: a deleted card
 * leaves a dangling id the UI renders as "card removed"). Every mutation also
 * writes a `coord_project_events` row with the full entry state, which is the
 * edit history. The project FK lives in
 * `migrations/0149_add_coord_project_changelog.sql`.
 */
export const coordProjectChangelog = mysqlTable(
  'coord_project_changelog',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    cardId: varchar('card_id', { length: 64 }),
    kind: varchar('kind', { length: 32 }).notNull().default('change'),
    title: varchar('title', { length: 300 }).notNull(),
    body: mediumtext('body').notNull(),
    tags: json('tags'),
    tagsText: text('tags_text'),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    projectIdx: index('idx_coord_project_changelog_project').on(t.projectId, t.createdAt),
    cardIdx: index('idx_coord_project_changelog_card').on(t.cardId),
  }),
);

export const coordProjectEvents = mysqlTable(
  'coord_project_events',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    seq: bigint('seq', { mode: 'number', unsigned: true }).notNull(),
    eventType: varchar('event_type', { length: 64 }).notNull(),
    action: varchar('action', { length: 64 }).notNull(),
    entityType: varchar('entity_type', { length: 64 }),
    entityId: varchar('entity_id', { length: 64 }),
    payloadJson: json('payload_json'),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    // Board events (migration 0201): the acting principal, the card and the card
    // revision the event produced. NULL on every other event.
    actorId: varchar('actor_id', { length: 191 }),
    cardId: char('card_id', { length: 36 }),
    cardRevision: int('card_revision', { unsigned: true }),
  },
  (t) => ({
    uniqSeq: uniqueIndex('uniq_coord_project_event_seq').on(t.projectId, t.seq),
    createdAtIdx: index('idx_coord_project_events_created_at').on(t.createdAt),
    cardIdx: index('idx_coord_project_events_card').on(t.cardId, t.id),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// coord_project_boards + children (the project board)
// ────────────────────────────────────────────────────────────────────────────

/**
 * The Kanban board over a project's cards. See
 * `migrations/0026_add_project_board.sql`, which is the source of truth for
 * this table's DDL and carries the reasoning.
 *
 * `next_card_number` allocates the per-project card number inside the same owner
 * command that takes the event seq, so it can neither skip nor collide.
 */
export const coordProjectBoards = mysqlTable(
  'coord_project_boards',
  {
    id: char('id', { length: 36 }).primaryKey(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    slug: varchar('slug', { length: 64 }).notNull().default('default'),
    title: varchar('title', { length: 255 }).notNull(),
    nextCardNumber: bigint('next_card_number', { mode: 'number', unsigned: true }).notNull().default(1),
    // Unused since timed claims ended; migration 0026's seed names it, and every
    // migration must stay re-appliable.
    claimTtlSeconds: int('claim_ttl_seconds', { unsigned: true }),
    archivedAt: varchar('archived_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    slugUnique: uniqueIndex('uq_coord_project_boards_slug').on(t.projectId, t.slug),
    projectIdx: index('idx_coord_project_boards_project').on(t.projectId, t.archivedAt),
  }),
);

/**
 * One column (lane) of a board. `allowedRoles` and `wipLimit` are ADVISORY: a
 * move that violates either still happens and carries an advisory instead. NULL
 * `allowedRoles` means any role, which is how intake/terminal/blocked stay open.
 *
 * `defaultNextColumnId` is what lets `project_card_release` advance a card
 * without the agent naming a destination; NULL ends the chain.
 */
export const coordProjectBoardColumns = mysqlTable(
  'coord_project_board_columns',
  {
    id: char('id', { length: 36 }).primaryKey(),
    boardId: char('board_id', { length: 36 }).notNull(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    columnKey: varchar('column_key', { length: 64 }).notNull(),
    title: varchar('title', { length: 255 }).notNull(),
    position: int('position', { unsigned: true }).notNull(),
    wipLimit: int('wip_limit', { unsigned: true }),
    allowedRoles: json('allowed_roles'),
    defaultNextColumnId: char('default_next_column_id', { length: 36 }),
    isIntake: tinyint('is_intake').notNull().default(0),
    isTerminal: tinyint('is_terminal').notNull().default(0),
    isBlocked: tinyint('is_blocked').notNull().default(0),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    keyUnique: uniqueIndex('uq_coord_project_board_columns_key').on(t.boardId, t.columnKey),
    orderIdx: index('idx_coord_project_board_columns_order').on(t.boardId, t.position),
  }),
);

/**
 * A card AND, when claimed, the claim itself — there is deliberately no
 * separate lease table, mirroring `git_merge_requests`. A live claim is this row
 * with `claimedAt` set and `claimReleasedAt` NULL.
 *
 * `cardNumber` matches `coordProjectTodos.id`'s width because the 0026 backfill
 * reuses todo ids as card numbers, so the `project_todo_*` shim keeps resolving
 * the same integer to the same work item.
 *
 * `claimedAgentBusAddressId` is enrichment, never a requirement: with Agent
 * Messaging off it stays NULL.
 */
export const coordProjectCards = mysqlTable(
  'coord_project_cards',
  {
    id: char('id', { length: 36 }).primaryKey(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    boardId: char('board_id', { length: 36 }).notNull(),
    columnId: char('column_id', { length: 36 }).notNull(),
    cardNumber: bigint('card_number', { mode: 'number', unsigned: true }).notNull(),
    title: varchar('title', { length: 255 }).notNull(),
    detail: longtext('detail').notNull(),
    labels: json('labels'),
    priority: int('priority').notNull().default(0),
    blockedReason: varchar('blocked_reason', { length: 500 }),
    // The todo a card was backfilled from (migration 0026). Nothing reads it, but
    // 0026's backfill names it, and every migration must stay re-appliable.
    sourceTodoId: bigint('source_todo_id', { mode: 'number', unsigned: true }),
    // When the work is due, as an RFC3339 instant. See migration 0032.
    dueAt: varchar('due_at', { length: 100 }),
    createdByHostId: bigint('created_by_host_id', { mode: 'number', unsigned: true }),
    claimRole: varchar('claim_role', { length: 32 }),
    claimedByHostId: bigint('claimed_by_host_id', { mode: 'number', unsigned: true }),
    claimedByUsername: varchar('claimed_by_username', { length: 255 }),
    claimedWorktreePath: varchar('claimed_worktree_path', { length: 1024 }),
    claimedWorktreeHash: char('claimed_worktree_hash', { length: 64 }),
    claimedAgentBusAddressId: char('claimed_agent_bus_address_id', { length: 36 }),
    claimClientRequestId: varchar('claim_client_request_id', { length: 191 }),
    claimSessionId: char('claim_session_id', { length: 36 }),
    claimBindingGeneration: int('claim_binding_generation'),
    claimNativeInstanceId: char('claim_native_instance_id', { length: 36 }),
    claimUncertaintyReason: varchar('claim_uncertainty_reason', { length: 32 }),
    claimedAt: varchar('claimed_at', { length: 100 }),
    claimReleasedAt: varchar('claim_released_at', { length: 100 }),
    claimReleaseReason: varchar('claim_release_reason', { length: 255 }),
    enteredColumnAt: varchar('entered_column_at', { length: 100 }).notNull(),
    archivedAt: varchar('archived_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    numberUnique: uniqueIndex('uq_coord_project_cards_number').on(t.projectId, t.cardNumber),
    columnIdx: index('idx_coord_project_cards_column').on(t.columnId, t.priority, t.enteredColumnAt),
    projectIdx: index('idx_coord_project_cards_project').on(t.projectId, t.archivedAt, t.updatedAt),
    dueIdx: index('idx_coord_project_cards_due').on(t.projectId, t.dueAt),
  }),
);

/**
 * Card-to-card ordering: `card_id` waits on `depends_on_card_id`.
 *
 * An edge table rather than a JSON column on the card, because the question the
 * board asks runs the other way — "is anything still waiting on this?" — and
 * because a unique key is what stops the same edge being recorded twice.
 *
 * Like every board table since 0026 it declares no foreign keys; referential
 * integrity lives in the service, which deletes a card's edges with the card and
 * refuses a cycle with the chain named in the error. See migration 0032.
 */
export const coordProjectCardDeps = mysqlTable(
  'coord_project_card_deps',
  {
    id: char('id', { length: 36 }).primaryKey(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    cardId: char('card_id', { length: 36 }).notNull(),
    dependsOnCardId: char('depends_on_card_id', { length: 36 }).notNull(),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
  },
  (t) => ({
    edgeUnique: uniqueIndex('uq_coord_project_card_deps_edge').on(t.cardId, t.dependsOnCardId),
    dependsIdx: index('idx_coord_project_card_deps_depends').on(t.dependsOnCardId),
    projectIdx: index('idx_coord_project_card_deps_project').on(t.projectId),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// board_* (the board, card #3; migration 0200)
// ────────────────────────────────────────────────────────────────────────────

const boardTime = (name: string) => varchar(name, { length: 100 });
const boardPrincipal = (name: string) => varchar(name, { length: 191 });

/**
 * A board of a project. `template` (`free` or `evidence`) is fixed at creation;
 * `preset` names the free-template lane set it was seeded from. `source_*`
 * names the old board an import copied, which keeps the import repeatable.
 */
export const boardBoards = mysqlTable(
  'board_boards',
  {
    id: char('id', { length: 36 }).primaryKey(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    slug: varchar('slug', { length: 64 }).notNull(),
    title: varchar('title', { length: 255 }).notNull(),
    template: varchar('template', { length: 16 }).notNull(),
    preset: varchar('preset', { length: 32 }),
    nextCardNumber: bigint('next_card_number', { mode: 'number', unsigned: true }).notNull().default(1),
    leaseTtlSeconds: int('lease_ttl_seconds', { unsigned: true }),
    disconnectGraceSeconds: int('disconnect_grace_seconds', { unsigned: true }),
    revision: int('revision', { unsigned: true }).notNull().default(1),
    sourceKind: varchar('source_kind', { length: 16 }),
    sourceId: char('source_id', { length: 36 }),
    archivedAt: boardTime('archived_at'),
    createdAt: boardTime('created_at').notNull(),
    updatedAt: boardTime('updated_at').notNull(),
  },
  (t) => ({
    slugUnique: uniqueIndex('uq_board_boards_slug').on(t.projectId, t.slug),
    sourceUnique: uniqueIndex('uq_board_boards_source').on(t.sourceKind, t.sourceId),
    projectIdx: index('idx_board_boards_project').on(t.projectId, t.archivedAt),
  }),
);

/** A lane. `kind` is intake, work, terminal or blocked. */
export const boardColumns = mysqlTable(
  'board_columns',
  {
    id: char('id', { length: 36 }).primaryKey(),
    boardId: char('board_id', { length: 36 }).notNull(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    columnKey: varchar('column_key', { length: 64 }).notNull(),
    title: varchar('title', { length: 255 }).notNull(),
    meaning: varchar('meaning', { length: 500 }),
    position: int('position', { unsigned: true }).notNull(),
    kind: varchar('kind', { length: 16 }).notNull().default('work'),
    wipLimit: int('wip_limit', { unsigned: true }),
    allowedRoles: json('allowed_roles'),
    defaultNextColumnId: char('default_next_column_id', { length: 36 }),
    color: varchar('color', { length: 16 }),
    userWritable: tinyint('user_writable').notNull().default(0),
    templateLocked: tinyint('template_locked').notNull().default(0),
    createdAt: boardTime('created_at').notNull(),
    updatedAt: boardTime('updated_at').notNull(),
  },
  (t) => ({
    keyUnique: uniqueIndex('uq_board_columns_key').on(t.boardId, t.columnKey),
    orderIdx: index('idx_board_columns_order').on(t.boardId, t.position),
  }),
);

/**
 * A card. `revision` rises with every visible change, `cycle` with every
 * reopen, `leaseGeneration` with every lease acquire or takeover (never reset).
 */
export const boardCards = mysqlTable(
  'board_cards',
  {
    id: char('id', { length: 36 }).primaryKey(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    boardId: char('board_id', { length: 36 }).notNull(),
    number: bigint('number', { mode: 'number', unsigned: true }).notNull(),
    columnId: char('column_id', { length: 36 }).notNull(),
    position: double('position').notNull().default(0),
    prio: varchar('prio', { length: 12 }).notNull().default('normal'),
    cardType: varchar('card_type', { length: 16 }),
    title: varchar('title', { length: 300 }).notNull(),
    description: mediumtext('description'),
    problem: text('problem'),
    goal: text('goal'),
    solution: text('solution'),
    solutionCycle: int('solution_cycle', { unsigned: true }),
    reproSteps: text('repro_steps'),
    acceptanceCriteria: text('acceptance_criteria'),
    affectedVersion: varchar('affected_version', { length: 100 }),
    fixedIn: varchar('fixed_in', { length: 100 }),
    refs: json('refs'),
    labels: json('labels'),
    area: varchar('area', { length: 64 }),
    manualAffected: varchar('manual_affected', { length: 8 }).notNull().default('unknown'),
    manualTopics: json('manual_topics'),
    manualNote: text('manual_note'),
    dueAt: boardTime('due_at'),
    blockedReason: varchar('blocked_reason', { length: 500 }),
    revision: int('revision', { unsigned: true }).notNull().default(1),
    cycle: int('cycle', { unsigned: true }).notNull().default(1),
    leaseGeneration: int('lease_generation', { unsigned: true }).notNull().default(0),
    createdById: boardPrincipal('created_by_id'),
    updatedById: boardPrincipal('updated_by_id'),
    createdAt: boardTime('created_at').notNull(),
    updatedAt: boardTime('updated_at').notNull(),
    enteredColumnAt: boardTime('entered_column_at').notNull(),
    archivedAt: boardTime('archived_at'),
    archivedById: boardPrincipal('archived_by_id'),
    archiveKind: varchar('archive_kind', { length: 16 }),
    archiveReason: varchar('archive_reason', { length: 500 }),
    archivedFromColumnId: char('archived_from_column_id', { length: 36 }),
    sourceKind: varchar('source_kind', { length: 16 }),
    sourceId: char('source_id', { length: 36 }),
    sourceNumber: bigint('source_number', { mode: 'number', unsigned: true }),
    importedRevision: int('imported_revision', { unsigned: true }),
    importedHash: char('imported_hash', { length: 64 }),
  },
  (t) => ({
    numberUnique: uniqueIndex('uq_board_cards_number').on(t.boardId, t.number),
    sourceUnique: uniqueIndex('uq_board_cards_source').on(t.sourceKind, t.sourceId),
    columnIdx: index('idx_board_cards_column').on(t.boardId, t.archivedAt, t.columnId),
    projectIdx: index('idx_board_cards_project').on(t.projectId, t.updatedAt),
  }),
);

/** `cardId` waits on `dependsOnCardId`. */
export const boardCardDeps = mysqlTable(
  'board_card_deps',
  {
    id: char('id', { length: 36 }).primaryKey(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    boardId: char('board_id', { length: 36 }).notNull(),
    cardId: char('card_id', { length: 36 }).notNull(),
    dependsOnCardId: char('depends_on_card_id', { length: 36 }).notNull(),
    createdAt: boardTime('created_at').notNull(),
  },
  (t) => ({
    edgeUnique: uniqueIndex('uq_board_card_deps_edge').on(t.cardId, t.dependsOnCardId),
    dependsIdx: index('idx_board_card_deps_depends').on(t.dependsOnCardId),
  }),
);

/** Label and area definitions (`kind` label or area). */
export const boardLabels = mysqlTable(
  'board_labels',
  {
    id: char('id', { length: 36 }).primaryKey(),
    boardId: char('board_id', { length: 36 }).notNull(),
    kind: varchar('kind', { length: 8 }).notNull(),
    name: varchar('name', { length: 64 }).notNull(),
    color: varchar('color', { length: 16 }),
    position: int('position').notNull().default(0),
    archivedAt: boardTime('archived_at'),
    createdAt: boardTime('created_at').notNull(),
  },
  (t) => ({
    nameUnique: uniqueIndex('uq_board_labels_name').on(t.boardId, t.kind, t.name),
  }),
);

/** Fenced card leases; at most one per card has `releasedAt` NULL (owner-enforced). */
export const boardLeases = mysqlTable(
  'board_leases',
  {
    id: char('id', { length: 36 }).primaryKey(),
    boardId: char('board_id', { length: 36 }).notNull(),
    cardId: char('card_id', { length: 36 }).notNull(),
    generation: int('generation', { unsigned: true }).notNull(),
    holderId: boardPrincipal('holder_id').notNull(),
    channel: varchar('channel', { length: 16 }).notNull(),
    role: varchar('role', { length: 16 }),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }),
    sessionId: char('session_id', { length: 36 }),
    bindingGeneration: int('binding_generation'),
    nativeInstanceId: char('native_instance_id', { length: 36 }),
    worktreePath: varchar('worktree_path', { length: 1024 }),
    note: varchar('note', { length: 1000 }),
    acquiredAt: boardTime('acquired_at').notNull(),
    renewedAt: boardTime('renewed_at'),
    expiresAt: boardTime('expires_at').notNull(),
    disconnectedAt: boardTime('disconnected_at'),
    releasedAt: boardTime('released_at'),
    releaseReason: varchar('release_reason', { length: 16 }),
    releasedById: boardPrincipal('released_by_id'),
  },
  (t) => ({
    cardIdx: index('idx_board_leases_card').on(t.cardId, t.releasedAt),
    holderIdx: index('idx_board_leases_holder').on(t.holderId, t.releasedAt),
  }),
);

/** Evidence per card version; `body` is cold, the owner keeps a preview. */
export const boardEvidence = mysqlTable(
  'board_evidence',
  {
    id: char('id', { length: 36 }).primaryKey(),
    boardId: char('board_id', { length: 36 }).notNull(),
    cardId: char('card_id', { length: 36 }).notNull(),
    cycle: int('cycle', { unsigned: true }).notNull(),
    kind: varchar('kind', { length: 24 }).notNull(),
    result: varchar('result', { length: 16 }),
    verificationKind: varchar('verification_kind', { length: 16 }),
    basis: varchar('basis', { length: 16 }),
    version: varchar('version', { length: 100 }),
    checkedRef: varchar('checked_ref', { length: 255 }),
    releaseId: char('release_id', { length: 36 }),
    questionId: char('question_id', { length: 36 }),
    messageId: char('message_id', { length: 36 }),
    body: mediumtext('body').notNull(),
    createdById: boardPrincipal('created_by_id').notNull(),
    channel: varchar('channel', { length: 16 }).notNull(),
    createdAt: boardTime('created_at').notNull(),
  },
  (t) => ({
    cardIdx: index('idx_board_evidence_card').on(t.cardId, t.cycle, t.kind),
  }),
);

/** Card comments; `body` is cold. */
export const boardComments = mysqlTable(
  'board_comments',
  {
    id: char('id', { length: 36 }).primaryKey(),
    boardId: char('board_id', { length: 36 }).notNull(),
    cardId: char('card_id', { length: 36 }).notNull(),
    authorId: boardPrincipal('author_id').notNull(),
    body: mediumtext('body').notNull(),
    revision: int('revision', { unsigned: true }).notNull().default(1),
    channel: varchar('channel', { length: 16 }).notNull(),
    createdAt: boardTime('created_at').notNull(),
    editedAt: boardTime('edited_at'),
  },
  (t) => ({
    cardIdx: index('idx_board_comments_card').on(t.cardId, t.createdAt),
  }),
);

/**
 * Addressed questions and decisions with a polymorphic subject. The
 * recommendation and batch columns serve decisions asked as a group.
 */
export const boardQuestions = mysqlTable(
  'board_questions',
  {
    id: char('id', { length: 36 }).primaryKey(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    boardId: char('board_id', { length: 36 }),
    cardId: char('card_id', { length: 36 }),
    subjectKind: varchar('subject_kind', { length: 16 }).notNull(),
    subjectId: varchar('subject_id', { length: 64 }).notNull(),
    authorId: boardPrincipal('author_id').notNull(),
    kind: varchar('kind', { length: 12 }).notNull().default('question'),
    answerMode: varchar('answer_mode', { length: 16 }).notNull().default('text'),
    choices: json('choices'),
    recommendedChoiceId: varchar('recommended_choice_id', { length: 64 }),
    recommendedReason: varchar('recommended_reason', { length: 1000 }),
    batchKey: varchar('batch_key', { length: 64 }),
    batchTitle: varchar('batch_title', { length: 255 }),
    state: varchar('state', { length: 8 }).notNull().default('open'),
    outcome: varchar('outcome', { length: 12 }),
    outcomeChoiceId: varchar('outcome_choice_id', { length: 64 }),
    outcomeNote: varchar('outcome_note', { length: 1000 }),
    outcomeById: boardPrincipal('outcome_by_id'),
    revision: int('revision', { unsigned: true }).notNull().default(1),
    channel: varchar('channel', { length: 16 }).notNull(),
    createdAt: boardTime('created_at').notNull(),
    updatedAt: boardTime('updated_at').notNull(),
    closedAt: boardTime('closed_at'),
    closedById: boardPrincipal('closed_by_id'),
  },
  (t) => ({
    projectIdx: index('idx_board_questions_project').on(t.projectId, t.state),
    cardIdx: index('idx_board_questions_card').on(t.cardId, t.state),
    subjectIdx: index('idx_board_questions_subject').on(t.subjectKind, t.subjectId),
    batchIdx: index('idx_board_questions_batch').on(t.projectId, t.batchKey),
  }),
);

export const boardQuestionRecipients = mysqlTable(
  'board_question_recipients',
  {
    questionId: char('question_id', { length: 36 }).notNull(),
    recipientId: boardPrincipal('recipient_id').notNull(),
    status: varchar('status', { length: 8 }).notNull().default('pending'),
    round: int('round', { unsigned: true }).notNull().default(1),
    requestedAt: boardTime('requested_at').notNull(),
    answeredAt: boardTime('answered_at'),
    answerMessageId: char('answer_message_id', { length: 36 }),
    closedAt: boardTime('closed_at'),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.questionId, t.recipientId] }),
    recipientIdx: index('idx_board_question_recipients_recipient').on(t.recipientId, t.status),
  }),
);

/** Thread messages; `body` is cold. */
export const boardQuestionMessages = mysqlTable(
  'board_question_messages',
  {
    id: char('id', { length: 36 }).primaryKey(),
    questionId: char('question_id', { length: 36 }).notNull(),
    authorId: boardPrincipal('author_id').notNull(),
    kind: varchar('kind', { length: 12 }).notNull(),
    body: mediumtext('body').notNull(),
    choiceId: varchar('choice_id', { length: 64 }),
    targetIds: json('target_ids'),
    revision: int('revision', { unsigned: true }).notNull().default(1),
    channel: varchar('channel', { length: 16 }).notNull(),
    createdAt: boardTime('created_at').notNull(),
    editedAt: boardTime('edited_at'),
  },
  (t) => ({
    questionIdx: index('idx_board_question_messages_question').on(t.questionId, t.createdAt),
  }),
);

export const boardMessageReads = mysqlTable(
  'board_message_reads',
  {
    readerId: boardPrincipal('reader_id').notNull(),
    messageId: char('message_id', { length: 36 }).notNull(),
    messageRevision: int('message_revision', { unsigned: true }).notNull(),
    readAt: boardTime('read_at').notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.readerId, t.messageId] }) }),
);

export const boardAnswerHandling = mysqlTable(
  'board_answer_handling',
  {
    messageId: char('message_id', { length: 36 }).notNull(),
    messageRevision: int('message_revision', { unsigned: true }).notNull(),
    revision: int('revision', { unsigned: true }).notNull().default(1),
    points: json('points').notNull(),
    updatedById: boardPrincipal('updated_by_id'),
    updatedAt: boardTime('updated_at').notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.messageId, t.messageRevision] }) }),
);

export const boardImports = mysqlTable(
  'board_imports',
  {
    id: char('id', { length: 36 }).primaryKey(),
    kind: varchar('kind', { length: 16 }).notNull(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
    boardId: char('board_id', { length: 36 }),
    status: varchar('status', { length: 12 }).notNull(),
    options: json('options'),
    report: json('report'),
    createdById: boardPrincipal('created_by_id').notNull(),
    createdAt: boardTime('created_at').notNull(),
    executedAt: boardTime('executed_at'),
  },
  (t) => ({
    projectIdx: index('idx_board_imports_project').on(t.projectId, t.createdAt),
  }),
);

export const boardExports = mysqlTable(
  'board_exports',
  {
    id: char('id', { length: 36 }).primaryKey(),
    scope: varchar('scope', { length: 8 }).notNull(),
    projectId: bigint('project_id', { mode: 'number', unsigned: true }),
    createdById: boardPrincipal('created_by_id').notNull(),
    storageKey: varchar('storage_key', { length: 255 }).notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number', unsigned: true }).notNull().default(0),
    sha256: char('sha256', { length: 64 }).notNull(),
    counts: json('counts'),
    createdAt: boardTime('created_at').notNull(),
    expiresAt: boardTime('expires_at').notNull(),
  },
  (t) => ({
    expiryIdx: index('idx_board_exports_expiry').on(t.expiresAt),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// shared_memories + children
// ────────────────────────────────────────────────────────────────────────────

/**
 * Fleet-wide shared memory documents. Deliberately NOT scoped by host or
 * project: `mcp_memories` is keyed `(host_id, memory_key)` and
 * `coord_project_memories` is keyed `(project_id, memory_key)`, so neither can
 * hold a fact that every agent on every host should see. This table is the
 * third substrate — one corpus, addressed by `slug`, readable and writable from
 * any host and either engine. `source_host_id` / `source_engine` are provenance
 * only; do not filter reads by them.
 *
 * Bodies are large (1 MiB cap): reads page through them and search answers with
 * the matching chunk, both from owner memory. The foreign keys live in
 * `migrations/0006_add_shared_memories.sql`.
 */
export const sharedMemories = mysqlTable(
  'shared_memories',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    slug: varchar('slug', { length: 160 }).notNull(),
    title: varchar('title', { length: 255 }).notNull(),
    summary: text('summary'),
    content: longtext('content').notNull(),
    contentSha256: char('content_sha256', { length: 64 }).notNull(),
    contentLength: int('content_length', { unsigned: true }).notNull().default(0),
    chunkCount: int('chunk_count', { unsigned: true }).notNull().default(0),
    revision: int('revision', { unsigned: true }).notNull().default(1),
    metadata: json('metadata'),
    tags: json('tags'),
    tagsText: text('tags_text'),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    sourceEngine: varchar('source_engine', { length: 16 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
    deletedAt: varchar('deleted_at', { length: 100 }),
  },
  (t) => ({
    slugUnique: uniqueIndex('uniq_shared_memories_slug').on(t.slug),
    updatedAtIdx: index('idx_shared_memories_updated_at').on(t.updatedAt),
    deletedAtIdx: index('idx_shared_memories_deleted_at').on(t.deletedAt),
  }),
);

/**
 * Metadata-only audit trail for `shared_memories`. Bodies are intentionally not
 * copied here — at 1 MiB per document a full-body history would dwarf the corpus
 * it describes. Rollback is not a feature of this table; attribution is.
 */
export const sharedMemoryRevisions = mysqlTable(
  'shared_memory_revisions',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    memoryId: bigint('memory_id', { mode: 'number', unsigned: true }).notNull(),
    revision: int('revision', { unsigned: true }).notNull(),
    op: varchar('op', { length: 16 }).notNull(),
    contentSha256: char('content_sha256', { length: 64 }).notNull(),
    contentLength: int('content_length', { unsigned: true }).notNull().default(0),
    deltaLength: int('delta_length').notNull().default(0),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    sourceEngine: varchar('source_engine', { length: 16 }),
    note: varchar('note', { length: 255 }),
    /**
     * The body this document had BEFORE the write that created this revision, so
     * a bad replace can be undone. Null on `create` (there was nothing before)
     * and on revisions older than the retained window — see PREV_CONTENT_KEEP in
     * shared-memories.ts. Added by 0012; the ledger is otherwise metadata-only.
     */
    prevContent: longtext('prev_content'),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
  },
  (t) => ({
    uniqRevision: uniqueIndex('uniq_shared_memory_revision').on(t.memoryId, t.revision),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// admin_*
// ────────────────────────────────────────────────────────────────────────────

export const adminUsers = mysqlTable(
  'admin_users',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    name: varchar('name', { length: 255 }).notNull(),
    username: varchar('username', { length: 64 }).notNull(),
    email: varchar('email', { length: 255 }).notNull(),
    passwordHash: varchar('password_hash', { length: 255 }).notNull(),
    accessLevel: varchar('access_level', { length: 32 }).notNull(),
    active: tinyint('active').notNull().default(1),
    lastLoginAt: varchar('last_login_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    usernameUnique: uniqueIndex('username').on(t.username),
    emailUnique: uniqueIndex('email').on(t.email),
    accessIdx: index('idx_admin_users_access').on(t.accessLevel),
    activeIdx: index('idx_admin_users_active').on(t.active),
  }),
);

export const adminSessions = mysqlTable(
  'admin_sessions',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull(),
    tokenHash: char('token_hash', { length: 64 }).notNull(),
    ip: varchar('ip', { length: 64 }),
    userAgent: varchar('user_agent', { length: 255 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    lastSeenAt: varchar('last_seen_at', { length: 100 }).notNull(),
    expiresAt: varchar('expires_at', { length: 100 }).notNull(),
  },
  (t) => ({
    tokenHashUnique: uniqueIndex('token_hash').on(t.tokenHash),
    userIdx: index('idx_admin_sessions_user').on(t.userId),
    expiresIdx: index('idx_admin_sessions_expires').on(t.expiresAt),
  }),
);

export const adminPasswordResets = mysqlTable(
  'admin_password_resets',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull(),
    tokenHash: char('token_hash', { length: 64 }).notNull(),
    expiresAt: varchar('expires_at', { length: 100 }).notNull(),
    usedAt: varchar('used_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
  },
  (t) => ({
    tokenHashUnique: uniqueIndex('token_hash').on(t.tokenHash),
    userIdx: index('idx_admin_password_resets_user').on(t.userId),
    expiresIdx: index('idx_admin_password_resets_expires').on(t.expiresAt),
  }),
);

export const adminPasskeys = mysqlTable(
  'admin_passkeys',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull(),
    credentialId: varbinary('credential_id', { length: 1024 }).notNull(),
    credentialIdHash: char('credential_id_hash', { length: 64 }).notNull(),
    publicKeyPem: text('public_key_pem').notNull(),
    coseAlg: int('cose_alg').notNull(),
    signCount: bigint('sign_count', { mode: 'number', unsigned: true }).notNull().default(0),
    name: varchar('name', { length: 255 }).notNull().default(''),
    transports: varchar('transports', { length: 255 }),
    aaguid: char('aaguid', { length: 36 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    lastUsedAt: varchar('last_used_at', { length: 100 }),
  },
  (t) => ({
    credentialIdHashUnique: uniqueIndex('credential_id_hash').on(t.credentialIdHash),
    userIdx: index('idx_admin_passkeys_user').on(t.userId),
  }),
);

export const adminWebauthnChallenges = mysqlTable(
  'admin_webauthn_challenges',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    challenge: char('challenge', { length: 64 }).notNull(),
    userId: bigint('user_id', { mode: 'number', unsigned: true }),
    type: varchar('type', { length: 16 }).notNull(),
    expiresAt: varchar('expires_at', { length: 100 }).notNull(),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
  },
  (t) => ({
    challengeUnique: uniqueIndex('challenge').on(t.challenge),
    expiresIdx: index('idx_admin_webauthn_challenges_expires').on(t.expiresAt),
  }),
);

export const adminEvents = mysqlTable(
  'admin_events',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    type: varchar('type', { length: 64 }).notNull(),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }),
    payload: json('payload'),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
  },
  (t) => ({
    hostIdx: index('idx_admin_events_host').on(t.hostId),
    typeIdx: index('idx_admin_events_type').on(t.type),
    createdAtIdx: index('idx_admin_events_created_at').on(t.createdAt),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// insecure_* + token_usage_* + chatgpt + claude + dashboard graph tables
// ────────────────────────────────────────────────────────────────────────────

export const insecureAuthRequests = mysqlTable(
  'insecure_auth_requests',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
    status: varchar('status', { length: 24 }).notNull(),
    requestIp: varchar('request_ip', { length: 64 }),
    requestedAt: varchar('requested_at', { length: 100 }).notNull(),
    resolvedAt: varchar('resolved_at', { length: 100 }),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
    engine: varchar('engine', { length: 16 }).notNull().default('codex'),
  },
  (t) => ({
    hostIdx: index('idx_insecure_auth_requests_host').on(t.hostId),
    statusIdx: index('idx_insecure_auth_requests_status').on(t.status),
    requestedAtIdx: index('idx_insecure_auth_requests_requested_at').on(t.requestedAt),
  }),
);

export const insecureDomainAllows = mysqlTable(
  'insecure_domain_allows',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    domain: varchar('domain', { length: 255 }).notNull(),
    windowMinutes: int('window_minutes').notNull(),
    enabledUntil: varchar('enabled_until', { length: 100 }),
    revokedAt: varchar('revoked_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    domainUnique: uniqueIndex('idx_insecure_domain_allows_domain').on(t.domain),
    enabledUntilIdx: index('idx_insecure_domain_allows_enabled_until').on(t.enabledUntil),
    revokedAtIdx: index('idx_insecure_domain_allows_revoked_at').on(t.revokedAt),
  }),
);

/**
 * One agent's grant of an insecure window on one host (`host_insecure_enable`,
 * migration 0227). It never touches the host's stored sliding duration; the
 * `previous_*` columns are the window as it stood before the first grant of the
 * current chain, so `host_insecure_revoke` can put it back. `superseded_at`
 * marks a grant an operator act (approval, enable, extend, fleet window,
 * re-registration) overtook: revoking it then changes no window. A grant onto a
 * closed window starts a new chain and deletes the host's older rows.
 */
export const insecureAgentGrants = mysqlTable(
  'insecure_agent_grants',
  {
    id: char('id', { length: 36 }).primaryKey(),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull().references(() => hosts.id, { onDelete: 'cascade' }),
    grantorHostId: bigint('grantor_host_id', { mode: 'number', unsigned: true }).notNull(),
    grantorAddressId: char('grantor_address_id', { length: 36 }).notNull(),
    grantorSessionId: char('grantor_session_id', { length: 36 }).notNull(),
    reason: varchar('reason', { length: 500 }),
    grantedMinutes: int('granted_minutes').notNull(),
    grantedUntil: varchar('granted_until', { length: 100 }).notNull(),
    previousUntil: varchar('previous_until', { length: 100 }),
    previousGraceUntil: varchar('previous_grace_until', { length: 100 }),
    previousRenewalBlocked: tinyint('previous_renewal_blocked').notNull().default(0),
    supersededAt: varchar('superseded_at', { length: 100 }),
    revokedAt: varchar('revoked_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    hostIdx: index('idx_insecure_agent_grants_host').on(t.hostId),
  }),
);

export const chatgptUsageSnapshots = mysqlTable(
  'chatgpt_usage_snapshots',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    accountId: bigint('account_id', { mode: 'number', unsigned: true }),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }),
    status: varchar('status', { length: 16 }).notNull(),
    planType: varchar('plan_type', { length: 64 }),
    rateAllowed: tinyint('rate_allowed'),
    rateLimitReached: tinyint('rate_limit_reached'),
    primaryUsedPercent: int('primary_used_percent', { unsigned: true }),
    primaryLimitSeconds: bigint('primary_limit_seconds', { mode: 'number', unsigned: true }),
    primaryResetAfterSeconds: bigint('primary_reset_after_seconds', { mode: 'number', unsigned: true }),
    primaryResetAt: varchar('primary_reset_at', { length: 100 }),
    secondaryUsedPercent: int('secondary_used_percent', { unsigned: true }),
    secondaryLimitSeconds: bigint('secondary_limit_seconds', { mode: 'number', unsigned: true }),
    secondaryResetAfterSeconds: bigint('secondary_reset_after_seconds', { mode: 'number', unsigned: true }),
    secondaryResetAt: varchar('secondary_reset_at', { length: 100 }),
    sparkLimitName: varchar('spark_limit_name', { length: 128 }),
    sparkMeteredFeature: varchar('spark_metered_feature', { length: 128 }),
    sparkRateAllowed: tinyint('spark_rate_allowed'),
    sparkRateLimitReached: tinyint('spark_rate_limit_reached'),
    sparkPrimaryUsedPercent: int('spark_primary_used_percent', { unsigned: true }),
    sparkPrimaryLimitSeconds: bigint('spark_primary_limit_seconds', { mode: 'number', unsigned: true }),
    sparkPrimaryResetAfterSeconds: bigint('spark_primary_reset_after_seconds', {
      mode: 'number',
      unsigned: true,
    }),
    sparkPrimaryResetAt: varchar('spark_primary_reset_at', { length: 100 }),
    sparkSecondaryUsedPercent: int('spark_secondary_used_percent', { unsigned: true }),
    sparkSecondaryLimitSeconds: bigint('spark_secondary_limit_seconds', {
      mode: 'number',
      unsigned: true,
    }),
    sparkSecondaryResetAfterSeconds: bigint('spark_secondary_reset_after_seconds', {
      mode: 'number',
      unsigned: true,
    }),
    sparkSecondaryResetAt: varchar('spark_secondary_reset_at', { length: 100 }),
    error: text('error'),
    fetchedAt: varchar('fetched_at', { length: 100 }).notNull(),
    nextEligibleAt: varchar('next_eligible_at', { length: 100 }).notNull(),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
  },
  (t) => ({
    hostIdx: index('idx_chatgpt_usage_host').on(t.hostId),
    fetchedIdx: index('idx_chatgpt_usage_fetched').on(t.fetchedAt),
    accountFetchedIdx: index('idx_chatgpt_usage_account_fetched').on(t.accountId, t.fetchedAt, t.id),
  }),
);

// Pushed by the clx wrapper's fleet-owned statusLine command from Claude
// Code's own `rate_limits` payload (`source` 'statusline'). The one server
// read is an account whose window reset with nothing newer reported
// (`source` 'server_read', services/claude-usage-read.ts). See
// migrations/0024_add_claude_usage_snapshots.sql for why it is not polled.
export const claudeUsageSnapshots = mysqlTable(
  'claude_usage_snapshots',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    accountId: bigint('account_id', { mode: 'number', unsigned: true }),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }),
    source: varchar('source', { length: 32 }).notNull().default('statusline'),
    fiveHourUsedPercent: int('five_hour_used_percent', { unsigned: true }),
    fiveHourResetsAt: varchar('five_hour_resets_at', { length: 100 }),
    sevenDayUsedPercent: int('seven_day_used_percent', { unsigned: true }),
    sevenDayResetsAt: varchar('seven_day_resets_at', { length: 100 }),
    fetchedAt: varchar('fetched_at', { length: 100 }).notNull(),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
  },
  (t) => ({
    hostIdx: index('idx_claude_usage_host').on(t.hostId),
    fetchedIdx: index('idx_claude_usage_fetched').on(t.fetchedAt),
    accountFetchedIdx: index('idx_claude_usage_account_fetched').on(t.accountId, t.fetchedAt, t.id),
  }),
);

// Banked usage-limit resets per provider account (services/banked-resets/).
// grant_key is sha256 of the provider's grant id; the raw id is never stored.
export const providerBankedResets = mysqlTable(
  'provider_banked_resets',
  {
    accountId: bigint('account_id', { mode: 'number', unsigned: true }).notNull(),
    grantKey: char('grant_key', { length: 64 }).notNull(),
    engine: varchar('engine', { length: 16 }).notNull(),
    label: varchar('label', { length: 255 }).notNull().default(''),
    kind: varchar('kind', { length: 16 }).notNull().$type<'session' | 'weekly' | 'full' | 'fable'>(),
    clears: json('clears').$type<string[]>().notNull(),
    percentUsed: json('percent_used').$type<Record<string, number>>().notNull(),
    resetsTotal: int('resets_total', { unsigned: true }).notNull().default(0),
    resetsLeft: int('resets_left', { unsigned: true }).notNull().default(0),
    startsAt: varchar('starts_at', { length: 100 }),
    endsAt: varchar('ends_at', { length: 100 }),
    paused: tinyint('paused').notNull().default(0),
    usableNow: tinyint('usable_now').notNull().default(0),
    useRequiresLimit: tinyint('use_requires_limit').notNull().default(1),
    unavailableReason: varchar('unavailable_reason', { length: 64 }),
    source: varchar('source', { length: 16 }).notNull().$type<'host' | 'server_read'>(),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }),
    firstSeenAt: varchar('first_seen_at', { length: 100 }).notNull(),
    lastSeenAt: varchar('last_seen_at', { length: 100 }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.accountId, t.grantKey] }),
    engineIdx: index('idx_provider_banked_resets_engine').on(t.engine, t.endsAt),
  }),
);

// Latest provider reading and poll status, isolated by Grok subscription account.
export const grokUsageSnapshots = mysqlTable('grok_usage_snapshots', {
  accountId: bigint('account_id', { mode: 'number', unsigned: true }).primaryKey(),
  planName: varchar('plan_name', { length: 128 }),
  planFetchedAt: varchar('plan_fetched_at', { length: 100 }),
  planErrorCode: varchar('plan_error_code', { length: 48 }),
  usedPercent: double('used_percent'),
  periodType: varchar('period_type', { length: 16 }),
  periodStartsAt: varchar('period_starts_at', { length: 100 }),
  periodResetsAt: varchar('period_resets_at', { length: 100 }),
  shared: tinyint('shared'),
  fetchedAt: varchar('fetched_at', { length: 100 }),
  checkedAt: varchar('checked_at', { length: 100 }).notNull(),
  errorCode: varchar('error_code', { length: 48 }),
});

// ────────────────────────────────────────────────────────────────────────────
// logs / mcp / versions / openai keys / claude usage
// ────────────────────────────────────────────────────────────────────────────

export const logs = mysqlTable(
  'logs',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }),
    action: varchar('action', { length: 64 }).notNull(),
    details: longtext('details'),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    engine: varchar('engine', { length: 16 }),
  },
  (t) => ({
    hostIdx: index('idx_logs_host').on(t.hostId),
    createdAtIdx: index('idx_logs_created_at').on(t.createdAt),
    actionCreatedHostIdx: index('idx_logs_action_created_host').on(t.action, t.createdAt, t.hostId),
  }),
);

export const mcpSessionTokens = mysqlTable(
  'mcp_session_tokens',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    token: char('token', { length: 64 }).notNull(),
    tokenEnc: longtext('token_enc'),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
    expiresAt: varchar('expires_at', { length: 100 }).notNull(),
    lastUsedAt: varchar('last_used_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    tokenUnique: uniqueIndex('token').on(t.token),
    hostIdx: index('idx_mcp_session_tokens_host').on(t.hostId),
    expiresIdx: index('idx_mcp_session_tokens_expires_at').on(t.expiresAt),
  }),
);

export const versions = mysqlTable('versions', {
  name: varchar('name', { length: 191 }).primaryKey(),
  version: longtext('version').notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
});

export const openaiApiKeys = mysqlTable(
  'openai_api_keys',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    name: varchar('name', { length: 255 }).notNull(),
    keyPrefix: varchar('key_prefix', { length: 20 }).notNull(),
    keyHash: char('key_hash', { length: 64 }).notNull(),
    adminUserId: bigint('admin_user_id', { mode: 'number', unsigned: true }),
    isActive: tinyint('is_active').notNull().default(1),
    useCount: bigint('use_count', { mode: 'number', unsigned: true }).notNull().default(0),
    lastUsedAt: varchar('last_used_at', { length: 100 }),
    expiresAt: varchar('expires_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull().default(''),
    engine: varchar('engine', { length: 16 }).notNull().default('codex'),
    backendEngine: varchar('backend_engine', { length: 16 }),
    /**
     * Source override (0151): NULL follows the surface default
     * (`api_surface_source_<surface>`), `emulated` answers through the runner,
     * `upstream` forwards to the surface's provider with a provider API key.
     */
    source: varchar('source', { length: 16 }),
    /**
     * Fallback source (0153): NULL means none; `emulated` beside
     * `source='upstream'` answers through the subscription backend when no
     * provider API key could take the request. Ignored while `source` is NULL
     * (the surface defaults, `api_surface_fallback_<surface>`, apply).
     */
    fallback: varchar('fallback', { length: 16 }),
    /**
     * Provider key pin (0180): a `provider_api_keys` id the upstream forward
     * tries first beside `source='upstream'`; NULL means the normal failover
     * order. Ignored while `source` is NULL (`api_surface_provider_key_<surface>`
     * applies). No FK: a provider key delete clears it.
     */
    providerKeyId: bigint('provider_key_id', { mode: 'number', unsigned: true }),
    /** The last request this server refused itself (0241), JSON; see `services/gateway-key-refusals.ts`. */
    lastRefusal: text('last_refusal'),
  },
  (t) => ({
    keyHashUnique: uniqueIndex('key_hash').on(t.keyHash),
    activeIdx: index('idx_openai_keys_active').on(t.isActive),
    prefixIdx: index('idx_openai_keys_prefix').on(t.keyPrefix),
    adminIdx: index('idx_openai_keys_admin').on(t.adminUserId),
    engineIdx: index('idx_openai_keys_engine').on(t.engine),
  }),
);

/**
 * App keys agents ask for (0243, docs/interface-api.md "App keys agents ask for").
 * An approved row names the issued key and the fleet secret that holds it; no
 * key value is stored here. `engine` is the key namespace, like `openai_api_keys.engine`.
 */
export const apiKeyRequests = mysqlTable(
  'api_key_requests',
  {
    id: char('id', { length: 36 }).primaryKey(),
    /** `agent:<address>`, or `host:<id>` without a bound session. */
    principal: varchar('principal', { length: 64 }).notNull(),
    requestId: varchar('request_id', { length: 64 }).notNull(),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull().references(() => hosts.id, { onDelete: 'cascade' }),
    agentAddressId: char('agent_address_id', { length: 36 }),
    sessionId: char('session_id', { length: 36 }),
    agentName: varchar('agent_name', { length: 160 }),
    engine: varchar('engine', { length: 16 }).notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    purpose: text('purpose').notNull(),
    secretSlug: varchar('secret_slug', { length: 96 }).notNull(),
    keyExpiresAt: varchar('key_expires_at', { length: 100 }),
    /** `pending`, `approved` or `denied`; a pending row past its answer time reads as expired. */
    status: varchar('status', { length: 16 }).notNull().default('pending'),
    /** The agent portal question that carries this request; never shown to the agent. */
    promptId: char('prompt_id', { length: 36 }),
    decidedBy: bigint('decided_by', { mode: 'number', unsigned: true }),
    decidedVia: varchar('decided_via', { length: 16 }),
    decidedAt: varchar('decided_at', { length: 100 }),
    reason: text('reason'),
    keyId: bigint('key_id', { mode: 'number', unsigned: true }),
    secretId: bigint('secret_id', { mode: 'number', unsigned: true }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
    /** The key whose value this request exchanges (0245); NULL asks for a further key. No FK: it may be revoked meanwhile. */
    replacesKeyId: bigint('replaces_key_id', { mode: 'number', unsigned: true }),
  },
  (t) => ({
    requestUnique: uniqueIndex('uq_api_key_requests_request').on(t.principal, t.requestId),
    statusIdx: index('idx_api_key_requests_status').on(t.status),
    hostIdx: index('idx_api_key_requests_host').on(t.hostId),
    keyIdx: index('idx_api_key_requests_key').on(t.keyId),
  }),
);

/**
 * Real provider API keys for the gateway surfaces' `upstream` source (0151).
 * Server-side only: the value is a secretbox envelope (`key_enc`), never
 * leased, synced or revealed; `key_hash` only deduplicates per provider and
 * `key_hint` is all the admin API shows. `sort_order` is the failover order
 * inside one provider. Telemetry columns hold a status code and a fixed
 * reason vocabulary, never an upstream response body.
 */
export const providerApiKeys = mysqlTable(
  'provider_api_keys',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    provider: varchar('provider', { length: 16 }).notNull(),
    label: varchar('label', { length: 255 }).notNull(),
    keyEnc: longtext('key_enc').notNull(),
    keyHash: char('key_hash', { length: 64 }).notNull(),
    keyHint: varchar('key_hint', { length: 32 }).notNull(),
    baseUrl: varchar('base_url', { length: 512 }),
    sortOrder: int('sort_order').notNull().default(0),
    state: varchar('state', { length: 16 }).notNull().default('active'),
    verificationState: varchar('verification_state', { length: 16 }).notNull().default('unverified'),
    verificationCheckedAt: varchar('verification_checked_at', { length: 100 }),
    verificationReason: varchar('verification_reason', { length: 255 }),
    lastUsedAt: varchar('last_used_at', { length: 100 }),
    lastErrorAt: varchar('last_error_at', { length: 100 }),
    lastErrorStatus: int('last_error_status'),
    lastErrorReason: varchar('last_error_reason', { length: 255 }),
    createdByAdminUserId: bigint('created_by_admin_user_id', { mode: 'number', unsigned: true }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
    // Monthly API credit of this key (`0177_provider_key_credit.sql`): US cents
    // per cycle (NULL = none) and the cycle's reset day (1-31, 00:00 UTC).
    creditCents: bigint('credit_cents', { mode: 'number', unsigned: true }),
    creditResetDay: tinyint('credit_reset_day', { unsigned: true }),
    // The metered current cycle; a period_start that is not the current cycle reads as a fresh one.
    creditPeriodStart: varchar('credit_period_start', { length: 100 }),
    creditSpentMicros: bigint('credit_spent_micros', { mode: 'number', unsigned: true }).notNull().default(0),
    creditUnmetered: int('credit_unmetered', { unsigned: true }).notNull().default(0),
    creditUnpricedModel: varchar('credit_unpriced_model', { length: 128 }),
    creditExhaustedAt: varchar('credit_exhausted_at', { length: 100 }),
    creditAdjustedAt: varchar('credit_adjusted_at', { length: 100 }),
    // Calibration and renewal (`0181_provider_key_credit_calibration.sql`): since when the current
    // configuration is metered, the estimate at the provider's first refusal this cycle, and the
    // last time a refused credit was seen working again.
    creditMeteredFrom: varchar('credit_metered_from', { length: 100 }),
    creditRefusedSpentMicros: bigint('credit_refused_spent_micros', { mode: 'number', unsigned: true }),
    creditRenewedAt: varchar('credit_renewed_at', { length: 100 }),
  },
  (t) => ({
    hashUnique: uniqueIndex('uq_provider_api_keys_hash').on(t.provider, t.keyHash),
    orderIdx: index('idx_provider_api_keys_order').on(t.provider, t.sortOrder),
  }),
);

export const wrapperSigningKeys = mysqlTable(
  'wrapper_signing_keys',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    algo: varchar('algo', { length: 32 }).notNull().default('ed25519'),
    publicKey: text('public_key').notNull(),
    privateKeyEnc: longtext('private_key_enc'),
    active: tinyint('active').notNull().default(1),
    createdAt: varchar('created_at', { length: 40 }).notNull(),
    rotatedAt: varchar('rotated_at', { length: 40 }),
  },
  (t) => ({
    activeIdx: index('idx_wrapper_signing_keys_active').on(t.active),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// Agent portal — permanent per-user access, live sessions, durable events and
// ordered delivery. User-visible text and bearer material live only in the
// encrypted `*_enc` columns; hashes are used for lookup and comparison.
// ────────────────────────────────────────────────────────────────────────────

export const agentNamePool = mysqlTable('agent_name_pool', {
  nameKey: varchar('name_key', { length: 96 }).primaryKey(),
  name: varchar('name', { length: 96 }).notNull(),
  currentSessionId: char('current_session_id', { length: 36 }),
});

// History survives session retention and name reuse. No cascade from live rows.
export const agentNameLeases = mysqlTable('agent_name_leases', {
  id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
  sessionId: char('session_id', { length: 36 }).notNull(),
  nameKey: varchar('name_key', { length: 96 }).notNull(),
  name: varchar('name', { length: 96 }).notNull(),
  addressId: char('address_id', { length: 36 }).notNull(),
  startedAt: varchar('started_at', { length: 100 }).notNull(),
  endedAt: varchar('ended_at', { length: 100 }),
  cooldownUntil: varchar('cooldown_until', { length: 100 }),
}, (t) => ({
  sessionIdx: index('idx_agent_name_leases_session').on(t.sessionId, t.id),
  nameIdx: index('idx_agent_name_leases_name').on(t.nameKey, t.startedAt),
  addressIdx: index('idx_agent_name_leases_address').on(t.addressId, t.startedAt),
}));

export const agentSessions = mysqlTable(
  'agent_sessions',
  {
    id: char('id', { length: 36 }).primaryKey(),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
    launchName: varchar('launch_name', { length: 96 }),
    providerAccountId: bigint('provider_account_id', { mode: 'number', unsigned: true }),
    // The provider lease the session was bound with (migration 0161): an
    // account switch moves only the sessions of the switching scope.
    providerSessionId: varchar('provider_session_id', { length: 64 }),
    engine: varchar('engine', { length: 16 }).notNull(),
    username: varchar('username', { length: 255 }).notNull(),
    cwd: varchar('cwd', { length: 1024 }).notNull(),
    workspace: json('workspace'),
    activity: json('activity'),
    upstreamSessionId: varchar('upstream_session_id', { length: 255 }),
    agentBusAddressId: char('agent_bus_address_id', { length: 36 }),
    invocationKind: varchar('invocation_kind', { length: 24 }).notNull(),
    status: varchar('status', { length: 24 }).notNull().default('starting'),
    relayEnabled: tinyint('relay_enabled').notNull().default(0),
    relayHeartbeatAt: varchar('relay_heartbeat_at', { length: 100 }),
    activeTurnId: varchar('active_turn_id', { length: 255 }),
    closeRequestedAt: varchar('close_requested_at', { length: 100 }),
    adapterProtocol: varchar('adapter_protocol', { length: 32 }),
    adapterCapabilities: json('adapter_capabilities'),
    receiveHeartbeatAt: varchar('receive_heartbeat_at', { length: 100 }),
    receiver: json('receiver'),
    bindingGeneration: int('binding_generation', { unsigned: true }).notNull().default(0),
    suspendAttachmentGeneration: int('suspend_attachment_generation', { unsigned: true }),
    suspendRecoveryUntil: varchar('suspend_recovery_until', { length: 100 }),
    hostAuthFingerprint: char('host_auth_fingerprint', { length: 64 }).notNull(),
    bridgeTokenHash: char('bridge_token_hash', { length: 64 }).notNull(),
    bridgeExpiresAt: varchar('bridge_expires_at', { length: 100 }).notNull(),
    startedAt: varchar('started_at', { length: 100 }).notNull(),
    heartbeatAt: varchar('heartbeat_at', { length: 100 }).notNull(),
    endedAt: varchar('ended_at', { length: 100 }),
    expiresAt: varchar('expires_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    statusIdx: index('idx_agent_sessions_status').on(t.status, t.heartbeatAt),
    hostIdx: index('idx_agent_sessions_host').on(t.hostId, t.engine),
    expiryIdx: index('idx_agent_sessions_expiry').on(t.expiresAt),
    addressIdx: index('idx_agent_sessions_address').on(t.agentBusAddressId, t.status, t.heartbeatAt),
  }),
);

export const agentEvents = mysqlTable(
  'agent_events',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    sessionId: char('session_id', { length: 36 }).notNull(),
    clientEventId: varchar('client_event_id', { length: 64 }).notNull(),
    eventType: varchar('event_type', { length: 32 }).notNull(),
    source: varchar('source', { length: 24 }).notNull(),
    payloadEnc: longtext('payload_enc').notNull(),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
  },
  (t) => ({
    sessionCursorIdx: index('idx_agent_events_session_cursor').on(t.sessionId, t.id),
    clientEventUnique: uniqueIndex('uq_agent_events_session_client').on(t.sessionId, t.clientEventId),
    typeIdx: index('idx_agent_events_type').on(t.eventType, t.createdAt),
  }),
);

export const agentPrompts = mysqlTable(
  'agent_prompts',
  {
    id: char('id', { length: 36 }).primaryKey(),
    sessionId: char('session_id', { length: 36 }).notNull(),
    eventId: bigint('event_id', { mode: 'number', unsigned: true }),
    questionEnc: longtext('question_enc').notNull(),
    optionsEnc: longtext('options_enc'),
    answerMode: varchar('answer_mode', { length: 16 }).notNull().default('both'),
    choicesEnc: longtext('choices_enc'),
    status: varchar('status', { length: 16 }).notNull().default('open'),
    answeredByUserId: bigint('answered_by_user_id', { mode: 'number', unsigned: true }),
    answerMessageId: char('answer_message_id', { length: 36 }),
    version: int('version', { unsigned: true }).notNull().default(1),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    answeredAt: varchar('answered_at', { length: 100 }),
    expiresAt: varchar('expires_at', { length: 100 }),
  },
  (t) => ({
    sessionStatusIdx: index('idx_agent_prompts_session_status').on(t.sessionId, t.status),
    expiresIdx: index('idx_agent_prompts_expires').on(t.expiresAt),
  }),
);

export const agentMessages = mysqlTable(
  'agent_messages',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    messageId: char('message_id', { length: 36 }).notNull(),
    sessionId: char('session_id', { length: 36 }).notNull(),
    // Empty legacy column retained for replay of historical migration 0027.
    // Portal authors and their credentials are removed by 0051; new writes use adminUserId.
    portalUserId: bigint('portal_user_id', { mode: 'number', unsigned: true }),
    adminUserId: bigint('admin_user_id', { mode: 'number', unsigned: true }),
    kind: varchar('kind', { length: 16 }).notNull().default('message'),
    promptId: char('prompt_id', { length: 36 }),
    clientMessageId: char('client_message_id', { length: 36 }).notNull(),
    contentEnc: longtext('content_enc').notNull(),
    metadataEnc: longtext('metadata_enc'),
    status: varchar('status', { length: 16 }).notNull().default('queued'),
    ownershipMode: varchar('ownership_mode', { length: 16 }).notNull().default('timed'),
    ownerInstanceId: char('owner_instance_id', { length: 36 }),
    ownerBindingGeneration: int('owner_binding_generation', { unsigned: true }),
    attempts: int('attempts', { unsigned: true }).notNull().default(0),
    nextAttemptAt: varchar('next_attempt_at', { length: 100 }).notNull(),
    leaseOwner: varchar('lease_owner', { length: 191 }),
    leaseUntil: varchar('lease_until', { length: 100 }),
    upstreamId: varchar('upstream_id', { length: 255 }),
    lastError: text('last_error'),
    acceptedAt: varchar('accepted_at', { length: 100 }),
    canceledAt: varchar('canceled_at', { length: 100 }),
    // Delivery receipts (migration 0166), each stamped once by the owned portal.
    readAt: varchar('read_at', { length: 100 }),
    processingAt: varchar('processing_at', { length: 100 }),
    repliedAt: varchar('replied_at', { length: 100 }),
    /** Why a canceled/dead message was not delivered; see services/agent-portal/delivery-view.ts. */
    terminalReason: varchar('terminal_reason', { length: 32 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    messageIdUnique: uniqueIndex('uq_agent_messages_message_id').on(t.messageId),
    clientIdUnique: uniqueIndex('uq_agent_messages_session_client').on(t.sessionId, t.clientMessageId),
    dispatchIdx: index('idx_agent_messages_dispatch').on(t.sessionId, t.status, t.nextAttemptAt, t.id),
    userIdx: index('idx_agent_messages_user').on(t.portalUserId, t.status),
    adminUserIdx: index('idx_agent_messages_admin_user').on(t.adminUserId, t.status),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// Agent Messaging — agent-to-agent addressing, conversations and encrypted
// ordered delivery. This is deliberately separate from human Agent Portal
// messages so toggling either system cannot mutate the other's queue.
// ────────────────────────────────────────────────────────────────────────────

export const agentBusAddresses = mysqlTable(
  'agent_bus_addresses',
  {
    id: char('id', { length: 36 }).primaryKey(),
    address: varchar('address', { length: 48 }).notNull(),
    launchName: varchar('launch_name', { length: 96 }),
    displayAlias: varchar('display_alias', { length: 96 }),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
    engine: varchar('engine', { length: 16 }).notNull(),
    username: varchar('username', { length: 255 }).notNull(),
    cwd: varchar('cwd', { length: 1024 }).notNull(),
    cwdHash: char('cwd_hash', { length: 64 }).notNull(),
    enabled: tinyint('enabled').notNull().default(1),
    currentSessionId: char('current_session_id', { length: 36 }),
    lastUpstreamSessionId: varchar('last_upstream_session_id', { length: 255 }),
    bindingGeneration: int('binding_generation', { unsigned: true }).notNull().default(1),
    continuity: varchar('continuity', { length: 16 }).notNull().default('native'),
    adapterProtocol: varchar('adapter_protocol', { length: 32 }),
    adapterCapabilities: json('adapter_capabilities'),
    readiness: varchar('readiness', { length: 24 }).notNull().default('offline'),
    receiveHeartbeatAt: varchar('receive_heartbeat_at', { length: 100 }),
    lastSeenAt: varchar('last_seen_at', { length: 100 }).notNull(),
    archivedAt: varchar('archived_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    retentionIdx: index('idx_agent_addresses_retention').on(t.lastSeenAt),
    addressUnique: uniqueIndex('uq_agent_bus_addresses_address').on(t.address),
    aliasUnique: uniqueIndex('uq_agent_bus_addresses_alias').on(t.displayAlias),
    sessionUnique: uniqueIndex('uq_agent_bus_addresses_session').on(t.currentSessionId),
    discoveryIdx: index('idx_agent_bus_addresses_discovery').on(t.enabled, t.archivedAt, t.engine, t.hostId),
    relayIdx: index('idx_agent_bus_addresses_relay').on(t.hostId, t.username, t.enabled, t.archivedAt),
    nativeIdx: index('idx_agent_bus_addresses_native').on(
      t.hostId,
      t.engine,
      t.username,
      t.lastUpstreamSessionId,
    ),
    cwdIdx: index('idx_agent_bus_addresses_cwd').on(t.hostId, t.engine, t.username, t.cwdHash),
  }),
);

export const agentBusGroups = mysqlTable('agent_bus_groups', {
  id: char('id', { length: 36 }).primaryKey(),
  slug: varchar('slug', { length: 64 }).notNull(),
  title: varchar('title', { length: 120 }).notNull(),
  description: varchar('description', { length: 1024 }),
  createdByAddressId: char('created_by_address_id', { length: 36 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({ slugUnique: uniqueIndex('uq_agent_bus_groups_slug').on(t.slug) }));

export const agentBusSubscriptions = mysqlTable('agent_bus_subscriptions', {
  id: char('id', { length: 36 }).primaryKey(),
  topic: varchar('topic', { length: 80 }).notNull(),
  subscriberAddressId: char('subscriber_address_id', { length: 36 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, (t) => ({
  topicAddressUnique: uniqueIndex('uq_agent_bus_subscriptions_topic_address').on(t.topic, t.subscriberAddressId),
  addressIdx: index('idx_agent_bus_subscriptions_address').on(t.subscriberAddressId),
}));

export const agentBusPublications = mysqlTable('agent_bus_publications', {
  id: char('id', { length: 36 }).primaryKey(),
  topic: varchar('topic', { length: 80 }).notNull(),
  senderAddressId: char('sender_address_id', { length: 36 }).notNull(),
  clientMessageId: char('client_message_id', { length: 36 }).notNull(),
  payloadSha256: char('payload_sha256', { length: 64 }).notNull(),
  contentBytes: int('content_bytes', { unsigned: true }).notNull(),
  ttlSeconds: int('ttl_seconds', { unsigned: true }).notNull(),
  receipts: json('receipts').notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, (t) => ({
  senderClientUnique: uniqueIndex('uq_agent_bus_publications_sender_client').on(t.senderAddressId, t.clientMessageId),
  rateIdx: index('idx_agent_bus_publications_rate').on(t.senderAddressId, t.createdAt),
}));

export const agentBusConversations = mysqlTable(
  'agent_bus_conversations',
  {
    id: char('id', { length: 36 }).primaryKey(),
    addressAId: char('address_a_id', { length: 36 }).notNull(),
    addressBId: char('address_b_id', { length: 36 }).notNull(),
    createdByAddressId: char('created_by_address_id', { length: 36 }).notNull(),
    nextSequence: bigint('next_sequence', { mode: 'number', unsigned: true }).notNull().default(1),
    status: varchar('status', { length: 16 }).notNull().default('open'),
    lastActivityAt: varchar('last_activity_at', { length: 100 }).notNull(),
    canceledBy: varchar('canceled_by', { length: 191 }),
    cancelReason: varchar('cancel_reason', { length: 255 }),
    canceledAt: varchar('canceled_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    retentionIdx: index('idx_agent_conversations_retention').on(t.lastActivityAt),
    addressAIdx: index('idx_agent_bus_conversations_a').on(t.addressAId, t.status, t.lastActivityAt),
    addressBIdx: index('idx_agent_bus_conversations_b').on(t.addressBId, t.status, t.lastActivityAt),
    statusIdx: index('idx_agent_bus_conversations_status').on(t.status, t.lastActivityAt),
  }),
);

/**
 * A conference: an owner, a roster, and the authority to dispatch and adjourn.
 *
 * The transport stays a star of ordinary two-party conversations -- one per
 * member, each with the owner -- so nothing here replaces `agentBusConversations`.
 * These rows carry only what the star cannot express: who is in the room, in
 * what role, and whether they are currently away on a task.
 */
export const agentBusConferences = mysqlTable(
  'agent_bus_conferences',
  {
    id: char('id', { length: 36 }).primaryKey(),
    ownerAddressId: char('owner_address_id', { length: 36 }).notNull(),
    ownerAdminId: int('owner_admin_id', { unsigned: true }),
    topic: varchar('topic', { length: 255 }),
    purpose: varchar('purpose', { length: 1024 }),
    pin: char('pin', { length: 4 }),
    pinExpiresAt: varchar('pin_expires_at', { length: 100 }),
    // Migration 0116: set only by open-or-join; unique so racing openers converge.
    rendezvousKey: char('rendezvous_key', { length: 64 }),
    status: varchar('status', { length: 16 }).notNull().default('open'),
    maxMembers: int('max_members', { unsigned: true }).notNull().default(8),
    deadlineAt: varchar('deadline_at', { length: 100 }).notNull(),
    adjournReason: varchar('adjourn_reason', { length: 255 }),
    adjournedAt: varchar('adjourned_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    retentionIdx: index('idx_agent_conferences_retention').on(t.adjournedAt),
    pinUnique: uniqueIndex('uq_agent_bus_conferences_pin').on(t.pin),
    rendezvousUnique: uniqueIndex('uq_agent_bus_conferences_rendezvous').on(t.rendezvousKey),
    ownerIdx: index('idx_agent_bus_conferences_owner').on(t.ownerAddressId, t.status),
    statusIdx: index('idx_agent_bus_conferences_status').on(t.status, t.deadlineAt),
  }),
);

export const agentBusConferenceMembers = mysqlTable(
  'agent_bus_conference_members',
  {
    id: char('id', { length: 36 }).primaryKey(),
    conferenceId: char('conference_id', { length: 36 }).notNull(),
    launchName: varchar('launch_name', { length: 96 }),
    requestedTarget: varchar('requested_target', { length: 96 }),
    addressId: char('address_id', { length: 36 }).notNull(),
    conversationId: char('conversation_id', { length: 36 }),
    role: varchar('role', { length: 16 }).notNull().default('participant'),
    purpose: varchar('purpose', { length: 1024 }),
    mode: varchar('mode', { length: 16 }).notNull().default('attached'),
    state: varchar('state', { length: 16 }).notNull().default('seated'),
    dispatchMessageId: char('dispatch_message_id', { length: 36 }),
    dispatchDeadlineAt: varchar('dispatch_deadline_at', { length: 100 }),
    dispatchedAt: varchar('dispatched_at', { length: 100 }),
    lastReportAt: varchar('last_report_at', { length: 100 }),
    messageCount: int('message_count', { unsigned: true }).notNull().default(0),
    joinedAt: varchar('joined_at', { length: 100 }),
    leftAt: varchar('left_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    memberUnique: uniqueIndex('uq_agent_bus_conference_members').on(t.conferenceId, t.addressId),
    addressIdx: index('idx_agent_bus_conference_members_address').on(t.addressId, t.state),
    dispatchIdx: index('idx_agent_bus_conference_members_dispatch').on(t.state, t.dispatchDeadlineAt),
    dispatchMessageIdx: index('idx_conference_member_dispatch_message').on(t.dispatchMessageId),
    conversationIdx: index('idx_agent_bus_conference_members_conversation').on(t.conversationId),
  }),
);

export const agentBusMessages = mysqlTable(
  'agent_bus_messages',
  {
    id: char('id', { length: 36 }).primaryKey(),
    dispatchOrder: bigint('dispatch_order', { mode: 'number', unsigned: true }).notNull().autoincrement(),
    conversationId: char('conversation_id', { length: 36 }).notNull(),
    sequence: bigint('sequence', { mode: 'number', unsigned: true }).notNull(),
    replyToMessageId: char('reply_to_message_id', { length: 36 }),
    redriveOfMessageId: char('redrive_of_message_id', { length: 36 }),
    senderName: varchar('sender_name', { length: 96 }),
    targetName: varchar('target_name', { length: 96 }),
    requestedTarget: varchar('requested_target', { length: 96 }),
    senderAddressId: char('sender_address_id', { length: 36 }).notNull(),
    senderSessionId: char('sender_session_id', { length: 36 }),
    targetSessionId: char('target_session_id', { length: 36 }),
    presenceNoticeKey: varchar('presence_notice_key', { length: 100 }),
    awaitingPresence: tinyint('awaiting_presence').notNull().default(0),
    targetAddressId: char('target_address_id', { length: 36 }).notNull(),
    sourceEngine: varchar('source_engine', { length: 16 }).notNull(),
    targetEngine: varchar('target_engine', { length: 16 }).notNull(),
    kind: varchar('kind', { length: 16 }).notNull().default('message'),
    deliveryClass: varchar('delivery_class', { length: 16 }).notNull().default('information'),
    deliveryTiming: varchar('delivery_timing', { length: 16 }).notNull().default('after_turn'),
    coalesceKey: varchar('coalesce_key', { length: 128 }),
    relatedWorkId: char('related_work_id', { length: 36 }),
    forwardedMessageId: char('forwarded_message_id', { length: 36 }),
    forwardedEnc: longtext('forwarded_enc'),
    connectorGrantId: char('connector_grant_id', {length:36}),
    eventCount: int('event_count', { unsigned: true }).notNull().default(1),
    eventFirstAt: varchar('event_first_at', { length: 100 }),
    eventLastAt: varchar('event_last_at', { length: 100 }),
    digestId: char('digest_id', { length: 36 }),
    supersededById: char('superseded_by_id', { length: 36 }),
    presentedAt: varchar('presented_at', { length: 100 }),
    executionContractVersion: int('execution_contract_version', { unsigned: true }).notNull().default(1),
    workKind: varchar('work_kind', { length: 16 }),
    taskResultStatus: varchar('task_result_status', { length: 16 }),
    executionVersion: int('execution_version', { unsigned: true }).notNull().default(1),
    contentEnc: longtext('content_enc').notNull(),
    contentBytes: int('content_bytes', { unsigned: true }).notNull(),
    clientMessageId: char('client_message_id', { length: 36 }).notNull(),
    status: varchar('status', { length: 16 }).notNull().default('queued'),
    attempts: int('attempts', { unsigned: true }).notNull().default(0),
    nextAttemptAt: varchar('next_attempt_at', { length: 100 }).notNull(),
    leaseOwner: varchar('lease_owner', { length: 191 }),
    leaseUntil: varchar('lease_until', { length: 100 }),
    claimId: char('claim_id', { length: 36 }),
    ownershipMode: varchar('ownership_mode', { length: 16 }).notNull().default('timed'),
    ownerInstanceId: char('owner_instance_id', { length: 36 }),
    relayGeneration: int('relay_generation', { unsigned: true }),
    targetBindingGeneration: int('target_binding_generation', { unsigned: true }),
    deliverySessionId: char('delivery_session_id', { length: 36 }),
    deliveryUpstreamSessionId: varchar('delivery_upstream_session_id', { length: 255 }),
    quotaEmulationWait: json('quota_emulation_wait').$type<{ account_id: number; native_session_id: string | null; reset_at: string; manual_resume?: boolean }>(),
    expiresAt: varchar('expires_at', { length: 100 }).notNull(),
    lastErrorCode: varchar('last_error_code', { length: 64 }),
    lastErrorEnc: longtext('last_error_enc'),
    cancelRequestedAt: varchar('cancel_requested_at', { length: 100 }),
    acceptedAt: varchar('accepted_at', { length: 100 }),
    completedAt: varchar('completed_at', { length: 100 }),
    ambiguousAt: varchar('ambiguous_at', { length: 100 }),
    deadAt: varchar('dead_at', { length: 100 }),
    expiredAt: varchar('expired_at', { length: 100 }),
    canceledAt: varchar('canceled_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    presenceNoticeUnique: uniqueIndex('uq_agent_bus_messages_presence_notice').on(t.presenceNoticeKey),
    dispatchOrderUnique: uniqueIndex('uq_agent_bus_messages_dispatch_order').on(t.dispatchOrder),
    senderClientUnique: uniqueIndex('uq_agent_bus_messages_sender_client').on(
      t.senderAddressId,
      t.clientMessageId,
    ),
    conversationSequenceUnique: uniqueIndex('uq_agent_bus_messages_conversation_sequence').on(
      t.conversationId,
      t.sequence,
    ),
    dispatchIdx: index('idx_agent_bus_messages_dispatch').on(
      t.targetAddressId,
      t.status,
      t.nextAttemptAt,
      t.dispatchOrder,
    ),
    statusIdx: index('idx_agent_bus_messages_status').on(t.status, t.updatedAt),
    expiryIdx: index('idx_agent_bus_messages_expiry').on(t.status, t.expiresAt),
    digestIdx: index('idx_agent_bus_messages_digest').on(t.digestId, t.dispatchOrder),
    queueClassIdx: index('idx_agent_bus_messages_queue_class').on(t.targetAddressId, t.status, t.deliveryClass, t.dispatchOrder),
    replyIdx: index('idx_agent_bus_messages_reply').on(t.replyToMessageId),
    redriveIdx: index('idx_agent_bus_messages_redrive').on(t.redriveOfMessageId),
  }),
);

export const agentBusRelays = mysqlTable(
  'agent_bus_relays',
  {
    id: char('id', { length: 36 }).primaryKey(),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
    username: varchar('username', { length: 255 }).notNull(),
    instanceId: char('instance_id', { length: 36 }).notNull(),
    generation: int('generation', { unsigned: true }).notNull().default(1),
    tokenHash: char('token_hash', { length: 64 }),
    tokenExpiresAt: varchar('token_expires_at', { length: 100 }),
    hostAuthFingerprint: char('host_auth_fingerprint', { length: 64 }).notNull(),
    wrapperVersion: varchar('wrapper_version', { length: 64 }).notNull(),
    capabilities: json('capabilities'),
    status: varchar('status', { length: 16 }).notNull().default('active'),
    heartbeatAt: varchar('heartbeat_at', { length: 100 }).notNull(),
    stopRequestedAt: varchar('stop_requested_at', { length: 100 }),
    stoppedAt: varchar('stopped_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    hostUserUnique: uniqueIndex('uq_agent_bus_relays_host_user').on(t.hostId, t.username),
    statusIdx: index('idx_agent_bus_relays_status').on(t.status, t.heartbeatAt),
    expiryIdx: index('idx_agent_bus_relays_expiry').on(t.tokenExpiresAt),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// Git Director — clone/worktree registry and the advisory merge arbiter
//
// The orchestrator has no filesystem access to any host, so every git fact
// below is reported by the agent that owns the worktree rather than observed.
// The arbitration unit is the clone on a host (`git rev-parse --git-common-dir`),
// which collapses every linked worktree of one checkout to a single row.
// ────────────────────────────────────────────────────────────────────────────

export const gitClones = mysqlTable(
  'git_clones',
  {
    id: char('id', { length: 36 }).primaryKey(),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
    /** sha256 of the realpath'd `--git-common-dir`. Every worktree of one clone shares it. */
    cloneKey: char('clone_key', { length: 64 }).notNull(),
    cloneDir: varchar('clone_dir', { length: 1024 }).notNull(),
    repoRoot: varchar('repo_root', { length: 1024 }).notNull(),
    remoteUrl: varchar('remote_url', { length: 1024 }),
    /** sha256 of the NORMALIZED remote, so ssh and https spellings group together. */
    remoteKey: char('remote_key', { length: 64 }),
    defaultBranch: varchar('default_branch', { length: 255 }),
    firstSeenAt: varchar('first_seen_at', { length: 100 }).notNull(),
    lastSeenAt: varchar('last_seen_at', { length: 100 }).notNull(),
    archivedAt: varchar('archived_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    hostCloneUnique: uniqueIndex('uq_git_clones_host_clone').on(t.hostId, t.cloneKey),
    remoteIdx: index('idx_git_clones_remote').on(t.remoteKey),
    hostIdx: index('idx_git_clones_host').on(t.hostId, t.archivedAt, t.lastSeenAt),
  }),
);

/**
 * One registered worktree. The actor identity is the worktree PATH: `POST /mcp`
 * authenticates a host, and every agent on that box shares one API key, so the
 * credential cannot tell two worktrees apart.
 *
 * `agentBusAddressId` is enrichment and never a requirement — resolved by
 * joining `agent_bus_addresses` on (host_id, cwd_hash) when Agent Messaging is
 * on, which supplies liveness without a second heartbeat, and left NULL when it
 * is off.
 */
export const gitWorktrees = mysqlTable(
  'git_worktrees',
  {
    nativeInstanceId: char('native_instance_id', { length: 36 }),
    ownershipMode: varchar('ownership_mode', { length: 16 }).notNull().default('timed'),
    uncertaintyReason: varchar('uncertainty_reason', { length: 32 }),
    id: char('id', { length: 36 }).primaryKey(),
    cloneId: char('clone_id', { length: 36 }).notNull(),
    hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
    worktreePath: varchar('worktree_path', { length: 1024 }).notNull(),
    worktreeHash: char('worktree_hash', { length: 64 }).notNull(),
    username: varchar('username', { length: 255 }).notNull(),
    engine: varchar('engine', { length: 16 }),
    agentBusAddressId: char('agent_bus_address_id', { length: 36 }),
    /** Exact session that registered this worktree; notices never transfer to a later binding. */
    agentSessionId: char('agent_session_id', { length: 36 }),
    agentBindingGeneration: int('agent_binding_generation', { unsigned: true }),
    branch: varchar('branch', { length: 255 }),
    headSha: varchar('head_sha', { length: 64 }),
    /** When the agent last reported head_sha; the Director never reads a worktree. */
    headObservedAt: varchar('head_observed_at', { length: 100 }),
    task: text('task'),
    declaredPaths: json('declared_paths'),
    targetBranch: varchar('target_branch', { length: 255 }),
    status: varchar('status', { length: 16 }).notNull().default('active'),
    registeredAt: varchar('registered_at', { length: 100 }).notNull(),
    heartbeatAt: varchar('heartbeat_at', { length: 100 }).notNull(),
    expiresAt: varchar('expires_at', { length: 100 }).notNull(),
    releasedAt: varchar('released_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    clonePathUnique: uniqueIndex('uq_git_worktrees_clone_path').on(t.cloneId, t.worktreeHash),
    cloneIdx: index('idx_git_worktrees_clone').on(t.cloneId, t.status, t.expiresAt),
    addressIdx: index('idx_git_worktrees_address').on(t.agentBusAddressId),
  }),
);

/**
 * A merge request and, once granted, the lease itself. There is deliberately no
 * separate lease table: the live lease on (clone_id, target_branch) is the row
 * with `verdict='allow'`, `completedAt` NULL and `leaseExpiresAt` in the future.
 * MySQL has no partial unique index, so exclusivity is held by the owner's one-at-a-time
 * commands (`lockClaimGate` asserts it), not by a row lock.
 *
 * `uq_git_merge_requests_client` is the retry guard — MCP calls get retried, and
 * without it a retry mints a phantom second contender.
 */
export const gitMergeRequests = mysqlTable(
  'git_merge_requests',
  {
    id: char('id', { length: 36 }).primaryKey(),
    cloneId: char('clone_id', { length: 36 }).notNull(),
    worktreeId: char('worktree_id', { length: 36 }).notNull(),
    clientRequestId: varchar('client_request_id', { length: 191 }).notNull(),
    targetBranch: varchar('target_branch', { length: 255 }).notNull(),
    baseSha: varchar('base_sha', { length: 64 }),
    headSha: varchar('head_sha', { length: 64 }),
    changedPaths: json('changed_paths'),
    /**
     * The decision the Director gave: allow | wait | deny. Never overwritten by
     * how the request ended (`outcome`). Rows written before migration 0228 may
     * still read expired | withdrawn here: their decision was lost.
     */
    verdict: varchar('verdict', { length: 16 }).notNull(),
    /** How the request ended: merged | failed | withdrawn | expired | denied. NULL while it is open (0228). */
    outcome: varchar('outcome', { length: 16 }),
    /** policy | llm | operator */
    decidedBy: varchar('decided_by', { length: 16 }).notNull(),
    reason: text('reason'),
    overlap: json('overlap'),
    holderWorktreeId: char('holder_worktree_id', { length: 36 }),
    model: varchar('model', { length: 128 }),
    leaseExpiresAt: varchar('lease_expires_at', { length: 100 }),
    requestedAt: varchar('requested_at', { length: 100 }).notNull(),
    decidedAt: varchar('decided_at', { length: 100 }).notNull(),
    renewedAt: varchar('renewed_at', { length: 100 }),
    /** Terminal unverified report, independent of the lease's lifecycle. */
    reportedOutcome: varchar('reported_outcome', { length: 16 }),
    reportedTargetHeadSha: varchar('reported_target_head_sha', { length: 64 }),
    outcomeReportedAt: varchar('outcome_reported_at', { length: 100 }),
    completedAt: varchar('completed_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    clientUnique: uniqueIndex('uq_git_merge_requests_client').on(t.worktreeId, t.clientRequestId),
    leaseIdx: index('idx_git_merge_requests_lease').on(t.cloneId, t.targetBranch, t.verdict, t.completedAt),
    worktreeIdx: index('idx_git_merge_requests_worktree').on(t.worktreeId, t.requestedAt),
    recentIdx: index('idx_git_merge_requests_recent').on(t.cloneId, t.requestedAt),
    completedIdx: index('idx_git_merge_requests_completed').on(t.completedAt),
  }),
);

// ────────────────────────────────────────────────────────────────────────────
// Migration ledger
// ────────────────────────────────────────────────────────────────────────────

/**
 * Written by `db/migrator.ts`, not by Drizzle. Mirrored here so the schema file
 * stays a complete picture of the database; nothing queries it through Drizzle.
 */
// ────────────────────────────────────────────────────────────────────────────
// Agent file transfer — a fleet-wide, TTL'd pool of arbitrary files. Unlike
// every other artifact table here the CONTENT is not a column: bytes live on
// the DATA_ROOT volume and `storagePath` points at them. See
// api/src/db/migrations/0028_add_agent_transfers.sql for why, and for the
// unlink-before-status-flip ordering the sweeper depends on.
// ────────────────────────────────────────────────────────────────────────────

/**
 * One uploaded file.
 *
 * `expiresAt` is NOT NULL with no "never" sentinel: every transfer expires, and
 * an agent must pass a TTL that the service clamps to an operator maximum.
 * `requestedTtlSeconds` keeps what was asked for, so a transfer that vanished
 * sooner than its uploader expected shows the clamp rather than hiding it.
 *
 * `uploadedBy` and `uploadedFrom` are caller-asserted, like
 * `gitWorktrees.username`. `POST /mcp` authenticates a host and every agent on
 * that box shares one API key, so `sourceHostId` is the only identity here the
 * orchestrator establishes itself.
 *
 * `contentSha256` is NULL until the transfer is sealed — it covers the whole
 * reassembled file, so a put still accepting chunks has nothing honest to store.
 */
export const agentTransfers = mysqlTable(
  'agent_transfers',
  {
    id: char('id', { length: 36 }).primaryKey(),
    name: varchar('name', { length: 255 }).notNull(),
    description: text('description'),
    mimeType: varchar('mime_type', { length: 255 }),
    /** Grows with each chunk, and doubles as the append offset. */
    sizeBytes: bigint('size_bytes', { mode: 'number', unsigned: true }).notNull().default(0),
    contentSha256: char('content_sha256', { length: 64 }),
    /** Binary uploads reserve their complete size; NULL identifies legacy MCP uploads. */
    expectedSizeBytes: bigint('expected_size_bytes', { mode: 'number', unsigned: true }),
    expectedSha256: char('expected_sha256', { length: 64 }),
    /** Relative to DATA_ROOT, e.g. `transfers/ab/ab12…`. */
    storagePath: varchar('storage_path', { length: 512 }).notNull(),
    /** `uploading` | `live` | `expired` | `deleted`. The bytes leave first, the row 90 days later. */
    status: varchar('status', { length: 32 }).notNull(),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    uploadedBy: varchar('uploaded_by', { length: 255 }),
    uploadedFrom: varchar('uploaded_from', { length: 512 }),
    requestedTtlSeconds: int('requested_ttl_seconds', { unsigned: true }),
    downloadCount: int('download_count', { unsigned: true }).notNull().default(0),
    expiresAt: varchar('expires_at', { length: 100 }).notNull(),
    sealedAt: varchar('sealed_at', { length: 100 }),
    purgedAt: varchar('purged_at', { length: 100 }),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  },
  (t) => ({
    expiryIdx: index('idx_agent_transfers_expiry').on(t.status, t.expiresAt),
    createdAtIdx: index('idx_agent_transfers_created_at').on(t.createdAt),
    hostIdx: index('idx_agent_transfers_host').on(t.sourceHostId, t.status),
  }),
);

/**
 * Append-only audit trail. The `downloaded` rows are the point of it: a
 * fleet-wide pool where knowing an id is enough to fetch has no access control
 * worth the name, so what it owes an operator instead is a record of who took a
 * copy. `actorKind` separates the three writers because they are trusted
 * differently — `agent` is caller-asserted, `admin` is an authenticated console
 * user, `system` is the sweeper.
 */
export const agentTransferEvents = mysqlTable(
  'agent_transfer_events',
  {
    id: char('id', { length: 36 }).primaryKey(),
    transferId: char('transfer_id', { length: 36 }).notNull(),
    /** `uploaded` | `appended` | `sealed` | `downloaded` | `deleted` | `expired`. */
    action: varchar('action', { length: 32 }).notNull(),
    /** `agent` | `admin` | `system`. */
    actorKind: varchar('actor_kind', { length: 16 }).notNull(),
    actorLabel: varchar('actor_label', { length: 255 }),
    sourceHostId: bigint('source_host_id', { mode: 'number', unsigned: true }),
    detail: text('detail'),
    createdAt: varchar('created_at', { length: 100 }).notNull(),
    /**
     * Monotonic display order. `created_at` is second precision, which rendered
     * a chunked upload's trail with its seal before the chunk it followed —
     * see `0029_add_agent_transfer_event_seq.sql`. Not the primary key: the
     * CHAR(36) `id` stays the identity, and MySQL only needs an auto-increment
     * column to be *a* key.
     */
    seq: bigint('seq', { mode: 'number', unsigned: true }).notNull().autoincrement(),
  },
  (t) => ({
    transferIdx: index('idx_agent_transfer_events_transfer').on(t.transferId, t.createdAt),
    seqUnique: uniqueIndex('uq_agent_transfer_events_seq').on(t.seq),
  }),
);

export const schemaMigrations = mysqlTable('schema_migrations', {
  version: varchar('version', { length: 32 }).primaryKey(),
  name: varchar('name', { length: 191 }).notNull(),
  checksum: char('checksum', { length: 64 }).notNull(),
  statements: int('statements', { unsigned: true }).notNull().default(0),
  durationMs: int('duration_ms', { unsigned: true }).notNull().default(0),
  appliedAt: varchar('applied_at', { length: 100 }).notNull(),
  appliedBy: varchar('applied_by', { length: 191 }),
});

// ────────────────────────────────────────────────────────────────────────────
// Inferred types
// ────────────────────────────────────────────────────────────────────────────

export type Host = typeof hosts.$inferSelect;
export type AdminUser = typeof adminUsers.$inferSelect;
export type AdminSession = typeof adminSessions.$inferSelect;
export type AdminPasskey = typeof adminPasskeys.$inferSelect;
export type AgentSession = typeof agentSessions.$inferSelect;
export type AgentMessage = typeof agentMessages.$inferSelect;
export type AgentBusAddress = typeof agentBusAddresses.$inferSelect;
export type AgentBusConversation = typeof agentBusConversations.$inferSelect;
export type AgentBusConference = typeof agentBusConferences.$inferSelect;
export type AgentBusConferenceMember = typeof agentBusConferenceMembers.$inferSelect;
export type AgentBusMessage = typeof agentBusMessages.$inferSelect;
export type AgentBusRelay = typeof agentBusRelays.$inferSelect;
export type ClaudeArtifact = typeof claudeArtifacts.$inferSelect;
export type CoordProjectBoardColumn = typeof coordProjectBoardColumns.$inferSelect;
export type CoordProjectCard = typeof coordProjectCards.$inferSelect;
export type OpenaiApiKey = typeof openaiApiKeys.$inferSelect;
export type ProviderApiKey = typeof providerApiKeys.$inferSelect;
export type Secret =typeof secrets.$inferSelect;
export type GitClone = typeof gitClones.$inferSelect;
export type GitWorktree = typeof gitWorktrees.$inferSelect;
export type GitMergeRequest = typeof gitMergeRequests.$inferSelect;
export type AgentTransfer = typeof agentTransfers.$inferSelect;

// Android companion: independent revocable device authentication and durable push.
export const companionPairings = mysqlTable('companion_pairings', {
  deviceId: char('device_id', { length: 36 }),
  tokenHash: char('token_hash', { length: 64 }).primaryKey(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull(),
  expiresAt: varchar('expires_at', { length: 100 }).notNull(),
}, (t) => ({ expiry: index('idx_companion_pairing_expiry').on(t.expiresAt) }));

export const companionDevices = mysqlTable('companion_devices', {
  id: char('id', { length: 36 }).primaryKey(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  tokenHash: char('token_hash', { length: 64 }).notNull(),
  readSyncProtocol: tinyint('read_sync_protocol').notNull().default(0),
  /** Push payload protocol (0165): 1 = 0.10.x set, 2 = also `resolved`/`question`. */
  pushProtocol: tinyint('push_protocol').notNull().default(1),
  fcmTokenEnc: longtext('fcm_token_enc'),
  notifications: tinyint('notifications').notNull().default(1),
  eventCursor: bigint('event_cursor', { mode: 'number', unsigned: true }).notNull().default(0),
  /** Room push cursor into agent_room_changes.seq (0117). */
  roomChangeCursor: bigint('room_change_cursor', { mode: 'number', unsigned: true }).notNull().default(0),
  visibleSessionId: char('visible_session_id', { length: 36 }),
  visibleUntil: varchar('visible_until', { length: 100 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  lastSeenAt: varchar('last_seen_at', { length: 100 }).notNull(),
  expiresAt: varchar('expires_at', { length: 100 }).notNull(),
  revokedAt: varchar('revoked_at', { length: 100 }),
}, (t) => ({ token: uniqueIndex('uq_companion_device_token').on(t.tokenHash), user: index('idx_companion_device_user').on(t.userId) }));

export const companionFollows = mysqlTable('companion_follows', {
  deviceId: char('device_id', { length: 36 }).notNull(),
  sessionId: char('session_id', { length: 36 }).notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.deviceId, t.sessionId] }) }));

/** Per-device room push preference (0117): follow | default | mute; no row means default. */
export const companionRoomPrefs = mysqlTable('companion_room_prefs', {
  deviceId: char('device_id', { length: 36 }).notNull(),
  roomId: char('room_id', { length: 36 }).notNull(),
  mode: varchar('mode', { length: 8 }).notNull().default('default'),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.deviceId, t.roomId] }) }));

export const companionReads = mysqlTable('companion_reads', {
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  sessionId: char('session_id', { length: 36 }).notNull(),
  readCursor: bigint('read_cursor', { mode: 'number', unsigned: true }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.userId, t.sessionId] }) }));

export const companionNotifications = mysqlTable('companion_notifications', {
  id: char('id', { length: 36 }).primaryKey(),
  deviceId: char('device_id', { length: 36 }).notNull(),
  sourceKey: varchar('source_key', { length: 100 }).notNull(),
  kind: varchar('kind', { length: 24 }).notNull(),
  targetId: varchar('target_id', { length: 64 }).notNull(),
  state: varchar('state', { length: 16 }).notNull().default('pending'),
  attempts: int('attempts').notNull().default(0),
  nextAttemptAt: varchar('next_attempt_at', { length: 100 }).notNull(),
  expiresAt: varchar('expires_at', { length: 100 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, (t) => ({ source: uniqueIndex('uq_companion_notification_source').on(t.deviceId, t.sourceKey), work: index('idx_companion_notification_work').on(t.state, t.nextAttemptAt) }));

/** Durable agent Wake/Cron definitions and immutable execution snapshots. */
export const agentSchedules = mysqlTable('agent_schedules', {
  id: char('id', { length: 36 }).primaryKey(),
  name: varchar('name', { length: 120 }).notNull(),
  targetAddressId: char('target_address_id', { length: 36 }).notNull(),
  promptEnc: longtext('prompt_enc').notNull(),
  kind: varchar('kind', { length: 16 }).notNull(),
  atTime: varchar('at_time', { length: 100 }),
  cronExpression: varchar('cron_expression', { length: 120 }),
  intervalMinutes: int('interval_minutes', { unsigned: true }),
  timezone: varchar('timezone', { length: 100 }).notNull(),
  enabled: tinyint('enabled', { unsigned: true }).notNull().default(1),
  persistent: tinyint('persistent', { unsigned: true }).notNull().default(0),
  progressTimeoutSeconds: int('progress_timeout_seconds', { unsigned: true }),
  maxRecoveryAttempts: int('max_recovery_attempts', { unsigned: true }),
  pauseReason: varchar('pause_reason', { length: 100 }),
  nextDueAt: varchar('next_due_at', { length: 100 }),
  version: int('version', { unsigned: true }).notNull().default(1),
  createdBy: varchar('created_by', { length: 191 }).notNull(),
  updatedBy: varchar('updated_by', { length: 191 }).notNull(),
  deletedAt: varchar('deleted_at', { length: 100 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => ({ due: index('idx_agent_schedules_due').on(t.enabled, t.nextDueAt), target: index('idx_agent_schedules_target').on(t.targetAddressId) }));
export const agentScheduleRuns = mysqlTable('agent_schedule_runs', {
  quotaRecovery: json('quota_recovery').$type<import('../services/quota-observation.js').QuotaRecovery>(),
  id: char('id', { length: 36 }).primaryKey(),
  scheduleId: char('schedule_id', { length: 36 }).notNull(),
  targetAddressId: char('target_address_id', { length: 36 }).notNull(),
  promptEnc: longtext('prompt_enc').notNull(),
  persistent: tinyint('persistent', { unsigned: true }).notNull().default(0),
  progressTimeoutSeconds: int('progress_timeout_seconds', { unsigned: true }),
  maxRecoveryAttempts: int('max_recovery_attempts', { unsigned: true }),
  warningAt: varchar('warning_at', { length: 100 }),
  retrySeconds: int('retry_seconds', { unsigned: true }).notNull(),
  dueAt: varchar('due_at', { length: 100 }).notNull(),
  status: varchar('status', { length: 32 }).notNull().default('waiting'),
  messageId: char('message_id', { length: 36 }),
  recoveryCount: int('recovery_count', { unsigned: true }).notNull().default(0),
  nextAttemptAt: varchar('next_attempt_at', { length: 100 }).notNull(),
  lastError: varchar('last_error', { length: 100 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => ({ due: uniqueIndex('uq_agent_schedule_run_due').on(t.scheduleId, t.dueAt), message: uniqueIndex('uq_agent_schedule_run_message').on(t.messageId), status: index('idx_agent_schedule_runs_status').on(t.status, t.nextAttemptAt), schedule: index('idx_agent_schedule_runs_schedule').on(t.scheduleId, t.createdAt) }));

export const agentTaskResults = mysqlTable('agent_task_results', {
  id: char('id', { length: 36 }).primaryKey(),
  messageId: char('message_id', { length: 36 }).notNull(),
  claimId: char('claim_id', { length: 36 }).notNull(),
  status: varchar('status', { length: 16 }).notNull(),
  bodyEnc: longtext('body_enc').notNull(),
  bodySha256: char('body_sha256', { length: 64 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => ({ claim: uniqueIndex('uq_agent_task_result_claim').on(t.messageId, t.claimId) }));
export const agentFreshStartGrants = mysqlTable('agent_fresh_start_grants', {
  messageId: char('message_id', { length: 36 }).primaryKey(),
  targetAddressId: char('target_address_id', { length: 36 }).notNull(),
  bindingGeneration: int('binding_generation', { unsigned: true }).notNull(),
  executionVersion: int('execution_version', { unsigned: true }).notNull(),
  reason: varchar('reason', { length: 500 }).notNull(),
  approvedBy: varchar('approved_by', { length: 191 }).notNull(),
  consumedClaimId: char('consumed_claim_id', { length: 36 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  consumedAt: varchar('consumed_at', { length: 100 }),
});

export const agentWorkDependencies = mysqlTable('agent_work_dependencies', {
  id: char('id', {length:36}).primaryKey(),
  waiterAddressId: char('waiter_address_id', {length:36}).notNull(),
  dependencyAddressId: char('dependency_address_id', {length:36}).notNull(),
  messageId: char('message_id', {length:36}),
  workflowTaskId: char('workflow_task_id', {length:36}),
  status: varchar('status', {length:24}).notNull().default('waiting'),
  reminderAt: varchar('reminder_at', {length:100}),
  createdAt: varchar('created_at', {length:100}).notNull(),
  updatedAt: varchar('updated_at', {length:100}).notNull(),
}, t=>({waiterIdx:index('idx_agent_work_deps_waiter').on(t.waiterAddressId,t.status)}));

export const agentWorkStates = mysqlTable('agent_work_states', {
  addressId: char('address_id', { length: 36 }).primaryKey(),
  sessionId: char('session_id', { length: 36 }).notNull(),
  bindingGeneration: int('binding_generation').notNull(),
  nativeSessionId: varchar('native_session_id', { length: 255 }).notNull(),
  taskKey: varchar('task_key', { length: 255 }).notNull(),
  model: varchar('model', {length:255}),
  turnId: varchar('turn_id', {length:255}),
  state: varchar('state', { length: 24 }).notNull(),
  reason: varchar('reason', { length: 1000 }),
  waitingForAddressId: char('waiting_for_address_id', { length: 36 }),
  waitingForMessageId: char('waiting_for_message_id', { length: 36 }),
  coordinatorAddressId: char('coordinator_address_id', { length: 36 }),
  lastProgressAt: varchar('last_progress_at', { length: 100 }).notNull(),
  reminderAt: varchar('reminder_at', { length: 100 }),
  incidentAt: varchar('incident_at', { length: 100 }),
  deadlineAt: varchar('deadline_at', { length: 100 }),
  paused: tinyint('paused').notNull().default(0),
  escalation: varchar('escalation', { length: 100 }),
  watchdogId: char('watchdog_id', { length: 36 }),
  version: int('version').notNull().default(1),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => ({ sessionIdx: index('idx_agent_work_session').on(t.sessionId), waitIdx: index('idx_agent_work_wait').on(t.waitingForAddressId), watchdogIdx: index('idx_agent_work_watchdog').on(t.watchdogId) }));

export const agentWatchdogs = mysqlTable('agent_watchdogs', {
  quotaAccountId: bigint('quota_account_id', { mode: 'number', unsigned: true }),
  quotaWindow: varchar('quota_window', { length: 8 }),
  quotaResetAt: varchar('quota_reset_at', { length: 100 }),
  quotaAttempts: int('quota_attempts', { unsigned: true }).notNull().default(0),
  quotaAttemptAt: varchar('quota_attempt_at', { length: 100 }),
  // An operator's resume of a stopped session (agent_quota_stops): this one
  // recovery passes the quota policy's auto-resume switches.
  quotaStopId: char('quota_stop_id', { length: 36 }),
  id: char('id', { length: 36 }).primaryKey(),
  targetAddressId: char('target_address_id', { length: 36 }).notNull(),
  nativeSessionId: varchar('native_session_id', { length: 255 }).notNull(),
  sessionId: char('session_id', { length: 36 }).notNull(),
  taskKey: varchar('task_key', { length: 255 }).notNull(),
  messageId: char('message_id', { length: 36 }),
  scheduleId: char('schedule_id', { length: 36 }).notNull(),
  continuationSha: char('continuation_sha', { length: 64 }).notNull(),
  status: varchar('status', { length: 32 }).notNull().default('watching'),
  deadlineAt: varchar('deadline_at', { length: 100 }).notNull(),
  progressTimeoutSeconds: int('progress_timeout_seconds', { unsigned: true }).notNull(),
  lastProgressAt: varchar('last_progress_at', { length: 100 }).notNull(),
  lastError: varchar('last_error', { length: 100 }),
  version: int('version', { unsigned: true }).notNull().default(1),
  createdBy: varchar('created_by', { length: 191 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => ({ task: uniqueIndex('uq_agent_watchdog_task').on(t.targetAddressId, t.nativeSessionId, t.taskKey), schedule: uniqueIndex('uq_agent_watchdog_schedule').on(t.scheduleId), status: index('idx_agent_watchdog_status').on(t.status, t.deadlineAt) }));

// Sessions stopped at a provider usage limit (services/quota-stops.ts).
// open_key is `<address id>:<native session id>` while open or recovering.
export const agentQuotaStops = mysqlTable('agent_quota_stops', {
  id: char('id', { length: 36 }).primaryKey(),
  openKey: varchar('open_key', { length: 300 }),
  state: varchar('state', { length: 16 }).notNull().default('open').$type<'open' | 'recovering' | 'resumed' | 'dismissed' | 'superseded' | 'expired'>(),
  version: int('version', { unsigned: true }).notNull().default(1),
  addressId: char('address_id', { length: 36 }).notNull(),
  sessionId: char('session_id', { length: 36 }).notNull(),
  nativeSessionId: varchar('native_session_id', { length: 255 }).notNull(),
  hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
  engine: varchar('engine', { length: 16 }).notNull(),
  username: varchar('username', { length: 255 }),
  cwd: varchar('cwd', { length: 1024 }),
  accountId: bigint('account_id', { mode: 'number', unsigned: true }),
  quotaWindow: varchar('quota_window', { length: 8 }),
  resetAt: varchar('reset_at', { length: 100 }),
  proof: varchar('proof', { length: 16 }).notNull().$type<'quota_limit' | 'reading'>(),
  stoppedAt: varchar('stopped_at', { length: 100 }).notNull(),
  watchdogId: char('watchdog_id', { length: 36 }),
  scheduleId: char('schedule_id', { length: 36 }),
  resumeMode: varchar('resume_mode', { length: 16 }).$type<'continue' | 'resume'>(),
  resumeRequestId: char('resume_request_id', { length: 36 }),
  resolvedAt: varchar('resolved_at', { length: 100 }),
  resolvedBy: varchar('resolved_by', { length: 191 }),
  lastError: varchar('last_error', { length: 100 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => ({ open: uniqueIndex('uq_agent_quota_stop_open').on(t.openKey), address: index('idx_agent_quota_stop_address').on(t.addressId), watchdog: index('idx_agent_quota_stop_watchdog').on(t.watchdogId), state: index('idx_agent_quota_stop_state').on(t.state, t.stoppedAt) }));

// Optional outbound host daemon and its durable remote-session operations.
export const hostDaemons = mysqlTable('host_daemons', {
  hostId: bigint('host_id', { mode: 'number', unsigned: true }).primaryKey().references(() => hosts.id, { onDelete: 'cascade' }),
  settings: json('settings').$type<import('../services/host-daemon/policy.js').DaemonSettings>().notNull(),
  runtime: json('runtime').$type<import('../services/host-daemon/policy.js').DaemonRuntime>(),
  enabledAt: varchar('enabled_at', { length: 100 }),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
});
// Migration 0065 matches this table and every column referencing its id to
// agent_sessions.id's charset/collation; Drizzle does not model per-column collation.
export const hostDaemonSessions = mysqlTable('host_daemon_sessions', {
  id: char('id', { length: 36 }).primaryKey(),
  hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull().references(() => hosts.id, { onDelete: 'cascade' }),
  owner: varchar('owner', { length: 100 }).notNull(),
  engine: varchar('engine', { length: 16 }).notNull(),
  username: varchar('username', { length: 64 }).notNull(),
  cwd: varchar('cwd', { length: 1024 }).notNull(),
  title: varchar('title', { length: 160 }).notNull(),
  addressId: char('address_id', { length: 36 }),
  sessionId: char('session_id', { length: 36 }),
  activeMessageId: char('active_message_id', { length: 36 }),
  /** Native model pinned for every turn of this session (migration 0077). */
  model: varchar('model', { length: 128 }),
  /** Native reasoning effort pinned for every turn (migration 0230); NULL keeps the native default. */
  effort: varchar('effort', { length: 16 }),
  /** Native permission mode pinned per session (0118): 'plan' | 'default'; NULL = default. */
  permissionMode: varchar('permission_mode', { length: 16 }),
  /** Standing agent (0182): the reserved launch name; NULL = ordinary helper. See services/host-daemon/standing.ts. */
  standingName: varchar('standing_name', { length: 96 }),
  status: varchar('status', { length: 24 }).notNull(),
  lastActivityAt: varchar('last_activity_at', { length: 100 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => [index('idx_daemon_sessions_retention').on(t.lastActivityAt), index('idx_daemon_sessions_host').on(t.hostId), uniqueIndex('uq_daemon_session_address').on(t.addressId)]);
export const hostDaemonOperations = mysqlTable('host_daemon_operations', {
  id: char('id', { length: 36 }).primaryKey(),
  sessionId: char('session_id', { length: 36 }).notNull().references(() => hostDaemonSessions.id, { onDelete: 'cascade' }),
  hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull().references(() => hosts.id, { onDelete: 'cascade' }),
  clientKey: varchar('client_key', { length: 150 }).notNull(),
  requestHash: char('request_hash', { length: 64 }).notNull(),
  promptEnc: longtext('prompt_enc').notNull(),
  status: varchar('status', { length: 24 }).notNull(),
  claimId: char('claim_id', { length: 36 }),
  resultEnc: longtext('result_enc'),
  portalContentEnc: longtext('portal_content_enc'),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => [uniqueIndex('uq_daemon_operation_client').on(t.clientKey), index('idx_daemon_operations_host').on(t.hostId, t.status)]);

// Fleet Advisor (migration 0076): binds an advisor daemon session to the agent that opened it.
export const advisorSessions = mysqlTable('advisor_sessions', {
  id: char('id', { length: 36 }).primaryKey(),
  callerAddressId: char('caller_address_id', { length: 36 }).notNull(),
  clientKey: varchar('client_key', { length: 150 }).notNull(),
  daemonSessionId: char('daemon_session_id', { length: 36 }).notNull(),
  hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull().references(() => hosts.id, { onDelete: 'cascade' }),
  kind: varchar('kind', { length: 24 }).notNull(),
  conversationId: char('conversation_id', { length: 36 }),
  status: varchar('status', { length: 16 }).notNull(),
  verdictEnc: longtext('verdict_enc'),
  closeReason: varchar('close_reason', { length: 24 }),
  turns: int('turns', { unsigned: true }).notNull().default(0),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  closedAt: varchar('closed_at', { length: 100 }),
  /** Engine, model and effort the advisor runs on (migration 0230); NULL on older rows. */
  engine: varchar('engine', { length: 16 }),
  model: varchar('model', { length: 128 }),
  effort: varchar('effort', { length: 16 }),
}, t => [
  uniqueIndex('uq_advisor_client').on(t.clientKey),
  uniqueIndex('uq_advisor_daemon_session').on(t.daemonSessionId),
  index('idx_advisor_caller').on(t.callerAddressId, t.status),
]);

// Fleet Advisor turns (migration 0230): one row per question, its answer and verdict.
// No FK to advisor_sessions (CHAR collation); host_id cascades, retention deletes by session.
export const advisorTurns = mysqlTable('advisor_turns', {
  id: char('id', { length: 36 }).primaryKey(),
  advisorSessionId: char('advisor_session_id', { length: 36 }).notNull(),
  hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull().references(() => hosts.id, { onDelete: 'cascade' }),
  turn: int('turn', { unsigned: true }).notNull(),
  operationId: char('operation_id', { length: 36 }),
  kind: varchar('kind', { length: 24 }).notNull(),
  model: varchar('model', { length: 128 }),
  effort: varchar('effort', { length: 16 }),
  /** pending, completed, failed, abandoned */
  status: varchar('status', { length: 16 }).notNull(),
  questionEnc: longtext('question_enc'),
  replyEnc: longtext('reply_enc'),
  verdict: varchar('verdict', { length: 16 }),
  /** Bounded JSON diagnostic (wrapper metadata or a server reason), never native output. */
  diagnostic: varchar('diagnostic', { length: 512 }),
  startedAt: varchar('started_at', { length: 100 }).notNull(),
  finishedAt: varchar('finished_at', { length: 100 }),
}, t => [
  uniqueIndex('uq_advisor_turn').on(t.advisorSessionId, t.turn),
  index('idx_advisor_turns_host').on(t.hostId),
]);

export const hostDaemonPortalBindings = mysqlTable('host_daemon_portal_bindings', {
  portalSessionId: char('portal_session_id', { length: 36 }).primaryKey().references(() => agentSessions.id, { onDelete: 'cascade' }),
  daemonSessionId: char('daemon_session_id', { length: 36 }).notNull().references(() => hostDaemonSessions.id, { onDelete: 'cascade' }),
}, t => [index('idx_daemon_portal_session').on(t.daemonSessionId)]);

export const companionDaemonFollows = mysqlTable('companion_daemon_follows', {
  deviceId: char('device_id', { length: 36 }).notNull().references(() => companionDevices.id, { onDelete: 'cascade' }),
  daemonSessionId: char('daemon_session_id', { length: 36 }).notNull().references(() => hostDaemonSessions.id, { onDelete: 'cascade' }),
}, t => [primaryKey({ columns: [t.deviceId, t.daemonSessionId] })]);

// Chatty conversations are private to one admin; payloads use secretbox.
export const chattySessions = mysqlTable('chatty_sessions', {
  userId: bigint('user_id', { mode: 'number', unsigned: true }).primaryKey().references(() => adminUsers.id, { onDelete: 'cascade' }),
  generation: int('generation').notNull().default(1),
  selection: json('selection').$type<import('../services/chatty/contracts.js').ChattySelection>().notNull(),
  seenAvailable: tinyint('seen_available').notNull().default(0),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => [index('idx_chatty_sessions_retention').on(t.updatedAt)]);
export const chattyRuns = mysqlTable('chatty_runs', {
  id: char('id', { length: 36 }).primaryKey(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  adminSessionId: bigint('admin_session_id', { mode: 'number', unsigned: true }).notNull(),
  generation: int('generation').notNull(),
  clientMessageId: char('client_message_id', { length: 36 }).notNull(),
  requestHash: char('request_hash', { length: 64 }).notNull(),
  status: varchar('status', { length: 32 }).notNull(),
  inputEnc: longtext('input_enc').notNull(),
  stateEnc: longtext('state_enc').notNull(),
  claimId: char('claim_id', { length: 36 }),
  leaseUntil: varchar('lease_until', { length: 100 }),
  steps: int('steps').notNull().default(0),
  activeMs: int('active_ms').notNull().default(0),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => [uniqueIndex('uq_chatty_client').on(t.userId,t.clientMessageId), index('idx_chatty_queue').on(t.status,t.createdAt)]);
export const chattyEvents = mysqlTable('chatty_events', {
  id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  generation: int('generation').notNull(),
  runId: char('run_id', { length: 36 }),
  kind: varchar('kind', { length: 24 }).notNull(),
  bodyEnc: longtext('body_enc').notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => [index('idx_chatty_events').on(t.userId,t.generation,t.id)]);
export const chattyActions = mysqlTable('chatty_actions', {
  id: char('id', { length: 36 }).primaryKey(),
  runId: char('run_id', { length: 36 }).notNull(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  generation: int('generation').notNull(),
  tool: varchar('tool', { length: 100 }).notNull(),
  status: varchar('status', { length: 24 }).notNull(),
  payloadEnc: longtext('payload_enc').notNull(),
  resultEnc: longtext('result_enc'),
  expiresAt: varchar('expires_at', { length: 100 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => [index('idx_chatty_actions').on(t.runId,t.status)]);
// Archived Chatty conversations (history): one row per earlier generation, sealed title.
export const chattyConversations = mysqlTable('chatty_conversations', {
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  generation: int('generation').notNull(),
  titleEnc: longtext('title_enc').notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => [primaryKey({ columns: [t.userId, t.generation] }), index('idx_chatty_conversations_retention').on(t.updatedAt)]);

// Iris Chat (docs/chat.md): private to one console user, content under secretbox.
export const chatConversations = mysqlTable('chat_conversations', {
  id: char('id', { length: 36 }).primaryKey(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  titleEnc: longtext('title_enc').notNull(),
  /** `auto` until the user names it; only an automatic title is ever rewritten. */
  titleSource: varchar('title_source', { length: 8 }).notNull().default('auto'),
  selection: json('selection').$type<import('../services/chat/contracts.js').ChatSelection>(),
  pinned: tinyint('pinned').notNull().default(0),
  archivedAt: varchar('archived_at', { length: 100 }),
  /** The last message of the branch on show. */
  headMessageId: char('head_message_id', { length: 36 }),
  /** The account that answered last; preferred, because its prompt cache is warm. */
  lastAccountId: bigint('last_account_id', { mode: 'number', unsigned: true }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  /** 0235: whether the last question allowed web search; an answer that starts by itself follows it. */
  webSearch: tinyint('web_search').notNull().default(1),
  /** 0235: something arrived by itself since the user last looked. */
  unread: tinyint('unread').notNull().default(0),
  /** 0235: answers written since the user's last message without a question of theirs. */
  autoTurns: int('auto_turns', { unsigned: true }).notNull().default(0),
  /** 0238. */
  projectId: char('project_id', { length: 36 }),
  /** 0238: outside the history, and deleted then. */
  temporaryUntil: varchar('temporary_until', { length: 100 }),
  /** 0238: what was said up to and including `summaryUntil`, for a conversation too long to repeat. */
  summaryEnc: longtext('summary_enc'),
  summaryUntil: char('summary_until', { length: 36 }),
  /** 0242: the switch "Fleet admin"; the chat then has the tools of Chatty. */
  fleetAdmin: tinyint('fleet_admin').notNull().default(0),
  /** 0247: uses no memory and leaves none. */
  memoryOff: tinyint('memory_off').notNull().default(0),
  /** 0247: the note later conversations get (`services/chat/recaps.ts`), and the message up to which it was looked at. */
  recapEnc: longtext('recap_enc'),
  recapUntil: char('recap_until', { length: 36 }),
  /** 0238: SHA-256 of source and original id of an imported conversation. */
  importKey: char('import_key', { length: 64 }),
}, t => [index('idx_chat_conversations_user').on(t.userId, t.updatedAt)]);
export const chatMessages = mysqlTable('chat_messages', {
  id: char('id', { length: 36 }).primaryKey(),
  conversationId: char('conversation_id', { length: 36 }).notNull(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  parentId: char('parent_id', { length: 36 }),
  role: varchar('role', { length: 16 }).notNull(),
  status: varchar('status', { length: 16 }).notNull(),
  engine: varchar('engine', { length: 16 }),
  model: varchar('model', { length: 128 }),
  effort: varchar('effort', { length: 16 }),
  /** The runner's saved native transcript that ends with this answer. */
  nativeSession: char('native_session', { length: 36 }),
  clientMessageId: char('client_message_id', { length: 36 }),
  bodyEnc: longtext('body_enc').notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => [
  index('idx_chat_messages_conversation').on(t.conversationId, t.createdAt),
  uniqueIndex('uq_chat_messages_client').on(t.userId, t.clientMessageId),
]);
/** One row per answer being written, with the id of that answer; gone when it ends. */
export const chatRuns = mysqlTable('chat_runs', {
  id: char('id', { length: 36 }).primaryKey(),
  conversationId: char('conversation_id', { length: 36 }).notNull(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  clientMessageId: char('client_message_id', { length: 36 }).notNull(),
  status: varchar('status', { length: 16 }).notNull(),
  webSearch: tinyint('web_search').notNull().default(1),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  /** 0237: `chat` or `research`; a research goes on after a restart. */
  mode: varchar('mode', { length: 16 }).notNull().default('chat'),
}, t => [index('idx_chat_runs_conversation').on(t.conversationId)]);
/** The bytes are under DATA_ROOT/chat/<id>. */
export const chatFiles = mysqlTable('chat_files', {
  id: char('id', { length: 36 }).primaryKey(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  conversationId: char('conversation_id', { length: 36 }),
  nameEnc: longtext('name_enc').notNull(),
  mediaType: varchar('media_type', { length: 100 }).notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number', unsigned: true }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  /** 0238: a file of a project instead of a conversation. */
  projectId: char('project_id', { length: 36 }),
}, t => [index('idx_chat_files_user').on(t.userId), index('idx_chat_files_conversation').on(t.conversationId)]);
export const chatMemories = mysqlTable('chat_memories', {
  id: char('id', { length: 36 }).primaryKey(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  textEnc: longtext('text_enc').notNull(),
  source: varchar('source', { length: 8 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  /** 0238: known only in this project. */
  projectId: char('project_id', { length: 36 }),
}, t => [index('idx_chat_memories_user').on(t.userId, t.createdAt)]);
export const chatUserSettings = mysqlTable('chat_user_settings', {
  userId: bigint('user_id', { mode: 'number', unsigned: true }).primaryKey().references(() => adminUsers.id, { onDelete: 'cascade' }),
  instructionsEnc: longtext('instructions_enc').notNull(),
  memoryEnabled: tinyint('memory_enabled').notNull().default(1),
  selection: json('selection').$type<import('../services/chat/contracts.js').ChatSelection>(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  /** 0239: IANA name, from the browser. */
  timeZone: varchar('time_zone', { length: 64 }),
  /** 0247: later conversations get notes from earlier ones. */
  recapsEnabled: tinyint('recaps_enabled').notNull().default(1),
});
// Iris Chat and the agents (0235). The user of a peer has no foreign key: the
// service removes the external client after its user is gone.
export const chatPeers = mysqlTable('chat_peers', {
  userId: bigint('user_id', { mode: 'number', unsigned: true }).primaryKey(),
  clientId: char('client_id', { length: 36 }).notNull(),
  addressId: char('address_id', { length: 36 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
});
/** Ties a bus conversation (`bus`) or a started agent's first run (`start`: the daemon operation) to a chat. */
export const chatThreads = mysqlTable('chat_threads', {
  id: char('id', { length: 36 }).primaryKey(),
  conversationId: char('conversation_id', { length: 36 }).notNull(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  source: varchar('source', { length: 8 }).notNull(),
  addressId: char('address_id', { length: 36 }),
  daemonSessionId: char('daemon_session_id', { length: 36 }),
  name: varchar('name', { length: 160 }).notNull(),
  engine: varchar('engine', { length: 16 }).notNull(),
  /** The open work request; the reply to it is its result. */
  workMessageId: char('work_message_id', { length: 36 }),
  waitingUntil: varchar('waiting_until', { length: 100 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => [index('idx_chat_threads_conversation').on(t.conversationId)]);
/** Agent messages, under the id of the bus message, until the conversation is free. */
export const chatArrivals = mysqlTable('chat_arrivals', {
  id: char('id', { length: 36 }).primaryKey(),
  conversationId: char('conversation_id', { length: 36 }).notNull(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  wantsAnswer: tinyint('wants_answer').notNull(),
  bodyEnc: longtext('body_enc').notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => [index('idx_chat_arrivals_conversation').on(t.conversationId)]);
/** What waits for the user's click, and what became of it. */
export const chatActions = mysqlTable('chat_actions', {
  id: char('id', { length: 36 }).primaryKey(),
  conversationId: char('conversation_id', { length: 36 }).notNull(),
  messageId: char('message_id', { length: 36 }).notNull(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  kind: varchar('kind', { length: 24 }).notNull(),
  state: varchar('state', { length: 16 }).notNull(),
  bodyEnc: longtext('body_enc').notNull(),
  resultEnc: longtext('result_enc'),
  decidedAt: varchar('decided_at', { length: 100 }),
  expiresAt: varchar('expires_at', { length: 100 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => [index('idx_chat_actions_conversation').on(t.conversationId)]);
/** 0238: what a group of conversations shares. */
export const chatProjects = mysqlTable('chat_projects', {
  id: char('id', { length: 36 }).primaryKey(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  nameEnc: longtext('name_enc').notNull(),
  instructionsEnc: longtext('instructions_enc').notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  /** 0240: the coord_projects row that keeps its files and instructions; null for a private one. */
  fleetProjectId: bigint('fleet_project_id', { mode: 'number', unsigned: true }),
}, t => [index('idx_chat_projects_user').on(t.userId)]);
/** 0239: a text the chat sends as its user at set times. */
export const chatTasks = mysqlTable('chat_tasks', {
  id: char('id', { length: 36 }).primaryKey(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  nameEnc: longtext('name_enc').notNull(),
  promptEnc: longtext('prompt_enc').notNull(),
  timing: json('timing').$type<import('../services/chat/contracts.js').Timing>().notNull(),
  selection: json('selection').$type<import('../services/chat/contracts.js').ChatSelection>(),
  webSearch: tinyint('web_search').notNull().default(1),
  mode: varchar('mode', { length: 16 }).notNull().default('chat'),
  projectId: char('project_id', { length: 36 }),
  sameChat: tinyint('same_chat').notNull().default(0),
  enabled: tinyint('enabled').notNull().default(1),
  /** Null while it is paused or over. */
  nextAt: varchar('next_at', { length: 100 }),
  lastAt: varchar('last_at', { length: 100 }),
  /** Of the last run. */
  conversationId: char('conversation_id', { length: 36 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => [index('idx_chat_tasks_user').on(t.userId)]);
/** 0239: browsers that asked for notifications. */
export const chatPush = mysqlTable('chat_push', {
  id: char('id', { length: 36 }).primaryKey(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  endpointSha256: char('endpoint_sha256', { length: 64 }).notNull(),
  subscriptionEnc: longtext('subscription_enc').notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => [uniqueIndex('uq_chat_push_endpoint').on(t.endpointSha256), index('idx_chat_push_user').on(t.userId)]);
/** 0236: a text, page, app or drawing beside a conversation; `version` is the newest. */
export const chatDocuments = mysqlTable('chat_documents', {
  id: char('id', { length: 36 }).primaryKey(),
  conversationId: char('conversation_id', { length: 36 }).notNull(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  kind: varchar('kind', { length: 16 }).notNull(),
  language: varchar('language', { length: 32 }),
  titleEnc: longtext('title_enc').notNull(),
  version: int('version', { unsigned: true }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => [index('idx_chat_documents_conversation').on(t.conversationId)]);
export const chatDocumentVersions = mysqlTable('chat_document_versions', {
  documentId: char('document_id', { length: 36 }).notNull(),
  version: int('version', { unsigned: true }).notNull(),
  userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull().references(() => adminUsers.id, { onDelete: 'cascade' }),
  author: varchar('author', { length: 16 }).notNull(),
  trusted: tinyint('trusted').notNull(),
  contentEnc: longtext('content_enc').notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => [primaryKey({ columns: [t.documentId, t.version] }), index('idx_chat_document_versions_user').on(t.userId)]);

// Durable home/engine fence; retained until the owning local journal finishes.
export const sessionHousekeepingReservations = mysqlTable('session_housekeeping_reservations', {
  hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull().references(() => hosts.id, { onDelete: 'cascade' }),
  engine: varchar('engine', { length: 16 }).notNull(),
  token: char('token', { length: 36 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => ({ hostEngine: uniqueIndex('uq_housekeeping_host_engine').on(t.hostId, t.engine) }));

// Planned, at-most-once host reboot. Terminal rows are durable loop guards.
export const agentRebootHandoffs = mysqlTable('agent_reboot_handoffs', {
  id: char('id', { length: 36 }).primaryKey(),
  hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
  activeHostId: bigint('active_host_id', { mode: 'number', unsigned: true }),
  addressId: char('address_id', { length: 36 }).notNull(),
  oldSessionId: char('old_session_id', { length: 36 }).notNull(),
  newSessionId: char('new_session_id', { length: 36 }),
  engine: varchar('engine', { length: 16 }).notNull(),
  username: varchar('username', { length: 255 }).notNull(),
  cwd: varchar('cwd', { length: 1024 }).notNull(),
  nativeSessionId: varchar('native_session_id', { length: 255 }).notNull(),
  bootId: char('boot_id', { length: 36 }).notNull(),
  resumeBootId: char('resume_boot_id', { length: 36 }),
  requestSha: char('request_sha', { length: 64 }).notNull(),
  continuationEnc: longtext('continuation_enc').notNull(),
  reason: varchar('reason', { length: 1000 }).notNull(),
  status: varchar('status', { length: 24 }).notNull(),
  busMessageIds: json('bus_message_ids').$type<string[]>().notNull(),
  portalMessageIds: json('portal_message_ids').$type<string[]>().notNull(),
  expiresAt: varchar('expires_at', { length: 100 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => [uniqueIndex('uq_reboot_active_host').on(t.activeHostId), index('idx_reboot_native').on(t.hostId, t.engine, t.nativeSessionId), index('idx_reboot_old_session').on(t.oldSessionId), index('idx_reboot_new_session').on(t.newSessionId)]);

// Durable attachments and explicit urgency belong to existing operator/agent chats.
// Migration 0058 matches both session_id charsets/collations to agent_sessions.id;
// Drizzle does not model per-column collation. Preserve this for SQL joins.
export const agentChatAttachments = mysqlTable('agent_chat_attachments', {
  id: char('id', { length: 36 }).primaryKey(),
  sessionId: char('session_id', { length: 36 }).notNull(),
  owner: varchar('owner', { length: 80 }).notNull(),
  metadataEnc: longtext('metadata_enc').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number', unsigned: true }).notNull(),
  uploadedBytes: bigint('uploaded_bytes', { mode: 'number', unsigned: true }).notNull().default(0),
  sha256: char('sha256', { length: 64 }),
  status: varchar('status', { length: 16 }).notNull().default('uploading'),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({ sessionIdx: index('idx_agent_chat_attachments_session').on(t.sessionId, t.status) }));

export const agentChatNotices = mysqlTable('agent_chat_notices', {
  id: char('id', { length: 36 }).primaryKey(),
  sessionId: char('session_id', { length: 36 }).notNull(),
  severity: varchar('severity', { length: 16 }).notNull(),
  payloadEnc: longtext('payload_enc').notNull(),
  eventId: bigint('event_id', { mode: 'number', unsigned: true }).notNull(),
  resolvedAt: varchar('resolved_at', { length: 100 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, (t) => ({ sessionIdx: index('idx_agent_chat_notices_session').on(t.sessionId, t.resolvedAt) }));

// Central orchestrator feedback, independent of project coordination.
export const feedbackItems = mysqlTable('feedback_items', {
  id: char('id', { length: 36 }).primaryKey(),
  requestKey: char('request_key', { length: 64 }).notNull(),
  requestDigest: char('request_digest', { length: 64 }).notNull(),
  type: varchar('type', { length: 16 }).notNull(),
  title: varchar('title', { length: 255 }).notNull(),
  component: varchar('component', { length: 100 }).notNull().default('other'),
  priority: varchar('priority', { length: 16 }).notNull().default('normal'),
  status: varchar('status', { length: 16 }).notNull().default('open'),
  report: json('report').$type<Record<string, unknown>>().notNull(),
  source: json('source').$type<Record<string, unknown>>().notNull(),
  result: json('result').$type<Record<string, unknown>>(),
  deployment: varchar('deployment', { length: 16 }).notNull().default('unknown'),
  deploymentRef: varchar('deployment_ref', { length: 1000 }),
  duplicateOf: char('duplicate_of', { length: 36 }),
  claimOwner: json('claim_owner').$type<Record<string, unknown>>(),
  claimRequestKey: char('claim_request_key', { length: 64 }),
  claimTokenHash: char('claim_token_hash', { length: 64 }),
  claimTokenEnc: longtext('claim_token_enc'),
  claimExpiresAt: varchar('claim_expires_at', { length: 100 }),
  version: int('version').notNull().default(1),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({
  requestIdx: uniqueIndex('idx_feedback_request').on(t.requestKey),
  inboxIdx: index('idx_feedback_inbox').on(t.status, t.priority, t.createdAt),
  componentIdx: index('idx_feedback_component').on(t.component, t.type),
  claimExpiryIdx: index('idx_feedback_claim_expiry').on(t.claimExpiresAt),
}));

export const feedbackPipeline = mysqlTable('feedback_pipeline', {
  feedbackId: char('feedback_id', { length: 36 }).primaryKey().references(() => feedbackItems.id, { onDelete: 'cascade' }),
  versionState: varchar('version_state', { length: 24 }).notNull().default('unknown'),
  reviewState: varchar('review_state', { length: 24 }).notNull().default('pending'),
  deliveryState: varchar('delivery_state', { length: 24 }).notNull().default('local'),
  createdCommit: char('created_commit', { length: 40 }),
  testedCommit: char('tested_commit', { length: 40 }),
  upstreamCommit: char('upstream_commit', { length: 40 }),
  evidence: json('evidence').$type<import('../services/feedback/contract.js').PipelineEvidence>().notNull(),
  githubIssueNumber: int('github_issue_number'),
  githubUrl: varchar('github_url', { length: 1000 }),
  reason: varchar('reason', { length: 2000 }),
  leaseToken: char('lease_token', { length: 36 }),
  leaseExpiresAt: varchar('lease_expires_at', { length: 100 }),
  nextAttemptAt: varchar('next_attempt_at', { length: 100 }),
  attempts: int('attempts').notNull().default(0),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({ dueIdx: index('idx_feedback_pipeline_due').on(t.nextAttemptAt, t.leaseExpiresAt) }));

export const feedbackEvents = mysqlTable('feedback_events', {
  id: char('id', { length: 36 }).primaryKey(),
  feedbackId: char('feedback_id', { length: 36 }).notNull().references(() => feedbackItems.id),
  version: int('version').notNull(),
  action: varchar('action', { length: 32 }).notNull(),
  actor: json('actor').$type<Record<string, unknown>>().notNull(),
  detail: json('detail').$type<Record<string, unknown>>().notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, (t) => ({ versionIdx: uniqueIndex('idx_feedback_event_version').on(t.feedbackId, t.version) }));

// Capability and durable stop receipt for one wrapper-owned native process.
export const agentNativeControls = mysqlTable('agent_native_controls', {
  sessionId: char('session_id', { length: 36 }).primaryKey().references(() => agentSessions.id, { onDelete: 'cascade' }),
  instanceId: char('instance_id', { length: 36 }).notNull(),
  bindingGeneration: int('binding_generation', { unsigned: true }).notNull(),
  requestId: char('request_id', { length: 36 }),
  clientMessageId: char('client_message_id', { length: 36 }),
  actorId: bigint('actor_id', { mode: 'number', unsigned: true }),
  status: varchar('status', { length: 24 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
});

// Per-host progress of a fleet-wide "destroy engine" request. One row per
// (request, host); the host reports status and any residue it could not remove.
export const engineDestroyHosts = mysqlTable('engine_destroy_hosts', {
  requestId: char('request_id', { length: 36 }).notNull(),
  hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull().references(() => hosts.id, { onDelete: 'cascade' }),
  engine: varchar('engine', { length: 16 }).notNull(),
  status: varchar('status', { length: 16 }).notNull().default('pending'),
  residueJson: text('residue_json'),
  reportedAt: varchar('reported_at', { length: 100 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => ({
  pk: primaryKey({ columns: [t.requestId, t.hostId] }),
  engineIdx: index('idx_engine_destroy_engine').on(t.engine, t.status),
}));

/** Scope membership is session presence, never an exclusive worktree registration. */
export const agentScopes = mysqlTable('agent_scopes', {
  id: char('id', { length: 36 }).primaryKey(),
  scopeKey: varchar('scope_key', { length: 191 }).notNull(),
  kind: varchar('kind', { length: 16 }).notNull(),
  title: varchar('title', { length: 255 }).notNull(),
  sequence: bigint('sequence', { mode: 'number', unsigned: true }).notNull().default(0),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => ({ keyUnique: uniqueIndex('uq_agent_scopes_key').on(t.scopeKey) }));

export const agentScopeBindings = mysqlTable('agent_scope_bindings', {
  repositoryKey: varchar('repository_key', { length: 191 }).primaryKey(),
  projectSlug: varchar('project_slug', { length: 191 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
});

export const agentScopeMembers = mysqlTable('agent_scope_members', {
  id: char('id', { length: 36 }).primaryKey(),
  scopeId: char('scope_id', { length: 36 }).notNull(),
  // Migration 0089 matches agent_sessions.id's installed charset/collation.
  sessionId: char('session_id', { length: 36 }).notNull(),
  generation: int('generation', { unsigned: true }).notNull(),
  protocol: int('protocol', { unsigned: true }).notNull().default(0),
  contextHash: char('context_hash', { length: 64 }).notNull().default(''),
  state: varchar('state', { length: 16 }).notNull(),
  joinedAt: varchar('joined_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => ({ memberUnique: uniqueIndex('uq_agent_scope_member').on(t.scopeId, t.sessionId), sessionIdx: index('idx_scope_member_session').on(t.sessionId) }));

export const agentScopeEvents = mysqlTable('agent_scope_events', {
  id: char('id', { length: 36 }).primaryKey(),
  scopeId: char('scope_id', { length: 36 }).notNull(),
  sequence: bigint('sequence', { mode: 'number', unsigned: true }).notNull(),
  kind: varchar('kind', { length: 32 }).notNull(),
  actor: varchar('actor', { length: 191 }).notNull(),
  requestId: char('request_id', { length: 36 }).notNull(),
  bodyEnc: longtext('body_enc').notNull(),
  dispatched: tinyint('dispatched').notNull().default(0),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => ({ sequenceUnique: uniqueIndex('uq_scope_event_seq').on(t.scopeId, t.sequence), requestUnique: uniqueIndex('uq_scope_event_request').on(t.scopeId, t.actor, t.requestId), pendingIdx: index('idx_scope_event_pending').on(t.dispatched, t.createdAt), historyIdx: index('idx_scope_event_history').on(t.scopeId, t.dispatched, t.createdAt, t.id), kindIdx: index('idx_scope_event_kind').on(t.scopeId, t.kind, t.createdAt, t.id) }));

export const agentResourceClaims = mysqlTable('agent_resource_claims', {
  nativeInstanceId: char('native_instance_id', { length: 36 }),
  ownershipMode: varchar('ownership_mode', { length: 16 }).notNull().default('timed'),
  uncertaintyReason: varchar('uncertainty_reason', { length: 32 }),
  id: char('id', { length: 36 }).primaryKey(),
  // Migration 0089 matches agent_sessions.id's installed charset/collation.
  sessionId: char('session_id', { length: 36 }).notNull(),
  generation: int('generation', { unsigned: true }).notNull(),
  requestId: char('request_id', { length: 36 }).notNull(),
  purpose: varchar('purpose', { length: 1000 }).notNull(),
  resources: json('resources').notNull(),
  state: varchar('state', { length: 24 }).notNull(),
  blockers: json('blockers').notNull(),
  repliedAt: varchar('replied_at', { length: 100 }),
  expiresAt: varchar('expires_at', { length: 100 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => ({ requestUnique: uniqueIndex('uq_resource_claim_request').on(t.sessionId, t.requestId), stateIdx: index('idx_resource_claim_state').on(t.state, t.expiresAt) }));

/** Canonical shared chat events; fan-out deliveries reference, never duplicate, these rows. */
export const agentRoomEvents = mysqlTable('agent_room_events', {
  id: char('id', { length: 36 }).primaryKey(),
  roomId: char('room_id', { length: 36 }).notNull(),
  actor: varchar('actor', { length: 80 }).notNull(),
  requestId: char('request_id', { length: 36 }).notNull(),
  payloadHash: char('payload_hash', { length: 64 }).notNull(),
  bodyEnc: longtext('body_enc').notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => ({ requestUnique: uniqueIndex('uq_room_event_request').on(t.roomId, t.actor, t.requestId), roomIdx: index('idx_room_event_time').on(t.roomId, t.createdAt, t.id) }));
/** Metadata-only room change log (0117): the durable delta and room push cursor. */
export const agentRoomChanges = mysqlTable('agent_room_changes', {
  seq: bigint('seq', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
  roomId: char('room_id', { length: 36 }).notNull(),
  kind: varchar('kind', { length: 16 }).notNull(),
  refId: char('ref_id', { length: 36 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => ({ roomIdx: index('idx_room_changes_room').on(t.roomId, t.seq), timeIdx: index('idx_room_changes_time').on(t.createdAt) }));
/** Operator reactions on canonical room events (0119): one row per event, actor and emoji. */
export const agentRoomReactions = mysqlTable('agent_room_reactions', {
  roomId: char('room_id', { length: 36 }).notNull(),
  eventId: char('event_id', { length: 36 }).notNull(),
  actor: varchar('actor', { length: 80 }).notNull(),
  /** Byte-exact (utf8mb4_bin): one emoji grapheme, at most 16 UTF-8 bytes. */
  emoji: varchar('emoji', { length: 16 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => ({ pk: primaryKey({ columns: [t.eventId, t.actor, t.emoji] }), roomIdx: index('idx_room_reactions_room').on(t.roomId) }));
/** Pinned canonical room events (0119): at most 20 per room. */
export const agentRoomPins = mysqlTable('agent_room_pins', {
  roomId: char('room_id', { length: 36 }).notNull(),
  eventId: char('event_id', { length: 36 }).notNull(),
  pinnedBy: varchar('pinned_by', { length: 80 }).notNull(),
  pinnedAt: varchar('pinned_at', { length: 100 }).notNull(),
}, t => ({ pk: primaryKey({ columns: [t.roomId, t.eventId] }), eventIdx: index('idx_room_pins_event').on(t.eventId) }));
/**
 * External clients (0124, docs/external-clients.md): REST-only bots and bridges.
 * The key is kept as a SHA-256 hash only. `bridgeSecret` derives the in-process
 * bridge token of the client's virtual session and is never sent anywhere.
 */
export const externalClients = mysqlTable('external_clients', {
  id: char('id', { length: 36 }).primaryKey(),
  name: varchar('name', { length: 96 }).notNull(),
  nameKey: varchar('name_key', { length: 96 }).notNull(),
  description: varchar('description', { length: 160 }).notNull().default(''),
  trust: varchar('trust', { length: 16 }).notNull().default('untrusted'),
  enabled: tinyint('enabled').notNull().default(0),
  keyHash: char('key_hash', { length: 64 }).notNull(),
  keyPrefix: varchar('key_prefix', { length: 16 }).notNull(),
  bridgeSecret: char('bridge_secret', { length: 64 }).notNull(),
  sessionId: char('session_id', { length: 36 }),
  addressId: char('address_id', { length: 36 }),
  lastPollAt: varchar('last_poll_at', { length: 100 }),
  createdByAdminId: int('created_by_admin_id', { unsigned: true }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  disabledAt: varchar('disabled_at', { length: 100 }),
  /** 0179: SHA-256 repository key of the project whose agents the client may see; NULL = fleet only. */
  projectRepositoryKey: char('project_repository_key', { length: 64 }),
}, t => ({
  nameUnique: uniqueIndex('uq_external_clients_name').on(t.nameKey),
  keyUnique: uniqueIndex('uq_external_clients_key').on(t.keyHash),
}));
export type ExternalClient = typeof externalClients.$inferSelect;
export const agentRoomReads = mysqlTable('agent_room_reads', {
  roomId: char('room_id', { length: 36 }).notNull(),
  adminId: int('admin_id', { unsigned: true }).notNull(),
  readAt: varchar('read_at', { length: 100 }).notNull(),
}, t => ({ readerUnique: uniqueIndex('uq_room_read').on(t.roomId, t.adminId) }));
/** Per-agent read position in a shared room (0106): newest event time shown through chats/read. */
export const agentRoomAgentReads = mysqlTable('agent_room_agent_reads', {
  roomId: char('room_id', { length: 36 }).notNull(),
  addressId: char('address_id', { length: 36 }).notNull(),
  readThrough: varchar('read_through', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, t => ({ readerUnique: uniqueIndex('uq_room_agent_read').on(t.roomId, t.addressId) }));
export const agentRoomOperations = mysqlTable('agent_room_operations', {
  id: char('id', { length: 36 }).primaryKey(),
  actor: varchar('actor', { length: 80 }).notNull(),
  payloadHash: char('payload_hash', { length: 64 }).notNull(),
  result: json('result').$type<Record<string, unknown>>().notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => [index('idx_room_operations_retention').on(t.createdAt)]);
export const agentRoomDeliveries = mysqlTable('agent_room_deliveries', {
  eventId: char('event_id', { length: 36 }).notNull(),
  addressId: char('address_id', { length: 36 }).notNull(),
  messageId: char('message_id', { length: 36 }),
  reason: varchar('reason', { length: 80 }),
}, t => ({ deliveryUnique: uniqueIndex('uq_room_delivery').on(t.eventId, t.addressId), messageIdx: index('idx_room_delivery_message').on(t.messageId) }));

// Workflows retain historical actors without cascading agent/host foreign keys.
export const workflows = mysqlTable('workflows', {
  id: char('id', { length: 36 }).primaryKey(),
  slug: varchar('slug', { length: 64 }).notNull(),
  status: varchar('status', { length: 16 }).notNull().default('active'),
  currentVersion: int('current_version').notNull().default(1),
  currentVersionId: char('current_version_id', { length: 36 }).notNull(),
  controlVersion: int('control_version').notNull().default(1),
  title: varchar('title', { length: 255 }).notNull(),
  summary: text('summary').notNull(),
  actor: json('actor').$type<Record<string, unknown>>().notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({ slugUnique: uniqueIndex('uq_workflows_slug').on(t.slug), statusIdx: index('idx_workflows_status').on(t.status, t.updatedAt) }));

export const workflowVersions = mysqlTable('workflow_versions', {
  id: char('id', { length: 36 }).primaryKey(), workflowId: char('workflow_id', { length: 36 }).notNull(),
  version: int('version').notNull(), previousVersionId: char('previous_version_id', { length: 36 }),
  document: json('document').$type<Record<string, unknown>>().notNull(), sha256: char('sha256', { length: 64 }).notNull(),
  reason: text('reason').notNull(), diff: json('diff').$type<unknown[]>().notNull(),
  sourceRunId: char('source_run_id', { length: 36 }), actor: json('actor').$type<Record<string, unknown>>().notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, (t) => ({ versionUnique: uniqueIndex('uq_workflow_versions_number').on(t.workflowId, t.version) }));

export const workflowRuns = mysqlTable('workflow_runs', {
  id: char('id', { length: 36 }).primaryKey(), workflowId: char('workflow_id', { length: 36 }).notNull(),
  workflowVersionId: char('workflow_version_id', { length: 36 }).notNull(), workflowVersion: int('workflow_version').notNull(),
  workflowSha256: char('workflow_sha256', { length: 64 }).notNull(), title: varchar('title', { length: 255 }).notNull(),
  preparation: json('preparation').$type<WorkflowPreparation>(),
  inputs: json('inputs').$type<Record<string, unknown>>().notNull(), status: varchar('status', { length: 16 }).notNull(), outcome: varchar('outcome', { length: 16 }),
  version: int('version').notNull().default(1), eventSequence: int('event_sequence').notNull().default(0),
  coordinatorAddressId: char('coordinator_address_id', { length: 36 }), coordinatorGeneration: int('coordinator_generation').notNull().default(0),
  coordinatorSessionId: char('coordinator_session_id',{length:36}), coordinatorBindingGeneration:int('coordinator_binding_generation'), coordinatorNativeInstanceId:char('coordinator_native_instance_id',{length:36}),
  cancelRequested: tinyint('cancel_requested').notNull().default(0),
  communicationGroupId: char('communication_group_id', { length: 36 }), communication: json('communication').$type<Record<string, unknown>>(),
  summary: text('summary'), criteria: json('criteria').$type<unknown[]>(), results: json('results').$type<Record<string, unknown>>(),
  openItems: json('open_items').$type<string[]>(), report: json('report').$type<Record<string, unknown>>(),
  actor: json('actor').$type<Record<string, unknown>>().notNull(), startedAt: varchar('started_at', { length: 100 }),
  finishedAt: varchar('finished_at', { length: 100 }), completedAt: varchar('completed_at', { length: 100 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({ groupUnique: uniqueIndex('uq_workflow_runs_group').on(t.communicationGroupId), workflowIdx: index('idx_workflow_runs_workflow').on(t.workflowId,t.createdAt), statusIdx: index('idx_workflow_runs_status').on(t.status,t.updatedAt) }));

export const workflowRunMembers = mysqlTable('workflow_run_members', {
  id: char('id', { length: 36 }).primaryKey(), runId: char('run_id', { length: 36 }).notNull(),
  agentAddressId: char('agent_address_id', { length: 36 }).notNull(), sessionId: char('session_id', { length: 36 }).notNull(),
  bindingGeneration: int('binding_generation').notNull(), status: varchar('status', { length: 16 }).notNull(),
  actor: json('actor').$type<Record<string, unknown>>().notNull(), reason: text('reason'),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({ memberUnique: uniqueIndex('uq_workflow_members_agent').on(t.runId,t.agentAddressId), agentIdx: index('idx_workflow_members_agent').on(t.agentAddressId,t.status) }));

export const workflowRunInvitations = mysqlTable('workflow_run_invitations', {
  id: char('id', { length: 36 }).primaryKey(), runId: char('run_id', { length: 36 }).notNull(),
  inviterAddressId: char('inviter_address_id', { length: 36 }).notNull(), targetAddressId: char('target_address_id', { length: 36 }).notNull(),
  targetSessionId: char('target_session_id', { length: 36 }).notNull(), targetBindingGeneration: int('target_binding_generation').notNull(),
  target: json('target').$type<Record<string, unknown>>().notNull(), reason: text('reason').notNull(),
  taskIds: json('task_ids').$type<string[]>().notNull(), status: varchar('status', { length: 16 }).notNull(),
  messageId: char('message_id', { length: 36 }), expiresAt: varchar('expires_at', { length: 100 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({ targetIdx: index('idx_workflow_invites_target').on(t.targetAddressId,t.status), runIdx: index('idx_workflow_invites_run').on(t.runId,t.status) }));

export const workflowRunTasks = mysqlTable('workflow_run_tasks', {
  id: char('id', { length: 36 }).primaryKey(), runId: char('run_id', { length: 36 }).notNull(), taskId: varchar('task_id', { length: 64 }).notNull(),
  position: int('position').notNull(), title: varchar('title', { length: 255 }).notNull(), status: varchar('status', { length: 16 }).notNull().default('pending'),
  version: int('version').notNull().default(1), attemptNo: int('attempt_no').notNull().default(0),
  claimOwnerAddressId: char('claim_owner_address_id', { length: 36 }), claimSessionId: char('claim_session_id', { length: 36 }),
  claimBindingGeneration: int('claim_binding_generation'), claimGeneration: int('claim_generation').notNull().default(0),
  claimTokenHash: char('claim_token_hash', { length: 64 }),
  claimNativeInstanceId:char('claim_native_instance_id',{length:36}),
  claimRecovery: tinyint('claim_recovery').notNull().default(0), skipReason: varchar('skip_reason', { length: 32 }),
  reason: text('reason'), outputs: json('outputs').$type<Record<string, unknown>>(), evidence: json('evidence').$type<unknown[]>(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({ taskUnique: uniqueIndex('uq_workflow_run_task').on(t.runId,t.taskId), runIdx: index('idx_workflow_tasks_run').on(t.runId,t.position) }));

export const workflowTaskAttempts = mysqlTable('workflow_task_attempts', {
  id: char('id', { length: 36 }).primaryKey(), runId: char('run_id', { length: 36 }).notNull(), taskId: varchar('task_id', { length: 64 }).notNull(),
  attemptNo: int('attempt_no').notNull(), status: varchar('status', { length: 16 }).notNull(), actor: json('actor').$type<Record<string, unknown>>().notNull(),
  executionHost: varchar('execution_host', { length: 255 }), summary: text('summary'), outputs: json('outputs').$type<Record<string, unknown>>(),
  evidence: json('evidence').$type<unknown[]>(), error: text('error'), startedAt: varchar('started_at', { length: 100 }).notNull(), endedAt: varchar('ended_at', { length: 100 }),
}, (t) => ({ attemptUnique: uniqueIndex('uq_workflow_attempt_number').on(t.runId,t.taskId,t.attemptNo) }));

export const workflowRunEvents = mysqlTable('workflow_run_events', {
  id: char('id', { length: 36 }).primaryKey(), runId: char('run_id', { length: 36 }).notNull(), sequence: int('sequence').notNull(),
  type: varchar('type', { length: 64 }).notNull(), actor: json('actor').$type<Record<string, unknown>>().notNull(),
  detail: json('detail').$type<Record<string, unknown>>().notNull(), createdAt: varchar('created_at', { length: 100 }).notNull(),
}, (t) => ({ seqUnique: uniqueIndex('uq_workflow_event_seq').on(t.runId,t.sequence) }));

export const workflowRunEvaluations = mysqlTable('workflow_run_evaluations', {
  runId: char('run_id', { length: 36 }).primaryKey(), version: int('version').notNull().default(1),
  status: varchar('status', { length: 16 }).notNull().default('pending'), draft: json('draft').$type<Record<string, unknown>>(),
  appliedVersion: int('applied_version'), actor: json('actor').$type<Record<string, unknown>>(), finalizedAt: varchar('finalized_at', { length: 100 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({ statusIdx: index('idx_workflow_evaluations_pending').on(t.status,t.updatedAt) }));

export const workflowMutations = mysqlTable('workflow_mutations', {
  id: char('id', { length: 36 }).primaryKey(), actorKey: varchar('actor_key', { length: 160 }).notNull(), operation: varchar('operation', { length: 40 }).notNull(),
  clientRequestId: char('client_request_id', { length: 36 }).notNull(), payloadHash: char('payload_hash', { length: 64 }).notNull(),
  response: json('response').$type<Record<string, unknown>>(), secretResponse: text('secret_response'), createdAt: varchar('created_at', { length: 100 }).notNull(),
}, (t) => ({ requestUnique: uniqueIndex('uq_workflow_mutations_request').on(t.actorKey,t.operation,t.clientRequestId) }));

export const controlPlaneOwner = mysqlTable('control_plane_owner', {
  id: tinyint('id', { unsigned: true }).primaryKey(),
  epoch: char('epoch', { length: 36 }).notNull(),
  sequence: bigint('sequence', { mode: 'bigint', unsigned: true }).notNull().default(sql`0`),
  startedAt: varchar('started_at', { length: 100 }).notNull(),
});
export const controlPlaneCommandReceipts = mysqlTable('control_plane_command_receipts', {
  principal: varchar('principal', { length: 191 }).notNull(),
  requestId: varchar('request_id', { length: 64 }).notNull(),
  kind: varchar('kind', { length: 191 }).notNull(),
  requestDigest: char('request_digest', { length: 64 }).notNull(),
  ownerEpoch: char('owner_epoch', { length: 36 }).notNull(),
  sequence: bigint('sequence', { mode: 'bigint', unsigned: true }).notNull(),
  resultEnc: longtext('result_enc'),
  replayClass: varchar('replay_class', { length: 16 }).notNull().default('legacy'),
  resultState: varchar('result_state', { length: 16 }).notNull().default('available'),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.principal, t.requestId] }),
  classAge: index('command_receipts_class_age').on(t.replayClass, t.createdAt),
  stateAge: index('command_receipts_state_age').on(t.resultState, t.createdAt, t.replayClass),
}));
export const controlPlaneOutbox = mysqlTable('control_plane_outbox', {
  id: char('id', { length: 36 }).primaryKey(),
  principal: varchar('principal', { length: 191 }).notNull(),
  requestId: varchar('request_id', { length: 64 }).notNull(),
  kind: varchar('kind', { length: 191 }).notNull(),
  target: varchar('target', { length: 255 }).notNull(),
  payloadEnc: longtext('payload_enc').notNull(),
  status: varchar('status', { length: 32 }).notNull().default('pending'),
  attempts: int('attempts', { unsigned: true }).notNull().default(0),
  availableAt: varchar('available_at', { length: 100 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  completedAt: varchar('completed_at', { length: 100 }),
}, (t) => ({ due: index('control_plane_outbox_due').on(t.status, t.availableAt) }));

/** Slop jobs (0127, docs/interface-api.md#slop-jobs): project-bound UI/UX review jobs. */
export const slopJobs = mysqlTable('slop_jobs', {
  id: char('id', { length: 36 }).primaryKey(),
  projectId: bigint('project_id', { mode: 'number', unsigned: true }).notNull(),
  title: varchar('title', { length: 160 }).notNull(),
  description: mediumtext('description'),
  descriptionRev: int('description_rev', { unsigned: true }).notNull().default(0),
  status: varchar('status', { length: 16 }).notNull().default('open'),
  createdBy: varchar('created_by', { length: 80 }).notNull(),
  createdHostId: int('created_host_id', { unsigned: true }),
  runCount: int('run_count', { unsigned: true }).notNull().default(0),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  lastActivityAt: varchar('last_activity_at', { length: 100 }).notNull(),
}, (t) => ({
  project: index('idx_slop_jobs_project').on(t.projectId, t.updatedAt),
  activity: index('idx_slop_jobs_activity').on(t.lastActivityAt),
}));
export type SlopJob = typeof slopJobs.$inferSelect;
/** One row per uploaded revision of a path; sha256 NULL marks a removal. */
export const slopJobFiles = mysqlTable('slop_job_files', {
  id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
  jobId: char('job_id', { length: 36 }).notNull(),
  /** Byte-exact (utf8mb4_bin, 0128): repository paths are case-sensitive. */
  path: varchar('path', { length: 512 }).notNull(),
  rev: int('rev', { unsigned: true }).notNull(),
  kind: varchar('kind', { length: 16 }).notNull(),
  sha256: char('sha256', { length: 64 }),
  sizeBytes: int('size_bytes', { unsigned: true }).notNull().default(0),
  createdBy: varchar('created_by', { length: 80 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, (t) => ({
  rev: uniqueIndex('uq_slop_job_files_rev').on(t.jobId, t.path, t.rev),
  sha: index('idx_slop_job_files_sha').on(t.sha256),
}));
/** An immutable run over a pinned snapshot; quick = deterministic scan, full = scan + Fleet Advisor review. */
export const slopRuns = mysqlTable('slop_runs', {
  id: char('id', { length: 36 }).primaryKey(),
  jobId: char('job_id', { length: 36 }).notNull(),
  seq: int('seq', { unsigned: true }).notNull(),
  clientKey: varchar('client_key', { length: 120 }).notNull(),
  mode: varchar('mode', { length: 8 }).notNull(),
  status: varchar('status', { length: 16 }).notNull(),
  snapshotJson: mediumtext('snapshot_json').notNull(),
  descriptionRev: int('description_rev', { unsigned: true }).notNull().default(0),
  slopVersion: varchar('slop_version', { length: 32 }),
  guidelinesSha256: char('guidelines_sha256', { length: 64 }),
  exitCode: int('exit_code'),
  scanJson: mediumtext('scan_json'),
  reportJson: mediumtext('report_json'),
  verdictJson: mediumtext('verdict_json'),
  advisorSessionId: char('advisor_session_id', { length: 36 }),
  advisorCallerId: char('advisor_caller_id', { length: 36 }),
  advisorEngine: varchar('advisor_engine', { length: 16 }),
  advisorModel: varchar('advisor_model', { length: 128 }),
  advisorReplyEnc: mediumtext('advisor_reply_enc'),
  advisorReplyStatus: varchar('advisor_reply_status', { length: 32 }),
  error: varchar('error', { length: 2000 }),
  createdBy: varchar('created_by', { length: 80 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  completedAt: varchar('completed_at', { length: 100 }),
}, (t) => ({
  client: uniqueIndex('uq_slop_runs_client').on(t.clientKey),
  seq: uniqueIndex('uq_slop_runs_seq').on(t.jobId, t.seq),
  status: index('idx_slop_runs_status').on(t.status),
}));
export type SlopRun = typeof slopRuns.$inferSelect;

export const connectorRecords = mysqlTable('connector_records', {
  id: varchar('id', { length: 160 }).primaryKey(),
  kind: varchar('kind', { length: 24 }).notNull(),
  bodyJson: mediumtext('body_json').notNull(),
  expiresAt: varchar('expires_at', { length: 100 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, t => ({ kind: index('idx_connector_records_kind').on(t.kind), expiry: index('idx_connector_records_expiry').on(t.expiresAt) }));

export const kimiUsageSnapshots = mysqlTable('kimi_usage_snapshots', {
  accountId: bigint('account_id', { mode: 'number', unsigned: true }).primaryKey(),
  planName: varchar('plan_name', { length: 128 }),
  planFetchedAt: varchar('plan_fetched_at', { length: 100 }),
  planErrorCode: varchar('plan_error_code', { length: 48 }),
  fiveHourUsedPercent: double('five_hour_used_percent'),
  fiveHourResetsAt: varchar('five_hour_resets_at', { length: 100 }),
  weeklyUsedPercent: double('weekly_used_percent'),
  weeklyResetsAt: varchar('weekly_resets_at', { length: 100 }),
  monthTotalUsedPercent: double('month_total_used_percent'),
  monthTotalResetsAt: varchar('month_total_resets_at', { length: 100 }),
  monthCodeUsedPercent: double('month_code_used_percent'),
  monthCodeResetsAt: varchar('month_code_resets_at', { length: 100 }),
  extraUsageJson: text('extra_usage_json'),
  fetchedAt: varchar('fetched_at', { length: 100 }),
  checkedAt: varchar('checked_at', { length: 100 }).notNull(),
  errorCode: varchar('error_code', { length: 48 }),
});

// ── Plans (card #2; migration 0210) ─────────────────────────────────────────
// Live state is owned by the control plane; checks, journal and revision
// snapshots are cold history. JSON shapes are in services/plans/contract.ts.
export const plans = mysqlTable('plans', {
  id: char('id', { length: 36 }).primaryKey(),
  slug: varchar('slug', { length: 64 }).notNull(),
  title: varchar('title', { length: 255 }).notNull(),
  state: varchar('state', { length: 16 }).notNull().default('draft'),
  outcome: varchar('outcome', { length: 16 }),
  revision: int('revision').notNull().default(1),
  projectId: bigint('project_id', { mode: 'number', unsigned: true }),
  cardRef: json('card_ref').$type<Record<string, unknown>>(),
  requester: json('requester').$type<Record<string, unknown>>().notNull(),
  orderEnc: longtext('order_enc').notNull(),
  orderSha256: char('order_sha256', { length: 64 }).notNull(),
  orderSource: json('order_source').$type<Record<string, unknown>>(),
  repo: json('repo').$type<Record<string, unknown>>(),
  hostIds: json('host_ids').$type<number[]>().notNull(),
  rules: json('rules').$type<Record<string, unknown>>().notNull(),
  startState: json('start_state').$type<Record<string, unknown>>().notNull(),
  target: json('target').$type<Record<string, unknown>>().notNull(),
  coordinatorAddressId: char('coordinator_address_id', { length: 36 }),
  coordinatorSessionId: char('coordinator_session_id', { length: 36 }),
  coordinatorBindingGeneration: int('coordinator_binding_generation'),
  coordinatorTokenHash: char('coordinator_token_hash', { length: 64 }),
  coordinatorGeneration: int('coordinator_generation').notNull().default(0),
  coordinatorDetachedAt: varchar('coordinator_detached_at', { length: 100 }),
  // Migration 0213: a pending operator assignment `{address_id, by, at, reason?}`.
  coordinatorAssignment: json('coordinator_assignment').$type<Record<string, unknown> | null>(),
  journalSeq: int('journal_seq').notNull().default(0),
  journalTail: json('journal_tail').$type<Record<string, unknown>[]>().notNull(),
  createdBy: json('created_by').$type<Record<string, unknown>>().notNull(),
  forceClose: json('force_close').$type<Record<string, unknown>>(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  completedAt: varchar('completed_at', { length: 100 }),
  archivedAt: varchar('archived_at', { length: 100 }),
}, (t) => ({
  slugUnique: uniqueIndex('uq_plans_slug').on(t.slug),
  projectIdx: index('idx_plans_project').on(t.projectId, t.state),
  coordinatorIdx: index('idx_plans_coordinator').on(t.coordinatorAddressId, t.state),
}));

export const planSteps = mysqlTable('plan_steps', {
  id: char('id', { length: 36 }).primaryKey(),
  planId: char('plan_id', { length: 36 }).notNull(),
  stepKey: varchar('step_key', { length: 32 }).notNull(),
  position: int('position').notNull(),
  kind: varchar('kind', { length: 32 }),
  title: varchar('title', { length: 255 }).notNull(),
  goal: text('goal').notNull(),
  dependsOn: json('depends_on').$type<string[]>().notNull(),
  status: varchar('status', { length: 16 }).notNull().default('pending'),
  blockedReason: json('blocked_reason').$type<Record<string, unknown>>(),
  revision: int('revision').notNull().default(1),
  assigneeAddressId: char('assignee_address_id', { length: 36 }),
  assigneeSessionId: char('assignee_session_id', { length: 36 }),
  assigneeBindingGeneration: int('assignee_binding_generation'),
  claimTokenHash: char('claim_token_hash', { length: 64 }),
  claimGeneration: int('claim_generation').notNull().default(0),
  branch: varchar('branch', { length: 255 }),
  worktree: json('worktree').$type<Record<string, unknown>>(),
  links: json('links').$type<Record<string, unknown>>().notNull(),
  result: json('result').$type<Record<string, unknown>>(),
  acceptance: json('acceptance').$type<Record<string, unknown>>(),
  dropReason: text('drop_reason'),
  checksSummary: json('checks_summary').$type<Record<string, unknown>>().notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({
  keyUnique: uniqueIndex('uq_plan_steps_key').on(t.planId, t.stepKey),
  planIdx: index('idx_plan_steps_plan').on(t.planId, t.position),
}));

export const planHandoffs = mysqlTable('plan_handoffs', {
  id: char('id', { length: 36 }).primaryKey(),
  planId: char('plan_id', { length: 36 }).notNull(),
  stepId: char('step_id', { length: 36 }).notNull(),
  purpose: varchar('purpose', { length: 16 }).notNull(),
  label: varchar('label', { length: 64 }).notNull(),
  tokenHash: char('token_hash', { length: 64 }).notNull(),
  issuedBySessionId: char('issued_by_session_id', { length: 36 }).notNull(),
  issuedCoordinatorAddressId: char('issued_coordinator_address_id', { length: 36 }).notNull(),
  state: varchar('state', { length: 16 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({
  tokenUnique: uniqueIndex('uq_plan_handoffs_token').on(t.tokenHash),
  stepIdx: index('idx_plan_handoffs_step').on(t.planId, t.stepId),
}));

export const planComplaints = mysqlTable('plan_complaints', {
  id: char('id', { length: 36 }).primaryKey(),
  planId: char('plan_id', { length: 36 }).notNull(),
  stepId: char('step_id', { length: 36 }).notNull(),
  complaintKey: varchar('complaint_key', { length: 32 }).notNull(),
  text: text('text').notNull(),
  raisedBy: json('raised_by').$type<Record<string, unknown>>().notNull(),
  state: varchar('state', { length: 16 }).notNull(),
  resolution: text('resolution'),
  followUpStepId: char('follow_up_step_id', { length: 36 }),
  revision: int('revision').notNull().default(1),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({ keyUnique: uniqueIndex('uq_plan_complaints_key').on(t.planId, t.complaintKey) }));

export const planDecisions = mysqlTable('plan_decisions', {
  id: char('id', { length: 36 }).primaryKey(),
  planId: char('plan_id', { length: 36 }).notNull(),
  decisionKey: varchar('decision_key', { length: 32 }).notNull(),
  batchKey: varchar('batch_key', { length: 64 }),
  batchGroup: varchar('batch_group', { length: 120 }),
  title: varchar('title', { length: 255 }).notNull(),
  question: text('question').notNull(),
  options: json('options').$type<Record<string, unknown>[]>().notNull(),
  recommendation: json('recommendation').$type<Record<string, unknown>>(),
  blocksStepKeys: json('blocks_step_keys').$type<string[]>().notNull(),
  state: varchar('state', { length: 16 }).notNull(),
  questionRef: json('question_ref').$type<Record<string, unknown>>(),
  outcome: json('outcome').$type<Record<string, unknown>>(),
  supersedes: json('supersedes').$type<Record<string, unknown>>(),
  revision: int('revision').notNull().default(1),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({
  keyUnique: uniqueIndex('uq_plan_decisions_key').on(t.planId, t.decisionKey),
  batchIdx: index('idx_plan_decisions_batch').on(t.planId, t.batchKey),
}));

export const planLedgerEntries = mysqlTable('plan_ledger_entries', {
  id: char('id', { length: 36 }).primaryKey(),
  planId: char('plan_id', { length: 36 }).notNull(),
  stepId: char('step_id', { length: 36 }),
  kind: varchar('kind', { length: 24 }).notNull(),
  locator: varchar('locator', { length: 1024 }).notNull(),
  hostId: bigint('host_id', { mode: 'number', unsigned: true }),
  purpose: varchar('purpose', { length: 500 }).notNull(),
  serverRef: json('server_ref').$type<Record<string, unknown>>(),
  origin: varchar('origin', { length: 16 }).notNull(),
  state: varchar('state', { length: 16 }).notNull(),
  keep: json('keep').$type<Record<string, unknown>>(),
  verification: json('verification').$type<Record<string, unknown>>(),
  createdBy: json('created_by').$type<Record<string, unknown>>().notNull(),
  revision: int('revision').notNull().default(1),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
}, (t) => ({ planIdx: index('idx_plan_ledger_plan').on(t.planId, t.state) }));

export const planChecks = mysqlTable('plan_checks', {
  id: char('id', { length: 36 }).primaryKey(),
  planId: char('plan_id', { length: 36 }).notNull(),
  stepId: char('step_id', { length: 36 }).notNull(),
  name: varchar('name', { length: 120 }).notNull(),
  command: text('command'),
  outcome: varchar('outcome', { length: 16 }).notNull(),
  counts: json('counts').$type<Record<string, unknown>>(),
  commitSha: varchar('commit_sha', { length: 64 }),
  logRef: json('log_ref').$type<Record<string, unknown>>(),
  ranBy: json('ran_by').$type<Record<string, unknown>>().notNull(),
  ranAt: varchar('ran_at', { length: 100 }).notNull(),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
}, (t) => ({ stepIdx: index('idx_plan_checks_step').on(t.planId, t.stepId, t.ranAt) }));

export const planJournal = mysqlTable('plan_journal', {
  id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
  planId: char('plan_id', { length: 36 }).notNull(),
  seq: int('seq').notNull(),
  at: varchar('at', { length: 100 }).notNull(),
  actor: json('actor').$type<Record<string, unknown>>().notNull(),
  stepKey: varchar('step_key', { length: 32 }),
  kind: varchar('kind', { length: 24 }).notNull(),
  text: varchar('text', { length: 1000 }).notNull(),
}, (t) => ({ seqUnique: uniqueIndex('uq_plan_journal_seq').on(t.planId, t.seq) }));

export const planRevisions = mysqlTable('plan_revisions', {
  planId: char('plan_id', { length: 36 }).notNull(),
  revision: int('revision').notNull(),
  kind: varchar('kind', { length: 16 }).notNull(),
  at: varchar('at', { length: 100 }).notNull(),
  actor: json('actor').$type<Record<string, unknown>>().notNull(),
  diff: json('diff').$type<Record<string, unknown>>(),
  snapshot: longtext('snapshot').notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.planId, t.revision] }) }));

/** Built-in browser (docs/browser.md): whose task it is and when it was last used, never what a script did. */
export const browserTasks = mysqlTable('browser_tasks', {
  id: char('id', { length: 36 }).primaryKey(),
  name: varchar('name', { length: 120 }).notNull(),
  hostId: bigint('host_id', { mode: 'number', unsigned: true }).notNull(),
  addressId: char('address_id', { length: 36 }),
  agentName: varchar('agent_name', { length: 255 }),
  source: varchar('source', { length: 8 }).notNull(),
  status: varchar('status', { length: 16 }).notNull().default('open'),
  runCount: int('run_count', { unsigned: true }).notNull().default(0),
  lastRunId: char('last_run_id', { length: 36 }),
  lastRunStatus: varchar('last_run_status', { length: 16 }),
  createdAt: varchar('created_at', { length: 100 }).notNull(),
  updatedAt: varchar('updated_at', { length: 100 }).notNull(),
  closedAt: varchar('closed_at', { length: 100 }),
}, (t) => ({
  status: index('idx_browser_tasks_status').on(t.status, t.updatedAt),
  host: index('idx_browser_tasks_host').on(t.hostId, t.status),
}));
export type BrowserTask = typeof browserTasks.$inferSelect;
