-- Plans: durable, versioned work plans (card #2). Additive and idempotent.
-- Live state (head, steps, hand-offs, complaints, decisions, ledger) is owned by the
-- control plane; checks, journal and revision snapshots are cold, append-only history.
CREATE TABLE IF NOT EXISTS `plans` (
	`id` char(36) NOT NULL,
	`slug` varchar(64) NOT NULL,
	`title` varchar(255) NOT NULL,
	`state` varchar(16) NOT NULL DEFAULT 'draft',
	`outcome` varchar(16),
	`revision` int NOT NULL DEFAULT 1,
	`project_id` bigint unsigned,
	`card_ref` json,
	`requester` json NOT NULL,
	`order_enc` longtext NOT NULL,
	`order_sha256` char(64) NOT NULL,
	`order_source` json,
	`repo` json,
	`host_ids` json NOT NULL,
	`rules` json NOT NULL,
	`start_state` json NOT NULL,
	`target` json NOT NULL,
	`coordinator_address_id` char(36),
	`coordinator_session_id` char(36),
	`coordinator_binding_generation` int,
	`coordinator_token_hash` char(64),
	`coordinator_generation` int NOT NULL DEFAULT 0,
	`coordinator_detached_at` varchar(100),
	`journal_seq` int NOT NULL DEFAULT 0,
	`journal_tail` json NOT NULL,
	`created_by` json NOT NULL,
	`force_close` json,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	`completed_at` varchar(100),
	`archived_at` varchar(100),
	CONSTRAINT `plans_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_plans_slug` UNIQUE(`slug`),
	INDEX `idx_plans_project` (`project_id`,`state`),
	INDEX `idx_plans_coordinator` (`coordinator_address_id`,`state`)
);

CREATE TABLE IF NOT EXISTS `plan_steps` (
	`id` char(36) NOT NULL,
	`plan_id` char(36) NOT NULL,
	`step_key` varchar(32) NOT NULL,
	`position` int NOT NULL,
	`kind` varchar(32),
	`title` varchar(255) NOT NULL,
	`goal` text NOT NULL,
	`depends_on` json NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'pending',
	`blocked_reason` json,
	`revision` int NOT NULL DEFAULT 1,
	`assignee_address_id` char(36),
	`assignee_session_id` char(36),
	`assignee_binding_generation` int,
	`claim_token_hash` char(64),
	`claim_generation` int NOT NULL DEFAULT 0,
	`branch` varchar(255),
	`worktree` json,
	`links` json NOT NULL,
	`result` json,
	`acceptance` json,
	`drop_reason` text,
	`checks_summary` json NOT NULL,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `plan_steps_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_plan_steps_key` UNIQUE(`plan_id`,`step_key`),
	INDEX `idx_plan_steps_plan` (`plan_id`,`position`)
);

CREATE TABLE IF NOT EXISTS `plan_handoffs` (
	`id` char(36) NOT NULL,
	`plan_id` char(36) NOT NULL,
	`step_id` char(36) NOT NULL,
	`purpose` varchar(16) NOT NULL,
	`label` varchar(64) NOT NULL,
	`token_hash` char(64) NOT NULL,
	`issued_by_session_id` char(36) NOT NULL,
	`issued_coordinator_address_id` char(36) NOT NULL,
	`state` varchar(16) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `plan_handoffs_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_plan_handoffs_token` UNIQUE(`token_hash`),
	INDEX `idx_plan_handoffs_step` (`plan_id`,`step_id`)
);

CREATE TABLE IF NOT EXISTS `plan_complaints` (
	`id` char(36) NOT NULL,
	`plan_id` char(36) NOT NULL,
	`step_id` char(36) NOT NULL,
	`complaint_key` varchar(32) NOT NULL,
	`text` text NOT NULL,
	`raised_by` json NOT NULL,
	`state` varchar(16) NOT NULL,
	`resolution` text,
	`follow_up_step_id` char(36),
	`revision` int NOT NULL DEFAULT 1,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `plan_complaints_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_plan_complaints_key` UNIQUE(`plan_id`,`complaint_key`)
);

CREATE TABLE IF NOT EXISTS `plan_decisions` (
	`id` char(36) NOT NULL,
	`plan_id` char(36) NOT NULL,
	`decision_key` varchar(32) NOT NULL,
	`batch_key` varchar(64),
	`batch_group` varchar(120),
	`title` varchar(255) NOT NULL,
	`question` text NOT NULL,
	`options` json NOT NULL,
	`recommendation` json,
	`blocks_step_keys` json NOT NULL,
	`state` varchar(16) NOT NULL,
	`question_ref` json,
	`outcome` json,
	`supersedes` json,
	`revision` int NOT NULL DEFAULT 1,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `plan_decisions_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_plan_decisions_key` UNIQUE(`plan_id`,`decision_key`),
	INDEX `idx_plan_decisions_batch` (`plan_id`,`batch_key`)
);

CREATE TABLE IF NOT EXISTS `plan_ledger_entries` (
	`id` char(36) NOT NULL,
	`plan_id` char(36) NOT NULL,
	`step_id` char(36),
	`kind` varchar(24) NOT NULL,
	`locator` varchar(1024) NOT NULL,
	`host_id` bigint unsigned,
	`purpose` varchar(500) NOT NULL,
	`server_ref` json,
	`origin` varchar(16) NOT NULL,
	`state` varchar(16) NOT NULL,
	`keep` json,
	`verification` json,
	`created_by` json NOT NULL,
	`revision` int NOT NULL DEFAULT 1,
	`created_at` varchar(100) NOT NULL,
	`updated_at` varchar(100) NOT NULL,
	CONSTRAINT `plan_ledger_entries_id` PRIMARY KEY(`id`),
	INDEX `idx_plan_ledger_plan` (`plan_id`,`state`)
);

CREATE TABLE IF NOT EXISTS `plan_checks` (
	`id` char(36) NOT NULL,
	`plan_id` char(36) NOT NULL,
	`step_id` char(36) NOT NULL,
	`name` varchar(120) NOT NULL,
	`command` text,
	`outcome` varchar(16) NOT NULL,
	`counts` json,
	`commit_sha` varchar(64),
	`log_ref` json,
	`ran_by` json NOT NULL,
	`ran_at` varchar(100) NOT NULL,
	`created_at` varchar(100) NOT NULL,
	CONSTRAINT `plan_checks_id` PRIMARY KEY(`id`),
	INDEX `idx_plan_checks_step` (`plan_id`,`step_id`,`ran_at`)
);

CREATE TABLE IF NOT EXISTS `plan_journal` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`plan_id` char(36) NOT NULL,
	`seq` int NOT NULL,
	`at` varchar(100) NOT NULL,
	`actor` json NOT NULL,
	`step_key` varchar(32),
	`kind` varchar(24) NOT NULL,
	`text` varchar(1000) NOT NULL,
	CONSTRAINT `plan_journal_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_plan_journal_seq` UNIQUE(`plan_id`,`seq`)
);

CREATE TABLE IF NOT EXISTS `plan_revisions` (
	`plan_id` char(36) NOT NULL,
	`revision` int NOT NULL,
	`kind` varchar(16) NOT NULL,
	`at` varchar(100) NOT NULL,
	`actor` json NOT NULL,
	`diff` json,
	`snapshot` longtext NOT NULL,
	CONSTRAINT `plan_revisions_plan_id_revision_pk` PRIMARY KEY(`plan_id`,`revision`)
);
