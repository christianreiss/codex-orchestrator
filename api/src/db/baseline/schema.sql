-- Baseline schema. NOT a migration — it carries no ledger version and the runner
-- never picks it up from `migrations/`. It is how an empty MySQL becomes
-- something the migrations can evolve: 0003 and 0006 carry foreign keys to
-- `coord_projects`/`hosts`, so they extend an existing schema and cannot build
-- one from nothing. See `src/db/README.md`.
--
-- Applied in exactly two places, both of which run the full migration set on top
-- afterwards: `node dist/migrate.js --init-schema` (fresh installs, driven by
-- `bin/install.sh`) and `npm run test:db:setup` (the DB-backed suites). Both
-- refuse a database that already carries application tables, so this file can
-- never overwrite a populated schema.
--
-- Generated from `src/db/schema.ts`, not hand-written, and frozen: a schema
-- change adds a numbered migration and leaves this file unchanged (see
-- `src/db/README.md`). Regenerate only as a deliberate, separate change, from
-- `api/`, with:
--
--   npx tsx scripts/generate-schema-baseline.ts
--
-- The generator strips drizzle statement separators and bounds generated
-- constraint/index names to MySQL's 64-character limit using a stable hash.
-- Short names and all table/column references are preserved. A unique temporary
-- directory forces a complete generation on each invocation; the output replaces
-- this file atomically only after generation succeeds.
--
-- FULLTEXT indexes and foreign keys missing from the typed mirror are still
-- supplied by migrations (notably 0003 and 0006). Foreign keys declared in the
-- mirror are included in the generated baseline.

CREATE TABLE `admin_events` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`type` varchar(64) NOT NULL,
	`host_id` bigint unsigned,
	`payload` json,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `admin_events_id` PRIMARY KEY(`id`)
);

CREATE TABLE `admin_passkeys` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`credential_id` varbinary(1024) NOT NULL,
	`credential_id_hash` char(64) NOT NULL,
	`public_key_pem` text NOT NULL,
	`cose_alg` int NOT NULL,
	`sign_count` bigint unsigned NOT NULL DEFAULT 0,
	`name` varchar(255) NOT NULL DEFAULT '',
	`transports` varchar(255),
	`aaguid` char(36),
	`created_at` varchar(100) NOT NULL,
	`last_used_at` varchar(100),
	CONSTRAINT `admin_passkeys_id` PRIMARY KEY(`id`),
	CONSTRAINT `credential_id_hash` UNIQUE(`credential_id_hash`)
);

CREATE TABLE `admin_password_resets` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`token_hash` char(64) NOT NULL,
	`expires_at` varchar(100) NOT NULL,
	`used_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `admin_password_resets_id` PRIMARY KEY(`id`),
	CONSTRAINT `token_hash` UNIQUE(`token_hash`)
);

CREATE TABLE `admin_sessions` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`token_hash` char(64) NOT NULL,
	`ip` varchar(64),
	`user_agent` varchar(255),
	`created_at` varchar(100) NOT NULL,
	`last_seen_at` varchar(100) NOT NULL,
	`expires_at` varchar(100) NOT NULL,
	CONSTRAINT `admin_sessions_id` PRIMARY KEY(`id`),
	CONSTRAINT `token_hash` UNIQUE(`token_hash`)
);

CREATE TABLE `admin_users` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`name` varchar(255) NOT NULL,
	`username` varchar(64) NOT NULL,
	`email` varchar(255) NOT NULL,
	`password_hash` varchar(255) NOT NULL,
	`access_level` varchar(32) NOT NULL,
	`active` tinyint NOT NULL DEFAULT 1,
	`last_login_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `admin_users_id` PRIMARY KEY(`id`),
	CONSTRAINT `username` UNIQUE(`username`),
	CONSTRAINT `email` UNIQUE(`email`)
);

CREATE TABLE `admin_webauthn_challenges` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`challenge` char(64) NOT NULL,
	`user_id` bigint unsigned,
	`type` varchar(16) NOT NULL,
	`expires_at` varchar(100) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `admin_webauthn_challenges_id` PRIMARY KEY(`id`),
	CONSTRAINT `challenge` UNIQUE(`challenge`)
);

CREATE TABLE `agent_bus_addresses` (
	`launch_name` varchar(96),
	`id` char(36) NOT NULL,
	`address` varchar(48) NOT NULL,
	`display_alias` varchar(96),
	`host_id` bigint unsigned NOT NULL,
	`engine` varchar(16) NOT NULL,
	`username` varchar(255) NOT NULL,
	`cwd` varchar(1024) NOT NULL,
	`cwd_hash` char(64) NOT NULL,
	`enabled` tinyint NOT NULL DEFAULT 1,
	`current_session_id` char(36),
	`last_upstream_session_id` varchar(255),
	`binding_generation` int unsigned NOT NULL DEFAULT 1,
	`continuity` varchar(16) NOT NULL DEFAULT 'native',
	`adapter_protocol` varchar(32),
	`adapter_capabilities` json,
	`readiness` varchar(24) NOT NULL DEFAULT 'offline',
	`receive_heartbeat_at` varchar(100),
	`last_seen_at` varchar(100) NOT NULL,
	`archived_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_bus_addresses_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_bus_addresses_address` UNIQUE(`address`),
	CONSTRAINT `uq_agent_bus_addresses_alias` UNIQUE(`display_alias`),
	CONSTRAINT `uq_agent_bus_addresses_session` UNIQUE(`current_session_id`)
);

CREATE TABLE `agent_bus_conference_members` (
	`launch_name` varchar(96),
	`requested_target` varchar(96),
	`id` char(36) NOT NULL,
	`conference_id` char(36) NOT NULL,
	`address_id` char(36) NOT NULL,
	`conversation_id` char(36),
	`role` varchar(16) NOT NULL DEFAULT 'participant',
	`purpose` varchar(1024),
	`mode` varchar(16) NOT NULL DEFAULT 'attached',
	`state` varchar(16) NOT NULL DEFAULT 'seated',
	`dispatch_message_id` char(36),
	`dispatch_deadline_at` varchar(100),
	`dispatched_at` varchar(100),
	`last_report_at` varchar(100),
	`message_count` int unsigned NOT NULL DEFAULT 0,
	`joined_at` varchar(100) NOT NULL,
	`left_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_bus_conference_members_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_bus_conference_members` UNIQUE(`conference_id`,`address_id`)
);

CREATE TABLE `agent_bus_conferences` (
	`id` char(36) NOT NULL,
	`owner_address_id` char(36) NOT NULL,
	`owner_admin_id` int unsigned,
	`topic` varchar(255),
	`purpose` varchar(1024),
	`pin` char(4),
	`pin_expires_at` varchar(100),
	`status` varchar(16) NOT NULL DEFAULT 'open',
	`max_members` int unsigned NOT NULL DEFAULT 8,
	`deadline_at` varchar(100) NOT NULL,
	`adjourn_reason` varchar(255),
	`adjourned_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_bus_conferences_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_bus_conferences_pin` UNIQUE(`pin`)
);

CREATE TABLE `agent_bus_conversations` (
	`id` char(36) NOT NULL,
	`address_a_id` char(36) NOT NULL,
	`address_b_id` char(36) NOT NULL,
	`created_by_address_id` char(36) NOT NULL,
	`next_sequence` bigint unsigned NOT NULL DEFAULT 1,
	`status` varchar(16) NOT NULL DEFAULT 'open',
	`last_activity_at` varchar(100) NOT NULL,
	`canceled_by` varchar(191),
	`cancel_reason` varchar(255),
	`canceled_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_bus_conversations_id` PRIMARY KEY(`id`)
);

CREATE TABLE `agent_bus_messages` (
	`owner_instance_id` CHAR(36) NULL,
	`ownership_mode` VARCHAR(16) NOT NULL DEFAULT 'timed',
  `delivery_class` VARCHAR(16) NOT NULL DEFAULT 'information',
  `coalesce_key` VARCHAR(128) NULL,
  `related_work_id` CHAR(36) NULL,
  `event_count` INT UNSIGNED NOT NULL DEFAULT 1,
  `event_first_at` VARCHAR(100) NULL,
  `event_last_at` VARCHAR(100) NULL,
  `digest_id` CHAR(36) NULL,
  `superseded_by_id` CHAR(36) NULL,
  `presented_at` VARCHAR(100) NULL,
	`sender_name` varchar(96),
	`target_name` varchar(96),
	`requested_target` varchar(96),
  `execution_contract_version` INT UNSIGNED NOT NULL DEFAULT 1,
  `work_kind` VARCHAR(16) NULL,
  `task_result_status` VARCHAR(16) NULL,
  `execution_version` INT UNSIGNED NOT NULL DEFAULT 1,
	`id` char(36) NOT NULL,
	`dispatch_order` bigint unsigned AUTO_INCREMENT NOT NULL,
	`conversation_id` char(36) NOT NULL,
	`sequence` bigint unsigned NOT NULL,
	`reply_to_message_id` char(36),
	`redrive_of_message_id` char(36),
	`sender_address_id` char(36) NOT NULL,
	`sender_session_id` char(36),
	`target_session_id` char(36),
	`presence_notice_key` varchar(100),
	`awaiting_presence` tinyint NOT NULL DEFAULT 0,
	`target_address_id` char(36) NOT NULL,
	`source_engine` varchar(16) NOT NULL,
	`target_engine` varchar(16) NOT NULL,
	`kind` varchar(16) NOT NULL DEFAULT 'message',
	`content_enc` longtext NOT NULL,
	`content_bytes` int unsigned NOT NULL,
	`client_message_id` char(36) NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'queued',
	`attempts` int unsigned NOT NULL DEFAULT 0,
	`next_attempt_at` varchar(100) NOT NULL,
	`lease_owner` varchar(191),
	`lease_until` varchar(100),
	`claim_id` char(36),
	`relay_generation` int unsigned,
	`target_binding_generation` int unsigned,
	`delivery_session_id` char(36),
	`delivery_upstream_session_id` varchar(255),
	`quota_emulation_wait` json,
	`expires_at` varchar(100) NOT NULL,
	`last_error_code` varchar(64),
	`last_error_enc` longtext,
	`cancel_requested_at` varchar(100),
	`accepted_at` varchar(100),
	`completed_at` varchar(100),
	`ambiguous_at` varchar(100),
	`dead_at` varchar(100),
	`expired_at` varchar(100),
	`canceled_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	INDEX `idx_agent_bus_messages_digest` (`digest_id`, `dispatch_order`),
	INDEX `idx_agent_bus_messages_queue_class` (`target_address_id`, `status`, `delivery_class`, `dispatch_order`),
	CONSTRAINT `agent_bus_messages_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_bus_messages_presence_notice` UNIQUE(`presence_notice_key`),
	CONSTRAINT `uq_agent_bus_messages_dispatch_order` UNIQUE(`dispatch_order`),
	CONSTRAINT `uq_agent_bus_messages_sender_client` UNIQUE(`sender_address_id`,`client_message_id`),
	CONSTRAINT `uq_agent_bus_messages_conversation_sequence` UNIQUE(`conversation_id`,`sequence`)
);

CREATE TABLE `agent_bus_relays` (
	`id` char(36) NOT NULL,
	`host_id` bigint unsigned NOT NULL,
	`username` varchar(255) NOT NULL,
	`instance_id` char(36) NOT NULL,
	`generation` int unsigned NOT NULL DEFAULT 1,
	`token_hash` char(64),
	`token_expires_at` varchar(100),
	`host_auth_fingerprint` char(64) NOT NULL,
	`wrapper_version` varchar(64) NOT NULL,
	`capabilities` json,
	`status` varchar(16) NOT NULL DEFAULT 'active',
	`heartbeat_at` varchar(100) NOT NULL,
	`stop_requested_at` varchar(100),
	`stopped_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_bus_relays_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_bus_relays_host_user` UNIQUE(`host_id`,`username`)
);

CREATE TABLE `agent_events` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`session_id` char(36) NOT NULL,
	`client_event_id` varchar(64) NOT NULL,
	`event_type` varchar(32) NOT NULL,
	`source` varchar(24) NOT NULL,
	`payload_enc` longtext NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_events_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_events_session_client` UNIQUE(`session_id`,`client_event_id`)
);

CREATE TABLE `agent_messages` (
	`owner_binding_generation` INT UNSIGNED NULL,
	`owner_instance_id` CHAR(36) NULL,
	`ownership_mode` VARCHAR(16) NOT NULL DEFAULT 'timed',
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`message_id` char(36) NOT NULL,
	`session_id` char(36) NOT NULL,
	`portal_user_id` bigint unsigned,
	`admin_user_id` bigint unsigned,
	`kind` varchar(16) NOT NULL DEFAULT 'message',
	`prompt_id` char(36),
	`client_message_id` char(36) NOT NULL,
	`content_enc` longtext NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'queued',
	`attempts` int unsigned NOT NULL DEFAULT 0,
	`next_attempt_at` varchar(100) NOT NULL,
	`lease_owner` varchar(191),
	`lease_until` varchar(100),
	`upstream_id` varchar(255),
	`last_error` text,
	`accepted_at` varchar(100),
	`canceled_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	`metadata_enc` longtext,
	CONSTRAINT `agent_messages_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_messages_message_id` UNIQUE(`message_id`),
	CONSTRAINT `uq_agent_messages_session_client` UNIQUE(`session_id`,`client_message_id`)
);

CREATE TABLE `agent_policy_profile_assignments` (
	`host_id` bigint unsigned NOT NULL,
	`profile_id` bigint unsigned NOT NULL,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_policy_profile_assignments_host_id` PRIMARY KEY(`host_id`)
);

CREATE TABLE `agent_policy_profiles` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`name` varchar(120) NOT NULL,
	`description` varchar(500),
	`levels` json NOT NULL,
	`is_default` tinyint NOT NULL DEFAULT 0,
	`revision` int unsigned NOT NULL DEFAULT 1,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_policy_profiles_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_agent_policy_profiles_name` UNIQUE(`name`)
);



CREATE TABLE `agent_prompts` (
	`id` char(36) NOT NULL,
	`session_id` char(36) NOT NULL,
	`event_id` bigint unsigned,
	`question_enc` longtext NOT NULL,
	`options_enc` longtext,
	`status` varchar(16) NOT NULL DEFAULT 'open',
	`answered_by_user_id` bigint unsigned,
	`answer_message_id` char(36),
	`version` int unsigned NOT NULL DEFAULT 1,
	`created_at` varchar(100) NOT NULL,
	`answered_at` varchar(100),
	`expires_at` varchar(100),
	`answer_mode` varchar(16) NOT NULL DEFAULT 'both',
	`choices_enc` longtext,
	CONSTRAINT `agent_prompts_id` PRIMARY KEY(`id`)
);

CREATE TABLE `agent_sessions` (
	`id` char(36) NOT NULL,
	`host_id` bigint unsigned NOT NULL,
	`launch_name` varchar(96),
	`provider_account_id` bigint unsigned,
	`engine` varchar(16) NOT NULL,
	`username` varchar(255) NOT NULL,
	`cwd` varchar(1024) NOT NULL,
	`workspace` json,
	`activity` json,
	`upstream_session_id` varchar(255),
	`agent_bus_address_id` char(36),
	`invocation_kind` varchar(24) NOT NULL,
	`status` varchar(24) NOT NULL DEFAULT 'starting',
	`relay_enabled` tinyint NOT NULL DEFAULT 0,
	`relay_heartbeat_at` varchar(100),
	`active_turn_id` varchar(255),
	`close_requested_at` varchar(100),
	`adapter_protocol` varchar(32),
	`adapter_capabilities` json,
	`receive_heartbeat_at` varchar(100),
	`receiver` json,
	`binding_generation` int unsigned NOT NULL DEFAULT 0,
	`suspend_attachment_generation` int unsigned,
	`suspend_recovery_until` varchar(100),
	`host_auth_fingerprint` char(64) NOT NULL,
	`bridge_token_hash` char(64) NOT NULL,
	`bridge_expires_at` varchar(100) NOT NULL,
	`started_at` varchar(100) NOT NULL,
	`heartbeat_at` varchar(100) NOT NULL,
	`ended_at` varchar(100),
	`expires_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_sessions_id` PRIMARY KEY(`id`)
);

CREATE TABLE `agent_transfer_events` (
	`id` char(36) NOT NULL,
	`transfer_id` char(36) NOT NULL,
	`action` varchar(32) NOT NULL,
	`actor_kind` varchar(16) NOT NULL,
	`actor_label` varchar(255),
	`source_host_id` bigint unsigned,
	`detail` text,
	`created_at` varchar(100) NOT NULL,
	`seq` bigint unsigned AUTO_INCREMENT NOT NULL,
	CONSTRAINT `agent_transfer_events_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_transfer_events_seq` UNIQUE(`seq`)
);

CREATE TABLE `agent_transfers` (
	`id` char(36) NOT NULL,
	`name` varchar(255) NOT NULL,
	`description` text,
	`mime_type` varchar(255),
	`size_bytes` bigint unsigned NOT NULL DEFAULT 0,
	`content_sha256` char(64),
	`expected_size_bytes` bigint unsigned,
	`expected_sha256` char(64),
	`storage_path` varchar(512) NOT NULL,
	`status` varchar(32) NOT NULL,
	`source_host_id` bigint unsigned,
	`uploaded_by` varchar(255),
	`uploaded_from` varchar(512),
	`requested_ttl_seconds` int unsigned,
	`download_count` int unsigned NOT NULL DEFAULT 0,
	`expires_at` varchar(100) NOT NULL,
	`sealed_at` varchar(100),
	`purged_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_transfers_id` PRIMARY KEY(`id`)
);

CREATE TABLE `agents_document_state` (
	`id` tinyint NOT NULL,
	`mode` varchar(16) NOT NULL,
	`active_document_id` bigint unsigned,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	`engine` varchar(16) NOT NULL DEFAULT 'codex',
	CONSTRAINT `agents_document_state_id` PRIMARY KEY(`id`)
);

CREATE TABLE `agents_documents` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`sha256` char(64) NOT NULL,
	`body` longtext NOT NULL,
	`builder_state` json,
	`source_host_id` bigint unsigned,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	`engine` varchar(16) NOT NULL DEFAULT 'codex',
	CONSTRAINT `agents_documents_id` PRIMARY KEY(`id`)
);

CREATE TABLE `auth_canonical_heads` (
	`engine` varchar(16) NOT NULL,
	`payload_id` bigint unsigned NOT NULL,
	`generation` bigint unsigned NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `auth_canonical_heads_engine` PRIMARY KEY(`engine`)
);

CREATE TABLE `auth_entries` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`payload_id` bigint unsigned NOT NULL,
	`target` varchar(255) NOT NULL,
	`token` text NOT NULL,
	`token_type` varchar(32) DEFAULT 'bearer',
	`organization` varchar(255),
	`project` varchar(255),
	`api_base` varchar(255),
	`meta` json,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `auth_entries_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_entry_target` UNIQUE(`payload_id`,`target`)
);

CREATE TABLE `auth_payloads` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`account_id` bigint unsigned,
	`last_refresh` varchar(100) NOT NULL,
	`sha256` char(64) NOT NULL,
	`source_host_id` bigint unsigned,
	`created_at` varchar(100) NOT NULL,
	`body` longtext,
	`verification_state` varchar(16) NOT NULL DEFAULT 'pending',
	`verification_checked_at` varchar(100),
	`verification_reason` varchar(500),
	`engine` varchar(16) NOT NULL DEFAULT 'codex',
	`generation` bigint unsigned,
	`source_kind` varchar(32) NOT NULL DEFAULT 'legacy',
	`parent_payload_id` bigint unsigned,
	`credential_kind` varchar(32),
	`fingerprint_kid` varchar(191),
	`access_fingerprint` char(64),
	`refresh_fingerprint` char(64),
	`pair_fingerprint` char(64),
	`credential_issued_at` varchar(100),
	`access_expires_at` varchar(100),
	`refresh_expires_at` varchar(100),
	`superseded_at` varchar(100),
	`purge_after` varchar(100),
	CONSTRAINT `auth_payloads_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_auth_payloads_engine_generation` UNIQUE(`engine`,`account_id`,`generation`)
);

CREATE TABLE `auth_seed_tokens` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`account_id` bigint unsigned,
	`token` char(64) NOT NULL,
	`token_enc` longtext,
	`base_url` varchar(255),
	`engine` varchar(16) NOT NULL DEFAULT 'codex',
	`expires_at` varchar(100) NOT NULL,
	`used_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `auth_seed_tokens_id` PRIMARY KEY(`id`),
	CONSTRAINT `token` UNIQUE(`token`)
);

CREATE TABLE `chatgpt_usage_snapshots` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`account_id` bigint unsigned,
	`host_id` bigint unsigned,
	`status` varchar(16) NOT NULL,
	`plan_type` varchar(64),
	`rate_allowed` tinyint,
	`rate_limit_reached` tinyint,
	`primary_used_percent` int unsigned,
	`primary_limit_seconds` bigint unsigned,
	`primary_reset_after_seconds` bigint unsigned,
	`primary_reset_at` varchar(100),
	`secondary_used_percent` int unsigned,
	`secondary_limit_seconds` bigint unsigned,
	`secondary_reset_after_seconds` bigint unsigned,
	`secondary_reset_at` varchar(100),
	`spark_limit_name` varchar(128),
	`spark_metered_feature` varchar(128),
	`spark_rate_allowed` tinyint,
	`spark_rate_limit_reached` tinyint,
	`spark_primary_used_percent` int unsigned,
	`spark_primary_limit_seconds` bigint unsigned,
	`spark_primary_reset_after_seconds` bigint unsigned,
	`spark_primary_reset_at` varchar(100),
	`spark_secondary_used_percent` int unsigned,
	`spark_secondary_limit_seconds` bigint unsigned,
	`spark_secondary_reset_after_seconds` bigint unsigned,
	`spark_secondary_reset_at` varchar(100),
	`has_credits` tinyint,
	`unlimited` tinyint,
	`credit_balance` varchar(128),
	`approx_local_messages` text,
	`approx_cloud_messages` text,
	`raw` longtext,
	`error` text,
	`fetched_at` varchar(100) NOT NULL,
	`next_eligible_at` varchar(100) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `chatgpt_usage_snapshots_id` PRIMARY KEY(`id`)
);

CREATE TABLE `claude_artifacts` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`kind` varchar(32) NOT NULL,
	`slug` varchar(255) NOT NULL,
	`sha256` char(64) NOT NULL,
	`display_name` varchar(255),
	`description` text,
	`model` varchar(128),
	`frontmatter` json,
	`body` longtext NOT NULL,
	`source_host_id` bigint unsigned,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	`deleted_at` varchar(100),
	`engine` varchar(16),
	CONSTRAINT `claude_artifacts_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_claude_artifacts_kind_slug` UNIQUE(`kind`,`slug`)
);

CREATE TABLE `claude_usage_snapshots` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`account_id` bigint unsigned,
	`host_id` bigint unsigned,
	`source` varchar(32) NOT NULL DEFAULT 'statusline',
	`five_hour_used_percent` int unsigned,
	`five_hour_resets_at` varchar(100),
	`seven_day_used_percent` int unsigned,
	`seven_day_resets_at` varchar(100),
	`fetched_at` varchar(100) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `claude_usage_snapshots_id` PRIMARY KEY(`id`)
);

CREATE TABLE `cli_auth_requests` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`request_id` char(64) NOT NULL,
	`request_id_enc` longtext,
	`user_code` char(9) NOT NULL,
	`user_code_hash` char(64) NOT NULL,
	`fqdn` varchar(255) NOT NULL,
	`secure` tinyint NOT NULL DEFAULT 1,
	`status` varchar(16) NOT NULL DEFAULT 'pending',
	`approved_by_user_id` bigint unsigned,
	`host_id` bigint unsigned,
	`api_key_enc` longtext,
	`ip` varchar(64),
	`user_agent` varchar(255),
	`expires_at` varchar(100) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	`approved_at` varchar(100),
	`consumed_at` varchar(100),
	`engine` varchar(16) NOT NULL DEFAULT 'codex',
	CONSTRAINT `cli_auth_requests_id` PRIMARY KEY(`id`),
	CONSTRAINT `request_id` UNIQUE(`request_id`)
);

CREATE TABLE `client_config_documents` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`sha256` char(64) NOT NULL,
	`body` longtext NOT NULL,
	`settings` json,
	`source_host_id` bigint unsigned,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	`engine` varchar(16) NOT NULL DEFAULT 'codex',
	CONSTRAINT `client_config_documents_id` PRIMARY KEY(`id`)
);

CREATE TABLE `companion_devices` (
	`id` char(36) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`name` varchar(100) NOT NULL,
	`token_hash` char(64) NOT NULL,
	`fcm_token_enc` longtext,
	`notifications` tinyint NOT NULL DEFAULT 1,
	`event_cursor` bigint unsigned NOT NULL DEFAULT 0,
	`visible_session_id` char(36),
	`visible_until` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`last_seen_at` varchar(100) NOT NULL,
	`expires_at` varchar(100) NOT NULL,
	`revoked_at` varchar(100),
	CONSTRAINT `companion_devices_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_companion_device_token` UNIQUE(`token_hash`)
);

CREATE TABLE `companion_follows` (
	`device_id` char(36) NOT NULL,
	`session_id` char(36) NOT NULL,
	CONSTRAINT `companion_follows_device_id_session_id_pk` PRIMARY KEY(`device_id`,`session_id`)
);

CREATE TABLE `companion_notifications` (
	`id` char(36) NOT NULL,
	`device_id` char(36) NOT NULL,
	`source_key` varchar(100) NOT NULL,
	`kind` varchar(24) NOT NULL,
	`target_id` varchar(64) NOT NULL,
	`state` varchar(16) NOT NULL DEFAULT 'pending',
	`attempts` int NOT NULL DEFAULT 0,
	`next_attempt_at` varchar(100) NOT NULL,
	`expires_at` varchar(100) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `companion_notifications_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_companion_notification_source` UNIQUE(`device_id`,`source_key`)
);

CREATE TABLE `companion_pairings` (
	`token_hash` char(64) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`expires_at` varchar(100) NOT NULL,
	CONSTRAINT `companion_pairings_token_hash` PRIMARY KEY(`token_hash`)
);

CREATE TABLE `coord_project_board_columns` (
	`id` char(36) NOT NULL,
	`board_id` char(36) NOT NULL,
	`project_id` bigint unsigned NOT NULL,
	`column_key` varchar(64) NOT NULL,
	`title` varchar(255) NOT NULL,
	`position` int unsigned NOT NULL,
	`wip_limit` int unsigned,
	`allowed_roles` json,
	`default_next_column_id` char(36),
	`is_intake` tinyint NOT NULL DEFAULT 0,
	`is_terminal` tinyint NOT NULL DEFAULT 0,
	`is_blocked` tinyint NOT NULL DEFAULT 0,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `coord_project_board_columns_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_coord_project_board_columns_key` UNIQUE(`board_id`,`column_key`)
);

CREATE TABLE `coord_project_boards` (
	`id` char(36) NOT NULL,
	`project_id` bigint unsigned NOT NULL,
	`slug` varchar(64) NOT NULL DEFAULT 'default',
	`title` varchar(255) NOT NULL,
	`next_card_number` bigint unsigned NOT NULL DEFAULT 1,
	`claim_ttl_seconds` int unsigned,
	`archived_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `coord_project_boards_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_coord_project_boards_slug` UNIQUE(`project_id`,`slug`)
);

CREATE TABLE `coord_project_card_deps` (
	`id` char(36) NOT NULL,
	`project_id` bigint unsigned NOT NULL,
	`card_id` char(36) NOT NULL,
	`depends_on_card_id` char(36) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `coord_project_card_deps_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_coord_project_card_deps_edge` UNIQUE(`card_id`,`depends_on_card_id`)
);

CREATE TABLE `coord_project_cards` (
	`claim_uncertainty_reason` VARCHAR(32) NULL,
	`claim_native_instance_id` CHAR(36) NULL,
	`claim_binding_generation` INT NULL,
	`claim_session_id` CHAR(36) NULL,
	`claim_ownership_mode` VARCHAR(16) NOT NULL DEFAULT 'timed',
	`id` char(36) NOT NULL,
	`project_id` bigint unsigned NOT NULL,
	`board_id` char(36) NOT NULL,
	`column_id` char(36) NOT NULL,
	`card_number` bigint unsigned NOT NULL,
	`title` varchar(255) NOT NULL,
	`detail` longtext NOT NULL,
	`labels` json,
	`priority` int NOT NULL DEFAULT 0,
	`blocked_reason` varchar(500),
	`due_at` varchar(100),
	`source_todo_id` bigint unsigned,
	`created_by_host_id` bigint unsigned,
	`claim_role` varchar(32),
	`claimed_by_host_id` bigint unsigned,
	`claimed_by_username` varchar(255),
	`claimed_worktree_path` varchar(1024),
	`claimed_worktree_hash` char(64),
	`claimed_agent_bus_address_id` char(36),
	`claim_client_request_id` varchar(191),
	`claimed_at` varchar(100),
	`claim_expires_at` varchar(100),
	`claim_released_at` varchar(100),
	`claim_release_reason` varchar(255),
	`entered_column_at` varchar(100) NOT NULL,
	`archived_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `coord_project_cards_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_coord_project_cards_number` UNIQUE(`project_id`,`card_number`),
	CONSTRAINT `uq_coord_project_cards_todo` UNIQUE(`project_id`,`source_todo_id`)
);

CREATE TABLE `coord_project_events` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`project_id` bigint unsigned NOT NULL,
	`seq` bigint unsigned NOT NULL,
	`event_type` varchar(64) NOT NULL,
	`action` varchar(64) NOT NULL,
	`entity_type` varchar(64),
	`entity_id` varchar(64),
	`payload_json` json,
	`source_host_id` bigint unsigned,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `coord_project_events_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_coord_project_event_seq` UNIQUE(`project_id`,`seq`)
);

CREATE TABLE `coord_project_feedback` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`project_id` bigint unsigned NOT NULL,
	`type` varchar(32) NOT NULL,
	`title` varchar(255) NOT NULL,
	`body` longtext NOT NULL,
	`status` varchar(32) NOT NULL DEFAULT 'open',
	`source_host_id` bigint unsigned,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `coord_project_feedback_id` PRIMARY KEY(`id`)
);

CREATE TABLE `coord_project_files` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`project_id` bigint unsigned NOT NULL,
	`stored_name` varchar(255) NOT NULL,
	`description` text,
	`content` longtext NOT NULL,
	`content_encoding` varchar(16) NOT NULL DEFAULT 'utf8',
	`content_sha256` char(64) NOT NULL,
	`mime_type` varchar(255),
	`source_host_id` bigint unsigned,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `coord_project_files_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_coord_project_file_name` UNIQUE(`project_id`,`stored_name`)
);

CREATE TABLE `coord_project_memories` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`project_id` bigint unsigned NOT NULL,
	`memory_key` varchar(128) NOT NULL,
	`content` longtext NOT NULL,
	`metadata` json,
	`tags` json,
	`tags_text` text,
	`source_host_id` bigint unsigned,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `coord_project_memories_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_coord_project_memory_key` UNIQUE(`project_id`,`memory_key`)
);

CREATE TABLE `coord_project_notes` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`project_id` bigint unsigned NOT NULL,
	`header` varchar(255) NOT NULL,
	`body` longtext NOT NULL,
	`source_host_id` bigint unsigned,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `coord_project_notes_id` PRIMARY KEY(`id`)
);

CREATE TABLE `coord_project_todos` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`project_id` bigint unsigned NOT NULL,
	`title` varchar(255) NOT NULL,
	`detail` longtext NOT NULL,
	`done` tinyint NOT NULL DEFAULT 0,
	`done_at` varchar(100),
	`source_host_id` bigint unsigned,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `coord_project_todos_id` PRIMARY KEY(`id`)
);

CREATE TABLE `coord_projects` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`slug` varchar(255) NOT NULL,
	`about_json` json,
	`roster_markdown` longtext,
	`latest_event_seq` bigint unsigned NOT NULL DEFAULT 0,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	`archived_at` varchar(100),
	CONSTRAINT `coord_projects_id` PRIMARY KEY(`id`),
	CONSTRAINT `slug` UNIQUE(`slug`)
);

CREATE TABLE `dashboard_graph_claude_quota_snapshots` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`snapshot_at` varchar(100) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `dashboard_graph_claude_quota_snapshots_id` PRIMARY KEY(`id`)
);

CREATE TABLE `dashboard_graph_quota_snapshots` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`fetched_at` varchar(100) NOT NULL,
	`primary_used_percent` int unsigned,
	`primary_limit_seconds` bigint unsigned,
	`secondary_used_percent` int unsigned,
	`secondary_limit_seconds` bigint unsigned,
	`spark_primary_used_percent` int unsigned,
	`spark_primary_limit_seconds` bigint unsigned,
	`spark_secondary_used_percent` int unsigned,
	`spark_secondary_limit_seconds` bigint unsigned,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL DEFAULT '1970-01-01T00:00:00Z',
	CONSTRAINT `dashboard_graph_quota_snapshots_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_dashboard_graph_quota_fetched` UNIQUE(`fetched_at`)
);

CREATE TABLE `git_clones` (
	`id` char(36) NOT NULL,
	`host_id` bigint unsigned NOT NULL,
	`clone_key` char(64) NOT NULL,
	`clone_dir` varchar(1024) NOT NULL,
	`repo_root` varchar(1024) NOT NULL,
	`remote_url` varchar(1024),
	`remote_key` char(64),
	`default_branch` varchar(255),
	`first_seen_at` varchar(100) NOT NULL,
	`last_seen_at` varchar(100) NOT NULL,
	`archived_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `git_clones_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_git_clones_host_clone` UNIQUE(`host_id`,`clone_key`)
);

CREATE TABLE `git_merge_requests` (
	`id` char(36) NOT NULL,
	`clone_id` char(36) NOT NULL,
	`worktree_id` char(36) NOT NULL,
	`client_request_id` varchar(191) NOT NULL,
	`target_branch` varchar(255) NOT NULL,
	`base_sha` varchar(64),
	`head_sha` varchar(64),
	`changed_paths` json,
	`verdict` varchar(16) NOT NULL,
	`decided_by` varchar(16) NOT NULL,
	`reason` text,
	`overlap` json,
	`holder_worktree_id` char(36),
	`model` varchar(128),
	`lease_expires_at` varchar(100),
	`requested_at` varchar(100) NOT NULL,
	`decided_at` varchar(100) NOT NULL,
	`renewed_at` varchar(100),
	`reported_outcome` varchar(16),
	`reported_target_head_sha` varchar(64),
	`outcome_reported_at` varchar(100),
	`completed_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `git_merge_requests_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_git_merge_requests_client` UNIQUE(`worktree_id`,`client_request_id`)
);

CREATE TABLE `git_worktrees` (
	`uncertainty_reason` VARCHAR(32) NULL,
	`ownership_mode` VARCHAR(16) NOT NULL DEFAULT 'timed',
	`native_instance_id` CHAR(36) NULL,
	`id` char(36) NOT NULL,
	`clone_id` char(36) NOT NULL,
	`host_id` bigint unsigned NOT NULL,
	`worktree_path` varchar(1024) NOT NULL,
	`worktree_hash` char(64) NOT NULL,
	`username` varchar(255) NOT NULL,
	`engine` varchar(16),
	`agent_bus_address_id` char(36),
	`agent_session_id` char(36),
	`agent_binding_generation` int unsigned,
	`branch` varchar(255),
	`head_sha` varchar(64),
	`head_observed_at` varchar(100),
	`task` text,
	`declared_paths` json,
	`target_branch` varchar(255),
	`status` varchar(16) NOT NULL DEFAULT 'active',
	`registered_at` varchar(100) NOT NULL,
	`heartbeat_at` varchar(100) NOT NULL,
	`expires_at` varchar(100) NOT NULL,
	`released_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `git_worktrees_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_git_worktrees_clone_path` UNIQUE(`clone_id`,`worktree_hash`)
);

CREATE TABLE `grok_auth_refresh_state` (
	`account_id` bigint unsigned NOT NULL,
	`state` varchar(24) NOT NULL DEFAULT 'idle',
	`attempt_id` varchar(64),
	`base_payload_id` bigint unsigned,
	`base_generation` bigint unsigned,
	`pending_payload_id` bigint unsigned,
	`response_enc` longtext,
	`next_attempt_at` varchar(100),
	`error_code` varchar(100),
	`started_at` varchar(100),
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `grok_auth_refresh_state_account_id` PRIMARY KEY(`account_id`)
);

CREATE TABLE `grok_usage_snapshots` (
	`plan_name` varchar(128),
	`plan_fetched_at` varchar(100),
	`plan_error_code` varchar(48),
	`account_id` bigint unsigned NOT NULL,
	`used_percent` double,
	`period_type` varchar(16),
	`period_starts_at` varchar(100),
	`period_resets_at` varchar(100),
	`shared` tinyint,
	`fetched_at` varchar(100),
	`checked_at` varchar(100) NOT NULL,
	`error_code` varchar(48),
	CONSTRAINT `grok_usage_snapshots_account_id` PRIMARY KEY(`account_id`)
);

CREATE TABLE `host_auth_digests` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`host_id` bigint unsigned NOT NULL,
	`digest` varchar(128) NOT NULL,
	`last_seen` varchar(100) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	`engine` varchar(16) NOT NULL DEFAULT 'codex',
	CONSTRAINT `host_auth_digests_id` PRIMARY KEY(`id`),
	CONSTRAINT `unique_host_digest` UNIQUE(`host_id`,`engine`,`digest`)
);

CREATE TABLE `host_auth_states` (
	`host_id` bigint unsigned NOT NULL,
	`payload_id` bigint unsigned NOT NULL,
	`seen_digest` char(64) NOT NULL,
	`seen_at` varchar(100) NOT NULL,
	`engine` varchar(16) NOT NULL DEFAULT 'codex',
	CONSTRAINT `host_auth_states_host_id_engine_pk` PRIMARY KEY(`host_id`,`engine`)
);

CREATE TABLE `host_users` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`host_id` bigint unsigned NOT NULL,
	`username` varchar(255) NOT NULL,
	`hostname` varchar(255),
	`first_seen` varchar(100) NOT NULL,
	`last_seen` varchar(100) NOT NULL,
	CONSTRAINT `host_users_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_host_user` UNIQUE(`host_id`,`username`)
);

CREATE TABLE `hosts` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`fqdn` varchar(255) NOT NULL,
	`api_key` char(64) NOT NULL,
	`api_key_hash` char(64),
	`api_key_enc` longtext,
	`status` varchar(32) NOT NULL DEFAULT 'active',
	`secure` tinyint NOT NULL DEFAULT 1,
	`allow_roaming_ips` tinyint NOT NULL DEFAULT 0,
	`reverse_dns_mode` tinyint,
	`last_contact_at` varchar(100),
	`last_refresh` varchar(100),
	`auth_digest` varchar(128),
	`ip4` varchar(64),
	`ip6` varchar(64),
	`client_version` varchar(64),
	`client_version_override` varchar(64),
	`wrapper_version` varchar(64),
	`agents_document_id_override` bigint unsigned,
	`api_calls` bigint unsigned NOT NULL DEFAULT 0,
	`insecure_enabled_until` datetime,
	`insecure_grace_until` datetime,
	`insecure_window_minutes` int,
	`insecure_session_renewal_blocked` tinyint NOT NULL DEFAULT 0,
	`curl_insecure` tinyint NOT NULL DEFAULT 0,
	`browseros_mcp_enabled` tinyint NOT NULL DEFAULT 0,
	`agent_messaging_enabled` tinyint NOT NULL DEFAULT 0,
	`expires_at` varchar(100),
	`vip` tinyint NOT NULL DEFAULT 0,
	`lane_preference` varchar(16),
	`model_override` varchar(128),
	`reasoning_effort_override` varchar(32),
	`auto_update_override` tinyint,
	`last_cron_check` varchar(100),
	`scaling_exempt` tinyint NOT NULL DEFAULT 0,
	`engines` varchar(32) NOT NULL DEFAULT 'codex',
	`claude_client_version` varchar(64),
	`claude_client_version_override` varchar(64),
	`claude_wrapper_version` varchar(64),
	`claude_auth_digest` varchar(128),
	`claude_model_override` varchar(128),
	`claude_reasoning_effort_override` varchar(32),
	`claude_last_refresh` varchar(100),
	`grok_client_version` varchar(64),
	`kimi_client_version` varchar(64),
	`grok_client_version_override` varchar(64),
	`kimi_client_version_override` varchar(64),
	`grok_wrapper_version` varchar(64),
	`kimi_wrapper_version` varchar(64),
	`grok_auth_digest` varchar(128),
	`kimi_auth_digest` varchar(128),
	`grok_model_override` varchar(128),
	`kimi_model_override` varchar(128),
	`grok_reasoning_effort_override` varchar(32),
	`kimi_reasoning_effort_override` varchar(32),
	`grok_last_refresh` varchar(100),
	`kimi_last_refresh` varchar(100),
	`config_version` bigint unsigned NOT NULL DEFAULT 0,
	`wrapper_track` varchar(16) NOT NULL DEFAULT 'v2',
	`wrapper_canary` tinyint NOT NULL DEFAULT 0,
	`internal_role` varchar(24),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `hosts_id` PRIMARY KEY(`id`),
	CONSTRAINT `fqdn` UNIQUE(`fqdn`),
	CONSTRAINT `api_key` UNIQUE(`api_key`),
	CONSTRAINT `api_key_hash` UNIQUE(`api_key_hash`)
);

CREATE TABLE `insecure_auth_requests` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`host_id` bigint unsigned NOT NULL,
	`status` varchar(24) NOT NULL,
	`request_ip` varchar(64),
	`requested_at` varchar(100) NOT NULL,
	`resolved_at` varchar(100),
	`updated_at` varchar(100) NOT NULL,
	`engine` varchar(16) NOT NULL DEFAULT 'codex',
	CONSTRAINT `insecure_auth_requests_id` PRIMARY KEY(`id`)
);

CREATE TABLE `insecure_domain_allows` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`domain` varchar(255) NOT NULL,
	`window_minutes` int NOT NULL,
	`enabled_until` varchar(100),
	`revoked_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `insecure_domain_allows_id` PRIMARY KEY(`id`),
	CONSTRAINT `idx_insecure_domain_allows_domain` UNIQUE(`domain`)
);

CREATE TABLE `install_tokens` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`token` char(64) NOT NULL,
	`token_enc` longtext,
	`host_id` bigint unsigned NOT NULL,
	`fqdn` varchar(255) NOT NULL,
	`api_key` char(64) NOT NULL,
	`api_key_enc` longtext,
	`base_url` varchar(255),
	`expires_at` varchar(100) NOT NULL,
	`used_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`engine` varchar(16) NOT NULL DEFAULT 'codex',
	CONSTRAINT `install_tokens_id` PRIMARY KEY(`id`),
	CONSTRAINT `token` UNIQUE(`token`)
);

CREATE TABLE `logs` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`host_id` bigint unsigned,
	`action` varchar(64) NOT NULL,
	`details` longtext,
	`created_at` varchar(100) NOT NULL,
	`engine` varchar(16),
	CONSTRAINT `logs_id` PRIMARY KEY(`id`)
);


CREATE TABLE `mcp_memories` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`host_id` bigint unsigned NOT NULL,
	`memory_key` varchar(128) NOT NULL,
	`content` longtext NOT NULL,
	`metadata` json,
	`tags` json,
	`tags_text` text,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	`deleted_at` varchar(100),
	`summary` text,
	`engine` varchar(16),
	CONSTRAINT `mcp_memories_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_memories_host_key` UNIQUE(`host_id`,`memory_key`)
);

CREATE TABLE `mcp_session_tokens` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`token` char(64) NOT NULL,
	`token_enc` longtext,
	`host_id` bigint unsigned NOT NULL,
	`expires_at` varchar(100) NOT NULL,
	`last_used_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `mcp_session_tokens_id` PRIMARY KEY(`id`),
	CONSTRAINT `token` UNIQUE(`token`)
);

CREATE TABLE `openai_api_keys` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`name` varchar(255) NOT NULL,
	`key_prefix` varchar(20) NOT NULL,
	`key_hash` char(64) NOT NULL,
	`key_enc` longtext,
	`admin_user_id` bigint unsigned,
	`is_active` tinyint NOT NULL DEFAULT 1,
	`use_count` bigint unsigned NOT NULL DEFAULT 0,
	`last_used_at` varchar(100),
	`expires_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL DEFAULT '',
	`engine` varchar(16) NOT NULL DEFAULT 'codex',
	`backend_engine` varchar(16),
	CONSTRAINT `openai_api_keys_id` PRIMARY KEY(`id`),
	CONSTRAINT `key_hash` UNIQUE(`key_hash`)
);

CREATE TABLE `provider_account_sessions` (
	`ownership_mode` VARCHAR(16) NOT NULL DEFAULT 'timed',
	`id` varchar(64) NOT NULL,
	`host_id` bigint unsigned NOT NULL,
	`engine` varchar(16) NOT NULL,
	`scope_id` varchar(64) NOT NULL,
	`account_id` bigint unsigned NOT NULL,
	`expires_at` varchar(100) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `provider_account_sessions_id` PRIMARY KEY(`id`)
);

CREATE TABLE `provider_accounts` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`engine` varchar(16) NOT NULL,
	`label` varchar(191) NOT NULL,
	`identity_key` varchar(191),
	`merged_into_account_id` bigint unsigned,
	`state` varchar(16) NOT NULL DEFAULT 'enabled',
	`payload_id` bigint unsigned,
	`generation` bigint unsigned,
	`last_selected_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `provider_accounts_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_provider_account_identity` UNIQUE(`engine`,`identity_key`)
);

CREATE TABLE `provider_banked_resets` (
	`account_id` bigint unsigned NOT NULL,
	`grant_key` char(64) NOT NULL,
	`engine` varchar(16) NOT NULL,
	`label` varchar(255) NOT NULL DEFAULT '',
	`kind` varchar(16) NOT NULL,
	`clears` json NOT NULL,
	`percent_used` json NOT NULL,
	`resets_total` int unsigned NOT NULL DEFAULT 0,
	`resets_left` int unsigned NOT NULL DEFAULT 0,
	`starts_at` varchar(100),
	`ends_at` varchar(100),
	`paused` tinyint NOT NULL DEFAULT 0,
	`usable_now` tinyint NOT NULL DEFAULT 0,
	`use_requires_limit` tinyint NOT NULL DEFAULT 1,
	`unavailable_reason` varchar(64),
	`source` varchar(16) NOT NULL,
	`host_id` bigint unsigned,
	`first_seen_at` varchar(100) NOT NULL,
	`last_seen_at` varchar(100) NOT NULL,
	CONSTRAINT `provider_banked_resets_account_id_grant_key_pk` PRIMARY KEY(`account_id`,`grant_key`)
);

CREATE TABLE `schema_migrations` (
	`version` varchar(32) NOT NULL,
	`name` varchar(191) NOT NULL,
	`checksum` char(64) NOT NULL,
	`statements` int unsigned NOT NULL DEFAULT 0,
	`duration_ms` int unsigned NOT NULL DEFAULT 0,
	`applied_at` varchar(100) NOT NULL,
	`applied_by` varchar(191),
	CONSTRAINT `schema_migrations_version` PRIMARY KEY(`version`)
);

CREATE TABLE `quota_emulation_states` (
	`account_id` bigint unsigned NOT NULL,
	`engine` varchar(16) NOT NULL,
	`period_reset_at` varchar(100) NOT NULL,
	`observed_at` varchar(100) NOT NULL,
	`last_used_percent` double NOT NULL,
	`started_at` varchar(100),
	`resets_at` varchar(100),
	`window_hours` int NOT NULL,
	`consumed_percent` double NOT NULL DEFAULT 0,
	`valid` tinyint NOT NULL DEFAULT 1,
	CONSTRAINT `quota_emulation_states_account_id` PRIMARY KEY(`account_id`)
);

CREATE TABLE `secrets` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`slug` varchar(96) NOT NULL,
	`name` varchar(255) NOT NULL,
	`description` text,
	`value_enc` longtext NOT NULL,
	`source_host_id` bigint unsigned,
	`source_engine` varchar(16),
	`tags` json,
	`tags_text` text,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	`last_rotated_at` varchar(100),
	`deleted_at` varchar(100),
	CONSTRAINT `secrets_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_secrets_slug` UNIQUE(`slug`)
);

CREATE TABLE `shared_memories` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`slug` varchar(160) NOT NULL,
	`title` varchar(255) NOT NULL,
	`summary` text,
	`content` longtext NOT NULL,
	`content_sha256` char(64) NOT NULL,
	`content_length` int unsigned NOT NULL DEFAULT 0,
	`chunk_count` int unsigned NOT NULL DEFAULT 0,
	`revision` int unsigned NOT NULL DEFAULT 1,
	`metadata` json,
	`tags` json,
	`tags_text` text,
	`source_host_id` bigint unsigned,
	`source_engine` varchar(16),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	`deleted_at` varchar(100),
	CONSTRAINT `shared_memories_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_shared_memories_slug` UNIQUE(`slug`)
);

CREATE TABLE `shared_memory_chunks` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`memory_id` bigint unsigned NOT NULL,
	`revision` int unsigned NOT NULL,
	`ordinal` int unsigned NOT NULL,
	`heading` varchar(255),
	`content` text NOT NULL,
	`char_start` int unsigned NOT NULL,
	`char_end` int unsigned NOT NULL,
	`tags_text` text,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `shared_memory_chunks_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_shared_memory_chunk` UNIQUE(`memory_id`,`revision`,`ordinal`)
);

CREATE TABLE `shared_memory_revisions` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`memory_id` bigint unsigned NOT NULL,
	`revision` int unsigned NOT NULL,
	`op` varchar(16) NOT NULL,
	`content_sha256` char(64) NOT NULL,
	`content_length` int unsigned NOT NULL DEFAULT 0,
	`delta_length` int NOT NULL DEFAULT 0,
	`source_host_id` bigint unsigned,
	`source_engine` varchar(16),
	`note` varchar(255),
	`prev_content` longtext,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `shared_memory_revisions_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_shared_memory_revision` UNIQUE(`memory_id`,`revision`)
);

CREATE TABLE `skill_files` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`skill_id` bigint unsigned NOT NULL,
	`path` varchar(512) NOT NULL,
	`sha256` char(64) NOT NULL,
	`content` longtext NOT NULL,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `skill_files_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_skill_files_skill_path` UNIQUE(`skill_id`,`path`)
);

CREATE TABLE `skills` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`slug` varchar(255) NOT NULL,
	`sha256` char(64) NOT NULL,
	`display_name` varchar(255),
	`description` text,
	`manifest` longtext NOT NULL,
	`source_host_id` bigint unsigned,
	`source_type` varchar(64),
	`source_repository` varchar(512),
	`source_path` varchar(512),
	`source_revision` char(40),
	`source_license` varchar(64),
	`bundle_sha256` char(64),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	`deleted_at` varchar(100),
	`engine` varchar(16),
	CONSTRAINT `skills_id` PRIMARY KEY(`id`),
	CONSTRAINT `slug` UNIQUE(`slug`)
);

CREATE TABLE `versions` (
	`name` varchar(191) NOT NULL,
	`version` longtext NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `versions_name` PRIMARY KEY(`name`)
);

CREATE TABLE `wrapper_signing_keys` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`algo` varchar(32) NOT NULL DEFAULT 'ed25519',
	`public_key` text NOT NULL,
	`private_key_enc` longtext,
	`active` tinyint NOT NULL DEFAULT 1,
	`created_at` varchar(40) NOT NULL,
	`rotated_at` varchar(40),
	CONSTRAINT `wrapper_signing_keys_id` PRIMARY KEY(`id`)
);

CREATE TABLE `wrapper_v2_binaries` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`engine` varchar(16) NOT NULL,
	`os` varchar(32) NOT NULL,
	`arch` varchar(32) NOT NULL,
	`version` varchar(64) NOT NULL,
	`sha256` char(64) NOT NULL,
	`size_bytes` bigint unsigned NOT NULL DEFAULT 0,
	`signature` text,
	`published_at` varchar(40) NOT NULL,
	`uploaded_by` varchar(255),
	CONSTRAINT `wrapper_v2_binaries_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_v2_bin_target` UNIQUE(`engine`,`os`,`arch`,`version`)
);

CREATE TABLE `control_plane_owner` (
	`id` tinyint unsigned NOT NULL,
	`epoch` char(36) NOT NULL,
	`sequence` bigint unsigned NOT NULL DEFAULT 0,
	`started_at` varchar(100) NOT NULL,
	CONSTRAINT `control_plane_owner_id` PRIMARY KEY(`id`)
);

CREATE TABLE `control_plane_command_receipts` (
	`principal` varchar(191) NOT NULL,
	`request_id` varchar(64) NOT NULL,
	`kind` varchar(191) NOT NULL,
	`request_digest` char(64) NOT NULL,
	`owner_epoch` char(36) NOT NULL,
	`sequence` bigint unsigned NOT NULL,
	`result_enc` longtext,
	`replay_class` varchar(16) NOT NULL DEFAULT 'legacy',
	`result_state` varchar(16) NOT NULL DEFAULT 'available',
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `control_plane_command_receipts_principal_request_id_pk` PRIMARY KEY(`principal`,`request_id`),
	KEY `command_receipts_retention` (`created_at`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
CREATE INDEX `command_receipts_class_age` ON `control_plane_command_receipts` (`replay_class`,`created_at`);

CREATE TABLE `control_plane_outbox` (
	`id` char(36) NOT NULL,
	`principal` varchar(191) NOT NULL,
	`request_id` varchar(64) NOT NULL,
	`kind` varchar(191) NOT NULL,
	`target` varchar(255) NOT NULL,
	`payload_enc` longtext NOT NULL,
	`status` varchar(32) NOT NULL DEFAULT 'pending',
	`attempts` int unsigned NOT NULL DEFAULT 0,
	`available_at` varchar(100) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	`completed_at` varchar(100),
	CONSTRAINT `control_plane_outbox_id` PRIMARY KEY(`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE INDEX `idx_admin_events_host` ON `admin_events` (`host_id`);
CREATE INDEX `idx_admin_events_type` ON `admin_events` (`type`);
CREATE INDEX `idx_admin_events_created_at` ON `admin_events` (`created_at`);
CREATE INDEX `idx_admin_passkeys_user` ON `admin_passkeys` (`user_id`);
CREATE INDEX `idx_admin_password_resets_user` ON `admin_password_resets` (`user_id`);
CREATE INDEX `idx_admin_password_resets_expires` ON `admin_password_resets` (`expires_at`);
CREATE INDEX `idx_admin_sessions_user` ON `admin_sessions` (`user_id`);
CREATE INDEX `idx_admin_sessions_expires` ON `admin_sessions` (`expires_at`);
CREATE INDEX `idx_admin_users_access` ON `admin_users` (`access_level`);
CREATE INDEX `idx_admin_users_active` ON `admin_users` (`active`);
CREATE INDEX `idx_admin_webauthn_challenges_expires` ON `admin_webauthn_challenges` (`expires_at`);
CREATE INDEX `idx_agent_bus_addresses_discovery` ON `agent_bus_addresses` (`enabled`,`archived_at`,`engine`,`host_id`);
CREATE INDEX `idx_agent_bus_addresses_native` ON `agent_bus_addresses` (`host_id`,`engine`,`username`,`last_upstream_session_id`);
CREATE INDEX `idx_agent_bus_addresses_cwd` ON `agent_bus_addresses` (`host_id`,`engine`,`username`,`cwd_hash`);
CREATE INDEX `idx_agent_bus_conference_members_address` ON `agent_bus_conference_members` (`address_id`,`state`);
CREATE INDEX `idx_agent_bus_conference_members_dispatch` ON `agent_bus_conference_members` (`state`,`dispatch_deadline_at`);
CREATE INDEX `idx_agent_bus_conference_members_conversation` ON `agent_bus_conference_members` (`conversation_id`);
CREATE INDEX `idx_agent_bus_conferences_owner` ON `agent_bus_conferences` (`owner_address_id`,`status`);
CREATE INDEX `idx_agent_bus_conferences_status` ON `agent_bus_conferences` (`status`,`deadline_at`);
CREATE INDEX `idx_agent_bus_conversations_a` ON `agent_bus_conversations` (`address_a_id`,`status`,`last_activity_at`);
CREATE INDEX `idx_agent_bus_conversations_b` ON `agent_bus_conversations` (`address_b_id`,`status`,`last_activity_at`);
CREATE INDEX `idx_agent_bus_conversations_status` ON `agent_bus_conversations` (`status`,`last_activity_at`);
CREATE INDEX `idx_agent_bus_messages_dispatch` ON `agent_bus_messages` (`target_address_id`,`status`,`next_attempt_at`,`dispatch_order`);
CREATE INDEX `idx_agent_bus_messages_conversation` ON `agent_bus_messages` (`conversation_id`,`sequence`);
CREATE INDEX `idx_agent_bus_messages_status` ON `agent_bus_messages` (`status`,`updated_at`);
CREATE INDEX `idx_agent_bus_messages_expiry` ON `agent_bus_messages` (`status`,`expires_at`);
CREATE INDEX `idx_agent_bus_messages_reply` ON `agent_bus_messages` (`reply_to_message_id`);
CREATE INDEX `idx_agent_bus_messages_redrive` ON `agent_bus_messages` (`redrive_of_message_id`);
CREATE INDEX `idx_agent_bus_relays_status` ON `agent_bus_relays` (`status`,`heartbeat_at`);
CREATE INDEX `idx_agent_bus_relays_expiry` ON `agent_bus_relays` (`token_expires_at`);
CREATE INDEX `idx_agent_events_session_cursor` ON `agent_events` (`session_id`,`id`);
CREATE INDEX `idx_agent_events_type` ON `agent_events` (`event_type`,`created_at`);
CREATE INDEX `idx_agent_messages_dispatch` ON `agent_messages` (`session_id`,`status`,`next_attempt_at`,`id`);
CREATE INDEX `idx_agent_messages_user` ON `agent_messages` (`portal_user_id`,`status`);
CREATE INDEX `idx_agent_messages_admin_user` ON `agent_messages` (`admin_user_id`,`status`);
CREATE INDEX `idx_agent_policy_profile_assignments_profile` ON `agent_policy_profile_assignments` (`profile_id`);
CREATE INDEX `idx_agent_policy_profiles_is_default` ON `agent_policy_profiles` (`is_default`);
CREATE INDEX `idx_agent_prompts_session_status` ON `agent_prompts` (`session_id`,`status`);
CREATE INDEX `idx_agent_prompts_expires` ON `agent_prompts` (`expires_at`);
CREATE INDEX `idx_agent_sessions_status` ON `agent_sessions` (`status`,`heartbeat_at`);
CREATE INDEX `idx_agent_sessions_host` ON `agent_sessions` (`host_id`,`engine`);
CREATE INDEX `idx_agent_sessions_expiry` ON `agent_sessions` (`expires_at`);
CREATE INDEX `idx_agent_sessions_address` ON `agent_sessions` (`agent_bus_address_id`,`status`,`heartbeat_at`);
CREATE INDEX `idx_agent_transfer_events_transfer` ON `agent_transfer_events` (`transfer_id`,`created_at`);
CREATE INDEX `idx_agent_transfers_expiry` ON `agent_transfers` (`status`,`expires_at`);
CREATE INDEX `idx_agent_transfers_created_at` ON `agent_transfers` (`created_at`);
CREATE INDEX `idx_agent_transfers_host` ON `agent_transfers` (`source_host_id`,`status`);
CREATE INDEX `idx_agents_document_state_updated_at` ON `agents_document_state` (`updated_at`);
CREATE INDEX `idx_agents_documents_updated_at` ON `agents_documents` (`updated_at`);
CREATE INDEX `idx_agents_documents_engine` ON `agents_documents` (`engine`);
CREATE INDEX `idx_entries_payload` ON `auth_entries` (`payload_id`);
CREATE INDEX `idx_auth_payloads_last_refresh` ON `auth_payloads` (`last_refresh`);
CREATE INDEX `idx_auth_payloads_created_at` ON `auth_payloads` (`created_at`);
CREATE INDEX `idx_auth_payloads_verification_state` ON `auth_payloads` (`verification_state`,`created_at`);
CREATE INDEX `idx_auth_payloads_engine` ON `auth_payloads` (`engine`);
CREATE INDEX `idx_auth_payloads_pair_fingerprint` ON `auth_payloads` (`engine`,`pair_fingerprint`);
CREATE INDEX `idx_auth_payloads_purge_after` ON `auth_payloads` (`purge_after`);
CREATE INDEX `idx_auth_seed_tokens_expires_at` ON `auth_seed_tokens` (`expires_at`);
CREATE INDEX `idx_chatgpt_usage_host` ON `chatgpt_usage_snapshots` (`host_id`);
CREATE INDEX `idx_chatgpt_usage_fetched` ON `chatgpt_usage_snapshots` (`fetched_at`);
CREATE INDEX `idx_claude_artifacts_kind` ON `claude_artifacts` (`kind`);
CREATE INDEX `idx_claude_artifacts_updated_at` ON `claude_artifacts` (`updated_at`);
CREATE INDEX `idx_claude_artifacts_engine` ON `claude_artifacts` (`engine`);
CREATE INDEX `idx_claude_usage_host` ON `claude_usage_snapshots` (`host_id`);
CREATE INDEX `idx_claude_usage_fetched` ON `claude_usage_snapshots` (`fetched_at`);
CREATE INDEX `idx_cli_auth_user_code` ON `cli_auth_requests` (`user_code_hash`);
CREATE INDEX `idx_cli_auth_expires` ON `cli_auth_requests` (`expires_at`);
CREATE INDEX `idx_cli_auth_status` ON `cli_auth_requests` (`status`);
CREATE INDEX `idx_client_config_documents_updated_at` ON `client_config_documents` (`updated_at`);
CREATE INDEX `idx_client_config_engine` ON `client_config_documents` (`engine`);
CREATE INDEX `idx_companion_device_user` ON `companion_devices` (`user_id`);
CREATE INDEX `idx_companion_notification_work` ON `companion_notifications` (`state`,`next_attempt_at`);
CREATE INDEX `idx_companion_pairing_expiry` ON `companion_pairings` (`expires_at`);
CREATE INDEX `idx_coord_project_board_columns_order` ON `coord_project_board_columns` (`board_id`,`position`);
CREATE INDEX `idx_coord_project_boards_project` ON `coord_project_boards` (`project_id`,`archived_at`);
CREATE INDEX `idx_coord_project_card_deps_card` ON `coord_project_card_deps` (`card_id`);
CREATE INDEX `idx_coord_project_card_deps_depends` ON `coord_project_card_deps` (`depends_on_card_id`);
CREATE INDEX `idx_coord_project_card_deps_project` ON `coord_project_card_deps` (`project_id`);
CREATE INDEX `idx_coord_project_cards_column` ON `coord_project_cards` (`column_id`,`priority`,`entered_column_at`);
CREATE INDEX `idx_coord_project_cards_project` ON `coord_project_cards` (`project_id`,`archived_at`,`updated_at`);
CREATE INDEX `idx_coord_project_cards_claim` ON `coord_project_cards` (`claimed_agent_bus_address_id`,`claim_expires_at`);
CREATE INDEX `idx_coord_project_events_project` ON `coord_project_events` (`project_id`);
CREATE INDEX `idx_coord_project_events_created_at` ON `coord_project_events` (`created_at`);
CREATE INDEX `idx_coord_project_feedback_project` ON `coord_project_feedback` (`project_id`);
CREATE INDEX `idx_coord_project_feedback_updated_at` ON `coord_project_feedback` (`updated_at`);
CREATE INDEX `idx_coord_project_files_project` ON `coord_project_files` (`project_id`);
CREATE INDEX `idx_coord_project_files_updated_at` ON `coord_project_files` (`updated_at`);
CREATE INDEX `idx_coord_project_memories_project` ON `coord_project_memories` (`project_id`);
CREATE INDEX `idx_coord_project_memories_updated_at` ON `coord_project_memories` (`updated_at`);
CREATE INDEX `idx_coord_project_notes_project` ON `coord_project_notes` (`project_id`);
CREATE INDEX `idx_coord_project_notes_updated_at` ON `coord_project_notes` (`updated_at`);
CREATE INDEX `idx_coord_project_todos_project` ON `coord_project_todos` (`project_id`);
CREATE INDEX `idx_coord_project_todos_updated_at` ON `coord_project_todos` (`updated_at`);
CREATE INDEX `idx_coord_project_todos_done` ON `coord_project_todos` (`done`);
CREATE INDEX `idx_coord_projects_updated_at` ON `coord_projects` (`updated_at`);
CREATE INDEX `idx_coord_projects_archived_at` ON `coord_projects` (`archived_at`);
CREATE INDEX `idx_snapshot` ON `dashboard_graph_claude_quota_snapshots` (`snapshot_at`);
CREATE INDEX `idx_dashboard_graph_quota_updated` ON `dashboard_graph_quota_snapshots` (`updated_at`);
CREATE INDEX `idx_git_clones_remote` ON `git_clones` (`remote_key`);
CREATE INDEX `idx_git_clones_host` ON `git_clones` (`host_id`,`archived_at`,`last_seen_at`);
CREATE INDEX `idx_git_merge_requests_lease` ON `git_merge_requests` (`clone_id`,`target_branch`,`verdict`,`completed_at`);
CREATE INDEX `idx_git_merge_requests_worktree` ON `git_merge_requests` (`worktree_id`,`requested_at`);
CREATE INDEX `idx_git_merge_requests_recent` ON `git_merge_requests` (`clone_id`,`requested_at`);
CREATE INDEX `idx_git_worktrees_clone` ON `git_worktrees` (`clone_id`,`status`,`expires_at`);
CREATE INDEX `idx_git_worktrees_address` ON `git_worktrees` (`agent_bus_address_id`);
CREATE INDEX `idx_auth_digest_host` ON `host_auth_digests` (`host_id`);
CREATE INDEX `idx_auth_digest_host_engine` ON `host_auth_digests` (`host_id`,`engine`);
CREATE INDEX `idx_host_users_host` ON `host_users` (`host_id`);
CREATE INDEX `idx_hosts_updated_at` ON `hosts` (`updated_at`);
CREATE INDEX `idx_hosts_last_contact` ON `hosts` (`last_contact_at`);
CREATE INDEX `idx_hosts_expires_at` ON `hosts` (`expires_at`);
CREATE INDEX `idx_hosts_wrapper_track` ON `hosts` (`wrapper_track`);
CREATE INDEX `idx_insecure_auth_requests_host` ON `insecure_auth_requests` (`host_id`);
CREATE INDEX `idx_insecure_auth_requests_status` ON `insecure_auth_requests` (`status`);
CREATE INDEX `idx_insecure_auth_requests_requested_at` ON `insecure_auth_requests` (`requested_at`);
CREATE INDEX `idx_insecure_domain_allows_enabled_until` ON `insecure_domain_allows` (`enabled_until`);
CREATE INDEX `idx_insecure_domain_allows_revoked_at` ON `insecure_domain_allows` (`revoked_at`);
CREATE INDEX `idx_install_tokens_host` ON `install_tokens` (`host_id`);
CREATE INDEX `idx_install_tokens_expires_at` ON `install_tokens` (`expires_at`);
CREATE INDEX `idx_logs_host` ON `logs` (`host_id`);
CREATE INDEX `idx_logs_created_at` ON `logs` (`created_at`);
CREATE INDEX `idx_logs_action_created_host` ON `logs` (`action`,`created_at`,`host_id`);
CREATE INDEX `idx_memories_host` ON `mcp_memories` (`host_id`);
CREATE INDEX `idx_mcp_session_tokens_host` ON `mcp_session_tokens` (`host_id`);
CREATE INDEX `idx_mcp_session_tokens_expires_at` ON `mcp_session_tokens` (`expires_at`);
CREATE INDEX `idx_openai_keys_active` ON `openai_api_keys` (`is_active`);
CREATE INDEX `idx_openai_keys_prefix` ON `openai_api_keys` (`key_prefix`);
CREATE INDEX `idx_openai_keys_admin` ON `openai_api_keys` (`admin_user_id`);
CREATE INDEX `idx_openai_keys_engine` ON `openai_api_keys` (`engine`);
CREATE INDEX `idx_account_session_active` ON `provider_account_sessions` (`account_id`,`expires_at`);
CREATE INDEX `idx_account_session_scope` ON `provider_account_sessions` (`host_id`,`engine`,`scope_id`);
CREATE INDEX `idx_provider_banked_resets_engine` ON `provider_banked_resets` (`engine`,`ends_at`);
CREATE INDEX `idx_secrets_updated_at` ON `secrets` (`updated_at`);
CREATE INDEX `idx_secrets_deleted_at` ON `secrets` (`deleted_at`);
CREATE INDEX `idx_secrets_source_host` ON `secrets` (`source_host_id`);
CREATE INDEX `idx_shared_memories_updated_at` ON `shared_memories` (`updated_at`);
CREATE INDEX `idx_shared_memories_deleted_at` ON `shared_memories` (`deleted_at`);
CREATE INDEX `idx_shared_memory_chunks_memory` ON `shared_memory_chunks` (`memory_id`,`revision`);
CREATE INDEX `idx_shared_memory_revisions_memory` ON `shared_memory_revisions` (`memory_id`);
CREATE INDEX `idx_skill_files_skill` ON `skill_files` (`skill_id`);
CREATE INDEX `idx_skills_updated_at` ON `skills` (`updated_at`);
CREATE INDEX `idx_skills_engine` ON `skills` (`engine`);
CREATE INDEX `idx_wrapper_signing_keys_active` ON `wrapper_signing_keys` (`active`);
CREATE INDEX `idx_v2_bin_engine_version` ON `wrapper_v2_binaries` (`engine`,`version`);
CREATE TABLE `agent_bus_groups` (
	`id` char(36) NOT NULL,
	`slug` varchar(64) NOT NULL,
	`title` varchar(120) NOT NULL,
	`description` varchar(1024),
	`created_by_address_id` char(36) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_bus_groups_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_bus_groups_slug` UNIQUE(`slug`)
);

CREATE TABLE `agent_bus_publications` (
	`id` char(36) NOT NULL,
	`topic` varchar(80) NOT NULL,
	`sender_address_id` char(36) NOT NULL,
	`client_message_id` char(36) NOT NULL,
	`payload_sha256` char(64) NOT NULL,
	`content_bytes` int unsigned NOT NULL,
	`ttl_seconds` int unsigned NOT NULL,
	`receipts` json NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_bus_publications_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_bus_publications_sender_client` UNIQUE(`sender_address_id`,`client_message_id`)
);

CREATE INDEX `idx_agent_bus_publications_rate` ON `agent_bus_publications` (`sender_address_id`,`created_at`);

CREATE TABLE `agent_bus_subscriptions` (
	`id` char(36) NOT NULL,
	`topic` varchar(80) NOT NULL,
	`subscriber_address_id` char(36) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_bus_subscriptions_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_bus_subscriptions_topic_address` UNIQUE(`topic`,`subscriber_address_id`)
);

CREATE INDEX `idx_agent_bus_subscriptions_address` ON `agent_bus_subscriptions` (`subscriber_address_id`);

CREATE TABLE `agent_schedules` (
  `max_recovery_attempts` INT UNSIGNED NULL,
  `pause_reason` VARCHAR(100) NULL,
	`id` char(36) NOT NULL,
	`name` varchar(120) NOT NULL,
	`target_address_id` char(36) NOT NULL,
	`prompt_enc` longtext NOT NULL,
	`kind` varchar(16) NOT NULL,
	`at_time` varchar(100),
	`cron_expression` varchar(120),
	`interval_minutes` int unsigned,
	`timezone` varchar(100) NOT NULL,
	`enabled` tinyint unsigned NOT NULL DEFAULT 1,
	`persistent` tinyint unsigned NOT NULL DEFAULT 0,
	`progress_timeout_seconds` int unsigned,
	`next_due_at` varchar(100),
	`version` int unsigned NOT NULL DEFAULT 1,
	`created_by` varchar(191) NOT NULL,
	`updated_by` varchar(191) NOT NULL,
	`deleted_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_schedules_id` PRIMARY KEY(`id`)
);

CREATE TABLE `agent_schedule_runs` (
 `quota_recovery` JSON NULL,
  `max_recovery_attempts` INT UNSIGNED NULL,
  `warning_at` VARCHAR(100) NULL,
	`id` char(36) NOT NULL,
	`schedule_id` char(36) NOT NULL,
	`target_address_id` char(36) NOT NULL,
	`prompt_enc` longtext NOT NULL,
	`persistent` tinyint unsigned NOT NULL DEFAULT 0,
	`progress_timeout_seconds` int unsigned,
	`retry_seconds` int unsigned NOT NULL,
	`due_at` varchar(100) NOT NULL,
	`status` varchar(32) NOT NULL DEFAULT 'waiting',
	`message_id` char(36),
	`recovery_count` int unsigned NOT NULL DEFAULT 0,
	`next_attempt_at` varchar(100) NOT NULL,
	`last_error` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_schedule_runs_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_schedule_run_due` UNIQUE(`schedule_id`,`due_at`),
	CONSTRAINT `uq_agent_schedule_run_message` UNIQUE(`message_id`)
);

CREATE INDEX `idx_agent_schedule_runs_status` ON `agent_schedule_runs` (`status`,`next_attempt_at`);
CREATE INDEX `idx_agent_schedule_runs_schedule` ON `agent_schedule_runs` (`schedule_id`,`created_at`);
CREATE INDEX `idx_agent_schedules_due` ON `agent_schedules` (`enabled`,`next_due_at`);
CREATE INDEX `idx_agent_schedules_target` ON `agent_schedules` (`target_address_id`);

CREATE TABLE `agent_task_results` (
 `id` CHAR(36) NOT NULL PRIMARY KEY,
 `message_id` CHAR(36) NOT NULL,
 `claim_id` CHAR(36) NOT NULL,
 `status` VARCHAR(16) NOT NULL,
 `body_enc` LONGTEXT NOT NULL,
 `body_sha256` CHAR(64) NOT NULL,
 `created_at` VARCHAR(100) NOT NULL,
 UNIQUE KEY uq_agent_task_result_claim (message_id, claim_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE `agent_fresh_start_grants` (
 `message_id` CHAR(36) NOT NULL PRIMARY KEY,
 `target_address_id` CHAR(36) NOT NULL,
 `binding_generation` INT UNSIGNED NOT NULL,
 `execution_version` INT UNSIGNED NOT NULL,
 `reason` VARCHAR(500) NOT NULL,
 `approved_by` VARCHAR(191) NOT NULL,
 `consumed_claim_id` CHAR(36) NULL,
 `created_at` VARCHAR(100) NOT NULL,
 `consumed_at` VARCHAR(100) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
SET @bus_collation := (SELECT TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='agent_bus_addresses');
SET @ddl := CONCAT('ALTER TABLE agent_task_results CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @bus_collation);
PREPARE align_contract FROM @ddl; EXECUTE align_contract; DEALLOCATE PREPARE align_contract;
SET @ddl := CONCAT('ALTER TABLE agent_fresh_start_grants CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @bus_collation);
PREPARE align_contract FROM @ddl; EXECUTE align_contract; DEALLOCATE PREPARE align_contract;

CREATE TABLE `agent_name_leases` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`session_id` char(36) NOT NULL,
	`name_key` varchar(96) NOT NULL,
	`name` varchar(96) NOT NULL,
	`address_id` char(36) NOT NULL,
	`started_at` varchar(100) NOT NULL,
	`ended_at` varchar(100),
	`cooldown_until` varchar(100),
	CONSTRAINT `agent_name_leases_id` PRIMARY KEY(`id`)
);

CREATE TABLE `agent_name_pool` (
	`name_key` varchar(96) NOT NULL,
	`name` varchar(96) NOT NULL,
	`current_session_id` char(36),
	CONSTRAINT `agent_name_pool_name_key` PRIMARY KEY(`name_key`)
);

CREATE INDEX `idx_agent_name_leases_session` ON `agent_name_leases` (`session_id`,`id`);

CREATE INDEX `idx_agent_name_leases_name` ON `agent_name_leases` (`name_key`,`started_at`);

CREATE INDEX `idx_agent_name_leases_address` ON `agent_name_leases` (`address_id`,`started_at`);

-- One durable watchdog `per` native-session task. Recovery reuses the schedule bus.
CREATE TABLE `agent_watchdogs` (
 `quota_account_id` BIGINT UNSIGNED NULL,
 `quota_window` VARCHAR(8) NULL,
 `quota_reset_at` VARCHAR(100) NULL,
 `quota_attempts` INT UNSIGNED NOT NULL DEFAULT 0,
 `quota_attempt_at` VARCHAR(100) NULL,
 `id` CHAR(36) NOT NULL PRIMARY KEY,
 `target_address_id` CHAR(36) NOT NULL,
 `native_session_id` VARCHAR(255) NOT NULL,
 `session_id` CHAR(36) NOT NULL,
 `task_key` VARCHAR(255) NOT NULL,
 `message_id` CHAR(36) NULL,
 `schedule_id` CHAR(36) NOT NULL,
 `continuation_sha` CHAR(64) NOT NULL,
 `status` VARCHAR(32) NOT NULL DEFAULT 'watching',
 `deadline_at` VARCHAR(100) NOT NULL,
 `progress_timeout_seconds` INT UNSIGNED NOT NULL,
 `last_progress_at` VARCHAR(100) NOT NULL,
 `last_error` VARCHAR(100) NULL,
 `version` INT UNSIGNED NOT NULL DEFAULT 1,
 `created_by` VARCHAR(191) NOT NULL,
 `created_at` VARCHAR(100) NOT NULL,
 `updated_at` VARCHAR(100) NOT NULL,
 UNIQUE KEY uq_agent_watchdog_task (target_address_id, native_session_id, task_key),
 UNIQUE KEY uq_agent_watchdog_schedule (schedule_id),
 KEY idx_agent_watchdog_status (status, deadline_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;


CREATE TABLE `host_daemon_operations` (
	`id` char(36) NOT NULL,
	`session_id` char(36) NOT NULL,
	`host_id` bigint unsigned NOT NULL,
	`client_key` varchar(150) NOT NULL,
	`request_hash` char(64) NOT NULL,
	`prompt_enc` longtext NOT NULL,
	`status` varchar(24) NOT NULL,
	`claim_id` char(36),
	`result_enc` longtext,
	`portal_content_enc` longtext,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `host_daemon_operations_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_daemon_operation_client` UNIQUE(`client_key`)
);

CREATE TABLE `host_daemon_sessions` (
	`id` char(36) NOT NULL,
	`host_id` bigint unsigned NOT NULL,
	`owner` varchar(100) NOT NULL,
	`engine` varchar(16) NOT NULL,
	`username` varchar(64) NOT NULL,
	`cwd` varchar(1024) NOT NULL,
	`title` varchar(160) NOT NULL,
	`address_id` char(36),
	`session_id` char(36),
	`active_message_id` char(36),
	`model` varchar(128),
	`status` varchar(24) NOT NULL,
	`last_activity_at` varchar(100) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `host_daemon_sessions_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_daemon_session_address` UNIQUE(`address_id`)
);

CREATE TABLE `host_daemons` (
	`host_id` bigint unsigned NOT NULL,
	`settings` json NOT NULL,
	`runtime` json,
	`enabled_at` varchar(100),
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `host_daemons_host_id` PRIMARY KEY(`host_id`)
);

ALTER TABLE `host_daemon_operations` ADD CONSTRAINT `host_daemon_operations_session_id_host_daemon_sessions_id_fk` FOREIGN KEY (`session_id`) REFERENCES `host_daemon_sessions`(`id`) ON DELETE cascade ON UPDATE no action;

ALTER TABLE `host_daemon_operations` ADD CONSTRAINT `host_daemon_operations_host_id_hosts_id_fk` FOREIGN KEY (`host_id`) REFERENCES `hosts`(`id`) ON DELETE cascade ON UPDATE no action;

ALTER TABLE `host_daemon_sessions` ADD CONSTRAINT `host_daemon_sessions_host_id_hosts_id_fk` FOREIGN KEY (`host_id`) REFERENCES `hosts`(`id`) ON DELETE cascade ON UPDATE no action;

ALTER TABLE `host_daemons` ADD CONSTRAINT `host_daemons_host_id_hosts_id_fk` FOREIGN KEY (`host_id`) REFERENCES `hosts`(`id`) ON DELETE cascade ON UPDATE no action;

CREATE INDEX `idx_daemon_operations_host` ON `host_daemon_operations` (`host_id`,`status`);

CREATE INDEX `idx_daemon_sessions_host` ON `host_daemon_sessions` (`host_id`);

CREATE TABLE `chatty_actions` (
	`id` char(36) NOT NULL,
	`run_id` char(36) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`generation` int NOT NULL,
	`tool` varchar(100) NOT NULL,
	`status` varchar(24) NOT NULL,
	`payload_enc` longtext NOT NULL,
	`result_enc` longtext,
	`expires_at` varchar(100) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `chatty_actions_id` PRIMARY KEY(`id`)
);

CREATE TABLE `chatty_conversations` (
	`user_id` bigint unsigned NOT NULL,
	`generation` int NOT NULL,
	`title_enc` longtext NOT NULL,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `chatty_conversations_user_id_generation_pk` PRIMARY KEY(`user_id`,`generation`)
);

CREATE TABLE `chatty_events` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`generation` int NOT NULL,
	`run_id` char(36),
	`kind` varchar(24) NOT NULL,
	`body_enc` longtext NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `chatty_events_id` PRIMARY KEY(`id`)
);

CREATE TABLE `chatty_runs` (
	`id` char(36) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`admin_session_id` bigint unsigned NOT NULL,
	`generation` int NOT NULL,
	`client_message_id` char(36) NOT NULL,
	`request_hash` char(64) NOT NULL,
	`status` varchar(32) NOT NULL,
	`input_enc` longtext NOT NULL,
	`state_enc` longtext NOT NULL,
	`claim_id` char(36),
	`lease_until` varchar(100),
	`steps` int NOT NULL DEFAULT 0,
	`active_ms` int NOT NULL DEFAULT 0,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `chatty_runs_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_chatty_client` UNIQUE(`user_id`,`client_message_id`)
);

CREATE TABLE `chatty_sessions` (
	`user_id` bigint unsigned NOT NULL,
	`generation` int NOT NULL DEFAULT 1,
	`selection` json NOT NULL,
	`seen_available` tinyint NOT NULL DEFAULT 0,
	`summary_enc` longtext,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `chatty_sessions_user_id` PRIMARY KEY(`user_id`)
);

ALTER TABLE `chatty_actions` ADD CONSTRAINT `chatty_actions_user_id_admin_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `admin_users`(`id`) ON DELETE cascade ON UPDATE no action;

ALTER TABLE `chatty_conversations` ADD CONSTRAINT `chatty_conversations_user_id_admin_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `admin_users`(`id`) ON DELETE cascade ON UPDATE no action;
ALTER TABLE `chatty_events` ADD CONSTRAINT `chatty_events_user_id_admin_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `admin_users`(`id`) ON DELETE cascade ON UPDATE no action;

ALTER TABLE `chatty_runs` ADD CONSTRAINT `chatty_runs_user_id_admin_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `admin_users`(`id`) ON DELETE cascade ON UPDATE no action;

ALTER TABLE `chatty_sessions` ADD CONSTRAINT `chatty_sessions_user_id_admin_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `admin_users`(`id`) ON DELETE cascade ON UPDATE no action;

CREATE INDEX `idx_chatty_actions` ON `chatty_actions` (`run_id`,`status`);

CREATE INDEX `idx_chatty_conversations_retention` ON `chatty_conversations` (`updated_at`);
CREATE INDEX `idx_chatty_events` ON `chatty_events` (`user_id`,`generation`,`id`);

CREATE INDEX `idx_chatty_queue` ON `chatty_runs` (`status`,`created_at`);


CREATE TABLE `host_daemon_portal_bindings` (
	`portal_session_id` char(36) NOT NULL,
	`daemon_session_id` char(36) NOT NULL,
	CONSTRAINT `host_daemon_portal_bindings_portal_session_id` PRIMARY KEY(`portal_session_id`)
);

ALTER TABLE `host_daemon_portal_bindings` ADD CONSTRAINT `fk_daemon_portal_launch` FOREIGN KEY (`portal_session_id`) REFERENCES `agent_sessions`(`id`) ON DELETE cascade ON UPDATE no action;

ALTER TABLE `host_daemon_portal_bindings` ADD CONSTRAINT `fk_daemon_portal_remote` FOREIGN KEY (`daemon_session_id`) REFERENCES `host_daemon_sessions`(`id`) ON DELETE cascade ON UPDATE no action;

CREATE INDEX `idx_daemon_portal_session` ON `host_daemon_portal_bindings` (`daemon_session_id`);


CREATE TABLE `companion_daemon_follows` (
	`device_id` char(36) NOT NULL,
	`daemon_session_id` char(36) NOT NULL,
	CONSTRAINT `companion_daemon_follows_device_id_daemon_session_id_pk` PRIMARY KEY(`device_id`,`daemon_session_id`)
);

ALTER TABLE `companion_daemon_follows` ADD CONSTRAINT `fk_companion_daemon_device` FOREIGN KEY (`device_id`) REFERENCES `companion_devices`(`id`) ON DELETE cascade ON UPDATE no action;

ALTER TABLE `companion_daemon_follows` ADD CONSTRAINT `fk_companion_daemon_remote` FOREIGN KEY (`daemon_session_id`) REFERENCES `host_daemon_sessions`(`id`) ON DELETE cascade ON UPDATE no action;

CREATE TABLE `session_housekeeping_reservations` (
 `host_id` BIGINT UNSIGNED NOT NULL,
 `engine` VARCHAR(16) NOT NULL,
 `token` CHAR(36) NOT NULL,
 `created_at` VARCHAR(100) NOT NULL,
 UNIQUE KEY `uq_housekeeping_host_engine` (`host_id`, `engine`),
 CONSTRAINT `fk_housekeeping_host` FOREIGN KEY (`host_id`) REFERENCES `hosts`(`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `agent_reboot_handoffs` (
	`id` char(36) NOT NULL,
	`host_id` bigint unsigned NOT NULL,
	`active_host_id` bigint unsigned,
	`address_id` char(36) NOT NULL,
	`old_session_id` char(36) NOT NULL,
	`new_session_id` char(36),
	`engine` varchar(16) NOT NULL,
	`username` varchar(255) NOT NULL,
	`cwd` varchar(1024) NOT NULL,
	`native_session_id` varchar(255) NOT NULL,
	`boot_id` char(36) NOT NULL,
	`resume_boot_id` char(36),
	`request_sha` char(64) NOT NULL,
	`continuation_enc` longtext NOT NULL,
	`reason` varchar(1000) NOT NULL,
	`status` varchar(24) NOT NULL,
	`bus_message_ids` json NOT NULL,
	`portal_message_ids` json NOT NULL,
	`expires_at` varchar(100) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_reboot_handoffs_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_reboot_active_host` UNIQUE(`active_host_id`)
);
CREATE INDEX `idx_reboot_native` ON `agent_reboot_handoffs` (`host_id`,`engine`,`native_session_id`);
CREATE INDEX `idx_reboot_old_session` ON `agent_reboot_handoffs` (`old_session_id`);
CREATE INDEX `idx_reboot_new_session` ON `agent_reboot_handoffs` (`new_session_id`);
CREATE TABLE `host_spawns` (
	`id` char(36) NOT NULL,
	`source_host_id` bigint unsigned NOT NULL,
	`target_host_id` bigint unsigned NOT NULL,
	`client_message_id` char(36) NOT NULL,
	`request_hash` char(64) NOT NULL,
	`request` json NOT NULL,
	`installer_enc` longtext NOT NULL,
	`installer_revision` int NOT NULL DEFAULT 0,
	`renewal_receipts` json NOT NULL,
	`renewal_client_message_id` char(36),
	`setup_completed_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `host_spawns_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_host_spawn_client` UNIQUE(`source_host_id`,`client_message_id`),
	CONSTRAINT `uq_host_spawn_target` UNIQUE(`target_host_id`)
);
ALTER TABLE `host_spawns` ADD CONSTRAINT `host_spawns_target_host_id_hosts_id_fk` FOREIGN KEY (`target_host_id`) REFERENCES `hosts`(`id`) ON DELETE cascade ON UPDATE no action;


CREATE TABLE `agent_chat_attachments` (
	`id` char(36) NOT NULL,
	`session_id` char(36) NOT NULL,
	`owner` varchar(80) NOT NULL,
	`metadata_enc` longtext NOT NULL,
	`size_bytes` bigint unsigned NOT NULL,
	`uploaded_bytes` bigint unsigned NOT NULL DEFAULT 0,
	`sha256` char(64),
	`status` varchar(16) NOT NULL DEFAULT 'uploading',
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_chat_attachments_id` PRIMARY KEY(`id`)
);
CREATE INDEX `idx_agent_chat_attachments_session` ON `agent_chat_attachments` (`session_id`,`status`);


CREATE TABLE `agent_chat_notices` (
	`id` char(36) NOT NULL,
	`session_id` char(36) NOT NULL,
	`severity` varchar(16) NOT NULL,
	`payload_enc` longtext NOT NULL,
	`event_id` bigint unsigned NOT NULL,
	`resolved_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_chat_notices_id` PRIMARY KEY(`id`)
);
CREATE INDEX `idx_agent_chat_notices_session` ON `agent_chat_notices` (`session_id`,`resolved_at`);

CREATE TABLE `feedback_events` (
	`id` char(36) NOT NULL,
	`feedback_id` char(36) NOT NULL,
	`version` int NOT NULL,
	`action` varchar(32) NOT NULL,
	`actor` json NOT NULL,
	`detail` json NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `feedback_events_id` PRIMARY KEY(`id`),
	CONSTRAINT `idx_feedback_event_version` UNIQUE(`feedback_id`,`version`)
);

CREATE TABLE `feedback_items` (
	`id` char(36) NOT NULL,
	`request_key` char(64) NOT NULL,
	`request_digest` char(64) NOT NULL,
	`type` varchar(16) NOT NULL,
	`title` varchar(255) NOT NULL,
	`component` varchar(100) NOT NULL DEFAULT 'other',
	`priority` varchar(16) NOT NULL DEFAULT 'normal',
	`status` varchar(16) NOT NULL DEFAULT 'open',
	`report` json NOT NULL,
	`source` json NOT NULL,
	`result` json,
	`deployment` varchar(16) NOT NULL DEFAULT 'unknown',
	`deployment_ref` varchar(1000),
	`duplicate_of` char(36),
	`claim_owner` json,
	`claim_request_key` char(64),
	`claim_token_hash` char(64),
	`claim_token_enc` longtext,
	`claim_expires_at` varchar(100),
	`version` int NOT NULL DEFAULT 1,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `feedback_items_id` PRIMARY KEY(`id`),
	CONSTRAINT `idx_feedback_request` UNIQUE(`request_key`)
);

ALTER TABLE `feedback_events` ADD CONSTRAINT `feedback_events_feedback_id_feedback_items_id_fk` FOREIGN KEY (`feedback_id`) REFERENCES `feedback_items`(`id`) ON DELETE no action ON UPDATE no action;

CREATE INDEX `idx_feedback_inbox` ON `feedback_items` (`status`,`priority`,`created_at`);

CREATE INDEX `idx_feedback_component` ON `feedback_items` (`component`,`type`);

CREATE INDEX `idx_feedback_claim_expiry` ON `feedback_items` (`claim_expires_at`);

CREATE TABLE `agent_native_controls` (
	`session_id` char(36) NOT NULL,
	`instance_id` char(36) NOT NULL,
	`binding_generation` int unsigned NOT NULL,
	`request_id` char(36),
	`client_message_id` char(36),
	`actor_id` bigint unsigned,
	`status` varchar(24) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_native_controls_session_id` PRIMARY KEY(`session_id`)
);

ALTER TABLE `agent_native_controls` ADD CONSTRAINT `fk_native_control_session` FOREIGN KEY (`session_id`) REFERENCES `agent_sessions`(`id`) ON DELETE CASCADE;

CREATE TABLE `engine_destroy_hosts` (
	`request_id` char(36) NOT NULL,
	`host_id` bigint unsigned NOT NULL,
	`engine` varchar(16) NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'pending',
	`residue_json` text,
	`reported_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `engine_destroy_hosts_request_id_host_id_pk` PRIMARY KEY(`request_id`,`host_id`),
	KEY `idx_engine_destroy_engine` (`engine`, `status`)
);

CREATE TABLE `advisor_sessions` (
	`id` char(36) NOT NULL,
	`caller_address_id` char(36) NOT NULL,
	`client_key` varchar(150) NOT NULL,
	`daemon_session_id` char(36) NOT NULL,
	`host_id` bigint unsigned NOT NULL,
	`kind` varchar(24) NOT NULL,
	`conversation_id` char(36),
	`status` varchar(16) NOT NULL,
	`verdict_enc` longtext,
	`close_reason` varchar(24),
	`turns` int unsigned NOT NULL DEFAULT 0,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	`closed_at` varchar(100),
	CONSTRAINT `advisor_sessions_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_advisor_client` UNIQUE(`client_key`),
	CONSTRAINT `uq_advisor_daemon_session` UNIQUE(`daemon_session_id`),
	KEY `idx_advisor_caller` (`caller_address_id`, `status`)
);

ALTER TABLE `advisor_sessions` ADD CONSTRAINT `fk_advisor_host` FOREIGN KEY (`host_id`) REFERENCES `hosts`(`id`) ON DELETE CASCADE;

CREATE TABLE `agent_resource_claims` (
	`uncertainty_reason` VARCHAR(32) NULL,
	`ownership_mode` VARCHAR(16) NOT NULL DEFAULT 'timed',
	`native_instance_id` CHAR(36) NULL,
	`id` char(36) NOT NULL,
	`session_id` char(36) NOT NULL,
	`generation` int unsigned NOT NULL,
	`request_id` char(36) NOT NULL,
	`purpose` varchar(1000) NOT NULL,
	`resources` json NOT NULL,
	`state` varchar(24) NOT NULL,
	`blockers` json NOT NULL,
	`replied_at` varchar(100),
	`expires_at` varchar(100) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_resource_claims_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_resource_claim_request` UNIQUE(`session_id`,`request_id`)
);

CREATE TABLE `agent_scope_bindings` (
	`repository_key` varchar(191) NOT NULL,
	`project_slug` varchar(191) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_scope_bindings_repository_key` PRIMARY KEY(`repository_key`)
);

CREATE TABLE `agent_scope_events` (
	`id` char(36) NOT NULL,
	`scope_id` char(36) NOT NULL,
	`sequence` bigint unsigned NOT NULL,
	`kind` varchar(32) NOT NULL,
	`actor` varchar(191) NOT NULL,
	`request_id` char(36) NOT NULL,
	`body_enc` longtext NOT NULL,
	`dispatched` tinyint NOT NULL DEFAULT 0,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_scope_events_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_scope_event_seq` UNIQUE(`scope_id`,`sequence`),
	CONSTRAINT `uq_scope_event_request` UNIQUE(`scope_id`,`actor`,`request_id`)
);

CREATE TABLE `agent_scope_members` (
	`id` char(36) NOT NULL,
	`scope_id` char(36) NOT NULL,
	`session_id` char(36) NOT NULL,
	`generation` int unsigned NOT NULL,
	`protocol` int unsigned NOT NULL DEFAULT 0,
	`context_hash` char(64) NOT NULL DEFAULT '',
	`state` varchar(16) NOT NULL,
	`joined_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_scope_members_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_scope_member` UNIQUE(`scope_id`,`session_id`),
	KEY `idx_scope_member_session` (`session_id`)
);

CREATE TABLE `agent_scopes` (
	`id` char(36) NOT NULL,
	`scope_key` varchar(191) NOT NULL,
	`kind` varchar(16) NOT NULL,
	`title` varchar(255) NOT NULL,
	`sequence` bigint unsigned NOT NULL DEFAULT 0,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_scopes_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_scopes_key` UNIQUE(`scope_key`)
);

CREATE TABLE `agent_room_events` (
 `id` char(36) PRIMARY KEY,
 `room_id` char(36) NOT NULL,
 `actor` varchar(80) NOT NULL,
 `request_id` char(36) NOT NULL,
 `payload_hash` char(64) NOT NULL,
 `body_enc` longtext NOT NULL,
 `created_at` varchar(100) NOT NULL,
 UNIQUE KEY uq_room_event_request (room_id, actor, request_id),
 KEY idx_room_event_time (room_id, created_at, id)
);
CREATE TABLE `agent_room_reads` (
 `room_id` char(36) NOT NULL,
 `admin_id` int unsigned NOT NULL,
 `read_at` varchar(100) NOT NULL,
 UNIQUE KEY uq_room_read (room_id, admin_id)
);
CREATE TABLE `agent_room_operations` (
 `id` char(36) PRIMARY KEY,
 `actor` varchar(80) NOT NULL,
 `payload_hash` char(64) NOT NULL,
 `result` json NOT NULL,
 `created_at` varchar(100) NOT NULL
);
CREATE TABLE `agent_role_assignments` (
	`id` char(36) NOT NULL,
	`address_id` char(36) NOT NULL,
	`active_address_id` char(36),
	`role_id` char(36) NOT NULL,
	`version_id` char(36) NOT NULL,
	`status` varchar(16) NOT NULL,
	`binding_generation` int NOT NULL,
	`activated_by` json NOT NULL,
	`reason` text NOT NULL,
	`client_request_id` char(36) NOT NULL,
	`previous_assignment_id` char(36),
	`ended_at` varchar(100),
	`end_reason` varchar(32),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_role_assignments_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_role_assignments_active` UNIQUE(`active_address_id`),
	CONSTRAINT `uq_agent_role_assignments_request` UNIQUE(`address_id`,`client_request_id`)
);

CREATE TABLE `agent_role_blobs` (
	`sha256` char(64) NOT NULL,
	`encoding` varchar(8) NOT NULL,
	`content` longtext NOT NULL,
	`size_bytes` int NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_role_blobs_sha256` PRIMARY KEY(`sha256`)
);

CREATE TABLE `agent_role_proposal_events` (
	`id` char(36) NOT NULL,
	`proposal_id` char(36) NOT NULL,
	`seq` int NOT NULL,
	`action` varchar(32) NOT NULL,
	`actor` json NOT NULL,
	`detail` json NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_role_proposal_events_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_role_proposal_events_seq` UNIQUE(`proposal_id`,`seq`)
);

CREATE TABLE `agent_role_proposals` (
	`id` char(36) NOT NULL,
	`role_id` char(36) NOT NULL,
	`author_address_id` char(36) NOT NULL,
	`client_request_id` char(36) NOT NULL,
	`base_version_id` char(36) NOT NULL,
	`kind` varchar(24) NOT NULL,
	`risk` varchar(16) NOT NULL,
	`title` varchar(255) NOT NULL,
	`rationale` text NOT NULL,
	`evidence` json NOT NULL,
	`ops` json NOT NULL,
	`author` json NOT NULL,
	`status` varchar(16) NOT NULL,
	`version` int NOT NULL DEFAULT 1,
	`gate_results` json,
	`judge` json,
	`reviews` json NOT NULL,
	`reviewer_address_id` char(36),
	`review_requested_at` varchar(100),
	`attempts` int NOT NULL DEFAULT 0,
	`next_attempt_at` varchar(100),
	`decision_note` text,
	`result_version_id` char(36),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_role_proposals_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_role_proposals_request` UNIQUE(`author_address_id`,`client_request_id`)
);

CREATE TABLE `agent_role_version_files` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`version_id` char(36) NOT NULL,
	`path` varchar(512) NOT NULL,
	`blob_sha256` char(64) NOT NULL,
	`mime_type` varchar(127) NOT NULL,
	`load_mode` varchar(16) NOT NULL,
	`description` varchar(300),
	`introduced_in_version` int,
	`source_proposal_id` char(36),
	CONSTRAINT `agent_role_version_files_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_role_version_files_path` UNIQUE(`version_id`,`path`)
);

CREATE TABLE `agent_role_versions` (
	`id` char(36) NOT NULL,
	`role_id` char(36) NOT NULL,
	`version` int,
	`state` varchar(16) NOT NULL,
	`manifest` longtext NOT NULL,
	`manifest_sha256` char(64) NOT NULL,
	`bundle_sha256` char(64) NOT NULL,
	`changelog` text,
	`created_by` json NOT NULL,
	`published_by` json,
	`published_at` varchar(100),
	`withdrawn_at` varchar(100),
	`source_proposal_id` char(36),
	`reverted_from_version` int,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_role_versions_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_role_versions_number` UNIQUE(`role_id`,`version`)
);

CREATE TABLE `agent_roles` (
	`id` char(36) NOT NULL,
	`slug` varchar(64) NOT NULL,
	`display_name` varchar(255) NOT NULL,
	`summary` varchar(600) NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'active',
	`current_version_id` char(36),
	`policy` json NOT NULL,
	`version` int NOT NULL DEFAULT 1,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `agent_roles_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_agent_roles_slug` UNIQUE(`slug`)
);

CREATE TABLE `agent_room_deliveries` (
 `event_id` char(36) NOT NULL,
 `address_id` char(36) NOT NULL,
 `message_id` char(36),
 `reason` varchar(80),
 UNIQUE KEY uq_room_delivery (event_id, address_id)
);

-- Server retention range indexes (0082).
CREATE INDEX `idx_agent_addresses_retention` ON `agent_bus_addresses` (`last_seen_at`);
CREATE INDEX `idx_agent_conversations_retention` ON `agent_bus_conversations` (`last_activity_at`);
CREATE INDEX `idx_agent_conferences_retention` ON `agent_bus_conferences` (`adjourned_at`);
CREATE INDEX `idx_daemon_sessions_retention` ON `host_daemon_sessions` (`last_activity_at`);
CREATE INDEX `idx_chatty_sessions_retention` ON `chatty_sessions` (`updated_at`);
CREATE INDEX `idx_chatty_runs_user` ON `chatty_runs` (`user_id`);
CREATE INDEX `idx_room_operations_retention` ON `agent_room_operations` (`created_at`);


CREATE TABLE `workflow_mutations` (
	`id` char(36) NOT NULL,
	`actor_key` varchar(160) NOT NULL,
	`operation` varchar(40) NOT NULL,
	`client_request_id` char(36) NOT NULL,
	`payload_hash` char(64) NOT NULL,
	`response` json,
	`secret_response` text,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `workflow_mutations_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_workflow_mutations_request` UNIQUE(`actor_key`,`operation`,`client_request_id`)
);

CREATE TABLE `workflow_run_evaluations` (
	`run_id` char(36) NOT NULL,
	`version` int NOT NULL DEFAULT 1,
	`status` varchar(16) NOT NULL DEFAULT 'pending',
	`draft` json,
	`applied_version` int,
	`actor` json,
	`finalized_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `workflow_run_evaluations_run_id` PRIMARY KEY(`run_id`)
);

CREATE TABLE `workflow_run_events` (
	`id` char(36) NOT NULL,
	`run_id` char(36) NOT NULL,
	`sequence` int NOT NULL,
	`type` varchar(64) NOT NULL,
	`actor` json NOT NULL,
	`detail` json NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `workflow_run_events_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_workflow_event_seq` UNIQUE(`run_id`,`sequence`)
);

CREATE TABLE `workflow_run_invitations` (
	`id` char(36) NOT NULL,
	`run_id` char(36) NOT NULL,
	`inviter_address_id` char(36) NOT NULL,
	`target_address_id` char(36) NOT NULL,
	`target_session_id` char(36) NOT NULL,
	`target_binding_generation` int NOT NULL,
	`target` json NOT NULL,
	`reason` text NOT NULL,
	`task_ids` json NOT NULL,
	`status` varchar(16) NOT NULL,
	`message_id` char(36),
	`expires_at` varchar(100) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `workflow_run_invitations_id` PRIMARY KEY(`id`)
);

CREATE TABLE `workflow_run_members` (
	`id` char(36) NOT NULL,
	`run_id` char(36) NOT NULL,
	`agent_address_id` char(36) NOT NULL,
	`session_id` char(36) NOT NULL,
	`binding_generation` int NOT NULL,
	`status` varchar(16) NOT NULL,
	`actor` json NOT NULL,
	`reason` text,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `workflow_run_members_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_workflow_members_agent` UNIQUE(`run_id`,`agent_address_id`)
);

CREATE TABLE `workflow_run_tasks` (
	`claim_native_instance_id` CHAR(36) NULL,
	`claim_ownership_mode` VARCHAR(16) NOT NULL DEFAULT 'timed',
	`id` char(36) NOT NULL,
	`run_id` char(36) NOT NULL,
	`task_id` varchar(64) NOT NULL,
	`position` int NOT NULL,
	`title` varchar(255) NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'pending',
	`version` int NOT NULL DEFAULT 1,
	`attempt_no` int NOT NULL DEFAULT 0,
	`claim_owner_address_id` char(36),
	`claim_session_id` char(36),
	`claim_binding_generation` int,
	`claim_generation` int NOT NULL DEFAULT 0,
	`claim_token_hash` char(64),
	`claim_lease_until` varchar(100),
	`claim_recovery` tinyint NOT NULL DEFAULT 0,
	`skip_reason` varchar(32),
	`reason` text,
	`outputs` json,
	`evidence` json,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `workflow_run_tasks_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_workflow_run_task` UNIQUE(`run_id`,`task_id`)
);

CREATE TABLE `workflow_runs` (
	`coordinator_native_instance_id` CHAR(36) NULL,
	`coordinator_binding_generation` INT NULL,
	`coordinator_session_id` CHAR(36) NULL,
	`coordinator_ownership_mode` VARCHAR(16) NOT NULL DEFAULT 'timed',
	`id` char(36) NOT NULL,
	`workflow_id` char(36) NOT NULL,
	`workflow_version_id` char(36) NOT NULL,
	`workflow_version` int NOT NULL,
	`workflow_sha256` char(64) NOT NULL,
	`title` varchar(255) NOT NULL,
	`preparation` json,
	`inputs` json NOT NULL,
	`status` varchar(16) NOT NULL,
	`outcome` varchar(16),
	`version` int NOT NULL DEFAULT 1,
	`event_sequence` int NOT NULL DEFAULT 0,
	`coordinator_address_id` char(36),
	`coordinator_generation` int NOT NULL DEFAULT 0,
	`coordinator_lease_until` varchar(100),
	`cancel_requested` tinyint NOT NULL DEFAULT 0,
	`communication_group_id` char(36),
	`communication` json,
	`summary` text,
	`criteria` json,
	`results` json,
	`open_items` json,
	`report` json,
	`actor` json NOT NULL,
	`started_at` varchar(100),
	`finished_at` varchar(100),
	`completed_at` varchar(100),
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `workflow_runs_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_workflow_runs_group` UNIQUE(`communication_group_id`)
);

CREATE TABLE `workflow_task_attempts` (
	`id` char(36) NOT NULL,
	`run_id` char(36) NOT NULL,
	`task_id` varchar(64) NOT NULL,
	`attempt_no` int NOT NULL,
	`status` varchar(16) NOT NULL,
	`actor` json NOT NULL,
	`execution_host` varchar(255),
	`summary` text,
	`outputs` json,
	`evidence` json,
	`error` text,
	`started_at` varchar(100) NOT NULL,
	`ended_at` varchar(100),
	CONSTRAINT `workflow_task_attempts_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_workflow_attempt_number` UNIQUE(`run_id`,`task_id`,`attempt_no`)
);

CREATE TABLE `workflow_versions` (
	`id` char(36) NOT NULL,
	`workflow_id` char(36) NOT NULL,
	`version` int NOT NULL,
	`previous_version_id` char(36),
	`document` json NOT NULL,
	`sha256` char(64) NOT NULL,
	`reason` text NOT NULL,
	`diff` json NOT NULL,
	`source_run_id` char(36),
	`actor` json NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `workflow_versions_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_workflow_versions_number` UNIQUE(`workflow_id`,`version`)
);

CREATE TABLE `workflows` (
	`id` char(36) NOT NULL,
	`slug` varchar(64) NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'active',
	`current_version` int NOT NULL DEFAULT 1,
	`current_version_id` char(36) NOT NULL,
	`control_version` int NOT NULL DEFAULT 1,
	`title` varchar(255) NOT NULL,
	`summary` text NOT NULL,
	`actor` json NOT NULL,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `workflows_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_workflows_slug` UNIQUE(`slug`)
);

CREATE INDEX `idx_workflow_evaluations_pending` ON `workflow_run_evaluations` (`status`,`updated_at`);

CREATE INDEX `idx_workflow_invites_target` ON `workflow_run_invitations` (`target_address_id`,`status`);

CREATE INDEX `idx_workflow_invites_run` ON `workflow_run_invitations` (`run_id`,`status`);

CREATE INDEX `idx_workflow_members_agent` ON `workflow_run_members` (`agent_address_id`,`status`);

CREATE INDEX `idx_workflow_tasks_claim` ON `workflow_run_tasks` (`claim_owner_address_id`,`claim_lease_until`);

CREATE INDEX `idx_workflow_tasks_run` ON `workflow_run_tasks` (`run_id`,`position`);

CREATE INDEX `idx_workflow_runs_workflow` ON `workflow_runs` (`workflow_id`,`created_at`);

CREATE INDEX `idx_workflow_runs_status` ON `workflow_runs` (`status`,`updated_at`);

CREATE INDEX `idx_workflows_status` ON `workflows` (`status`,`updated_at`);


CREATE TABLE `feedback_pipeline` (
	`feedback_id` char(36) NOT NULL,
	`version_state` varchar(24) NOT NULL DEFAULT 'unknown',
	`review_state` varchar(24) NOT NULL DEFAULT 'pending',
	`delivery_state` varchar(24) NOT NULL DEFAULT 'local',
	`created_commit` char(40),
	`tested_commit` char(40),
	`upstream_commit` char(40),
	`evidence` json NOT NULL,
	`github_issue_number` int,
	`github_url` varchar(1000),
	`reason` varchar(2000),
	`lease_token` char(36),
	`lease_expires_at` varchar(100),
	`next_attempt_at` varchar(100),
	`attempts` int NOT NULL DEFAULT 0,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `feedback_pipeline_feedback_id` PRIMARY KEY(`feedback_id`)
);
ALTER TABLE `feedback_pipeline` ADD CONSTRAINT `feedback_pipeline_feedback_id_feedback_items_id_fk` FOREIGN KEY (`feedback_id`) REFERENCES `feedback_items`(`id`) ON DELETE cascade ON UPDATE no action;
CREATE INDEX `idx_feedback_pipeline_due` ON `feedback_pipeline` (`next_attempt_at`,`lease_expires_at`);
CREATE TABLE `slop_job_files` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`job_id` char(36) NOT NULL,
	`path` varchar(512) NOT NULL,
	`rev` int unsigned NOT NULL,
	`kind` varchar(16) NOT NULL,
	`sha256` char(64),
	`size_bytes` int unsigned NOT NULL DEFAULT 0,
	`created_by` varchar(80) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `slop_job_files_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_slop_job_files_rev` UNIQUE(`job_id`,`path`,`rev`)
);

CREATE TABLE `slop_jobs` (
	`id` char(36) NOT NULL,
	`project_id` bigint unsigned NOT NULL,
	`title` varchar(160) NOT NULL,
	`description` mediumtext,
	`description_rev` int unsigned NOT NULL DEFAULT 0,
	`status` varchar(16) NOT NULL DEFAULT 'open',
	`created_by` varchar(80) NOT NULL,
	`created_host_id` int unsigned,
	`run_count` int unsigned NOT NULL DEFAULT 0,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	`last_activity_at` varchar(100) NOT NULL,
	CONSTRAINT `slop_jobs_id` PRIMARY KEY(`id`)
);

CREATE TABLE `slop_runs` (
	`id` char(36) NOT NULL,
	`job_id` char(36) NOT NULL,
	`seq` int unsigned NOT NULL,
	`client_key` varchar(120) NOT NULL,
	`mode` varchar(8) NOT NULL,
	`status` varchar(16) NOT NULL,
	`snapshot_json` mediumtext NOT NULL,
	`description_rev` int unsigned NOT NULL DEFAULT 0,
	`slop_version` varchar(32),
	`guidelines_sha256` char(64),
	`exit_code` int,
	`scan_json` mediumtext,
	`report_json` mediumtext,
	`verdict_json` mediumtext,
	`advisor_session_id` char(36),
	`advisor_caller_id` char(36),
	`advisor_engine` varchar(16),
	`advisor_model` varchar(128),
	`advisor_reply_enc` mediumtext,
	`advisor_reply_status` varchar(32),
	`error` varchar(2000),
	`created_by` varchar(80) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	`completed_at` varchar(100),
	CONSTRAINT `slop_runs_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_slop_runs_client` UNIQUE(`client_key`),
	CONSTRAINT `uq_slop_runs_seq` UNIQUE(`job_id`,`seq`)
);

CREATE INDEX `idx_slop_job_files_sha` ON `slop_job_files` (`sha256`);
CREATE INDEX `idx_slop_jobs_project` ON `slop_jobs` (`project_id`,`updated_at`);
CREATE INDEX `idx_slop_jobs_activity` ON `slop_jobs` (`last_activity_at`);
CREATE INDEX `idx_slop_runs_status` ON `slop_runs` (`status`);

-- Fresh installations select User feedback mode; outbound publication remains opt-in.
INSERT INTO versions (name, version, updated_at) VALUES ('feedback_mode', 'user', '2026-10-20T00:00:00.000Z') ON DUPLICATE KEY UPDATE name = VALUES(name);

CREATE INDEX `control_plane_outbox_due` ON `control_plane_outbox` (`status`,`available_at`);

CREATE TABLE `kimi_auth_refresh_state` (
	`account_id` bigint unsigned NOT NULL,
	`state` varchar(24) NOT NULL DEFAULT 'idle',
	`attempt_id` varchar(64),
	`base_payload_id` bigint unsigned,
	`base_generation` bigint unsigned,
	`pending_payload_id` bigint unsigned,
	`response_enc` longtext,
	`next_attempt_at` varchar(100),
	`error_code` varchar(100),
	`started_at` varchar(100),
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `kimi_auth_refresh_state_account_id` PRIMARY KEY(`account_id`)
);

CREATE TABLE `kimi_usage_snapshots` (
  `account_id` BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  `plan_name` VARCHAR(128) NULL,
  `plan_fetched_at` VARCHAR(100) NULL,
  `plan_error_code` VARCHAR(48) NULL,
  `five_hour_used_percent` DOUBLE NULL,
  `five_hour_resets_at` VARCHAR(100) NULL,
  `weekly_used_percent` DOUBLE NULL,
  `weekly_resets_at` VARCHAR(100) NULL,
  `month_total_used_percent` DOUBLE NULL,
  `month_total_resets_at` VARCHAR(100) NULL,
  `month_code_used_percent` DOUBLE NULL,
  `month_code_resets_at` VARCHAR(100) NULL,
  `extra_usage_json` TEXT NULL,
  `fetched_at` VARCHAR(100) NULL,
  `checked_at` VARCHAR(100) NOT NULL,
  `error_code` VARCHAR(48) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- A newly provisioned host needs a release target before its first native install.
-- Grok and Kimi already follow their native release channels by default.
INSERT INTO versions (name, version, updated_at) VALUES ('client_version_codex', 'latest', '2026-11-21T00:00:00.000Z'), ('client_version_claude', 'latest', '2026-11-21T00:00:00.000Z') ON DUPLICATE KEY UPDATE name = VALUES(name);
