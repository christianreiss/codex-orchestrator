-- The board: a strict work contract beside the advisory CoCo board (card #3).
--
-- Fifteen tables, all owned by the control-plane owner (`control-plane/state/
-- catalog.ts`). Every write is one owner command, so per-card revisions, lease
-- generations, card numbers and the feed sequence are decided from the owner's
-- snapshot and need no row locks here. The old `coord_project_board*` and
-- `coord_project_cards` tables stay untouched: an importer copies them with
-- their ids, and a later release drops them.
--
-- Nothing reads these tables yet. The service that writes them is switched on
-- by a later release; until then they stay empty, and deploying an earlier
-- commit leaves them unread.
--
-- Principal columns (`*_id` of VARCHAR(191)) hold `agent:<address id>`,
-- `admin:<user id>`, `system` or `legacy:host:<id>[:<username>]`.
--
-- Bodies (`board_evidence.body`, `board_comments.body`,
-- `board_question_messages.body`) are cold: the owner keeps a preview and a
-- length, detail views read the text from SQL.
--
-- No foreign keys, like every board table since 0026: the service deletes a
-- project's board rows in its own command. Every index is inline and
-- expressible in schema.ts, so plain `CREATE TABLE IF NOT EXISTS` is
-- idempotent and needs no information_schema guard.

CREATE TABLE IF NOT EXISTS board_boards (
    id CHAR(36) NOT NULL PRIMARY KEY,
    project_id BIGINT UNSIGNED NOT NULL,
    slug VARCHAR(64) NOT NULL,
    title VARCHAR(255) NOT NULL,
    template VARCHAR(16) NOT NULL,
    preset VARCHAR(32) NULL,
    next_card_number BIGINT UNSIGNED NOT NULL DEFAULT 1,
    lease_ttl_seconds INT UNSIGNED NULL,
    disconnect_grace_seconds INT UNSIGNED NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    source_kind VARCHAR(16) NULL,
    source_id CHAR(36) NULL,
    archived_at VARCHAR(100) NULL,
    created_at VARCHAR(100) NOT NULL,
    updated_at VARCHAR(100) NOT NULL,
    UNIQUE KEY uq_board_boards_slug (project_id, slug),
    UNIQUE KEY uq_board_boards_source (source_kind, source_id),
    INDEX idx_board_boards_project (project_id, archived_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- `kind` is intake, work, terminal or blocked. `user_writable` marks the lanes
-- where a participant (not a manager) may comment and ask; `template_locked`
-- marks the evidence template's fixed keys and rules.
CREATE TABLE IF NOT EXISTS board_columns (
    id CHAR(36) NOT NULL PRIMARY KEY,
    board_id CHAR(36) NOT NULL,
    project_id BIGINT UNSIGNED NOT NULL,
    column_key VARCHAR(64) NOT NULL,
    title VARCHAR(255) NOT NULL,
    meaning VARCHAR(500) NULL,
    position INT UNSIGNED NOT NULL,
    kind VARCHAR(16) NOT NULL DEFAULT 'work',
    wip_limit INT UNSIGNED NULL,
    allowed_roles JSON NULL,
    default_next_column_id CHAR(36) NULL,
    color VARCHAR(16) NULL,
    user_writable TINYINT NOT NULL DEFAULT 0,
    template_locked TINYINT NOT NULL DEFAULT 0,
    created_at VARCHAR(100) NOT NULL,
    updated_at VARCHAR(100) NOT NULL,
    UNIQUE KEY uq_board_columns_key (board_id, column_key),
    INDEX idx_board_columns_order (board_id, position)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A card. `revision` rises with every change a reader must see; `cycle` rises
-- when a card is reopened, so older evidence stops counting; `lease_generation`
-- rises with every lease acquire or takeover and is never reset, which is what
-- fences a stale lease proof. The text columns are capped by the service.
CREATE TABLE IF NOT EXISTS board_cards (
    id CHAR(36) NOT NULL PRIMARY KEY,
    project_id BIGINT UNSIGNED NOT NULL,
    board_id CHAR(36) NOT NULL,
    number BIGINT UNSIGNED NOT NULL,
    column_id CHAR(36) NOT NULL,
    position DOUBLE NOT NULL DEFAULT 0,
    prio VARCHAR(12) NOT NULL DEFAULT 'normal',
    card_type VARCHAR(16) NULL,
    title VARCHAR(300) NOT NULL,
    description MEDIUMTEXT NULL,
    problem TEXT NULL,
    goal TEXT NULL,
    solution TEXT NULL,
    solution_cycle INT UNSIGNED NULL,
    repro_steps TEXT NULL,
    acceptance_criteria TEXT NULL,
    affected_version VARCHAR(100) NULL,
    fixed_in VARCHAR(100) NULL,
    refs JSON NULL,
    labels JSON NULL,
    area VARCHAR(64) NULL,
    manual_affected VARCHAR(8) NOT NULL DEFAULT 'unknown',
    manual_topics JSON NULL,
    manual_note TEXT NULL,
    due_at VARCHAR(100) NULL,
    blocked_reason VARCHAR(500) NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    cycle INT UNSIGNED NOT NULL DEFAULT 1,
    lease_generation INT UNSIGNED NOT NULL DEFAULT 0,
    created_by_id VARCHAR(191) NULL,
    updated_by_id VARCHAR(191) NULL,
    created_at VARCHAR(100) NOT NULL,
    updated_at VARCHAR(100) NOT NULL,
    entered_column_at VARCHAR(100) NOT NULL,
    archived_at VARCHAR(100) NULL,
    archived_by_id VARCHAR(191) NULL,
    archive_kind VARCHAR(16) NULL,
    archive_reason VARCHAR(500) NULL,
    archived_from_column_id CHAR(36) NULL,
    source_kind VARCHAR(16) NULL,
    source_id CHAR(36) NULL,
    source_number BIGINT UNSIGNED NULL,
    imported_revision INT UNSIGNED NULL,
    imported_hash CHAR(64) NULL,
    UNIQUE KEY uq_board_cards_number (board_id, number),
    UNIQUE KEY uq_board_cards_source (source_kind, source_id),
    INDEX idx_board_cards_column (board_id, archived_at, column_id),
    INDEX idx_board_cards_project (project_id, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- `card_id` waits on `depends_on_card_id`. Cycles are refused by the service.
CREATE TABLE IF NOT EXISTS board_card_deps (
    id CHAR(36) NOT NULL PRIMARY KEY,
    project_id BIGINT UNSIGNED NOT NULL,
    board_id CHAR(36) NOT NULL,
    card_id CHAR(36) NOT NULL,
    depends_on_card_id CHAR(36) NOT NULL,
    created_at VARCHAR(100) NOT NULL,
    UNIQUE KEY uq_board_card_deps_edge (card_id, depends_on_card_id),
    INDEX idx_board_card_deps_depends (depends_on_card_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Label and area definitions (colour, order). Cards keep label names.
CREATE TABLE IF NOT EXISTS board_labels (
    id CHAR(36) NOT NULL PRIMARY KEY,
    board_id CHAR(36) NOT NULL,
    kind VARCHAR(8) NOT NULL,
    name VARCHAR(64) NOT NULL,
    color VARCHAR(16) NULL,
    position INT NOT NULL DEFAULT 0,
    archived_at VARCHAR(100) NULL,
    created_at VARCHAR(100) NOT NULL,
    UNIQUE KEY uq_board_labels_name (board_id, kind, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Fenced card leases. At most one row per card has `released_at` NULL; the
-- owner command enforces it, because MySQL has no partial unique index. The
-- owner keeps only those rows in memory.
CREATE TABLE IF NOT EXISTS board_leases (
    id CHAR(36) NOT NULL PRIMARY KEY,
    board_id CHAR(36) NOT NULL,
    card_id CHAR(36) NOT NULL,
    generation INT UNSIGNED NOT NULL,
    holder_id VARCHAR(191) NOT NULL,
    channel VARCHAR(16) NOT NULL,
    role VARCHAR(16) NULL,
    host_id BIGINT UNSIGNED NULL,
    session_id CHAR(36) NULL,
    binding_generation INT NULL,
    native_instance_id CHAR(36) NULL,
    worktree_path VARCHAR(1024) NULL,
    note VARCHAR(1000) NULL,
    acquired_at VARCHAR(100) NOT NULL,
    renewed_at VARCHAR(100) NULL,
    expires_at VARCHAR(100) NOT NULL,
    disconnected_at VARCHAR(100) NULL,
    released_at VARCHAR(100) NULL,
    release_reason VARCHAR(16) NULL,
    released_by_id VARCHAR(191) NULL,
    INDEX idx_board_leases_card (card_id, released_at),
    INDEX idx_board_leases_holder (holder_id, released_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Evidence per card version (`cycle`): verifications, releases, acceptances,
-- QA results, decisions and test notes in one table, because the workflow
-- checks read only kind, cycle, result and basis.
CREATE TABLE IF NOT EXISTS board_evidence (
    id CHAR(36) NOT NULL PRIMARY KEY,
    board_id CHAR(36) NOT NULL,
    card_id CHAR(36) NOT NULL,
    cycle INT UNSIGNED NOT NULL,
    kind VARCHAR(24) NOT NULL,
    result VARCHAR(16) NULL,
    verification_kind VARCHAR(16) NULL,
    basis VARCHAR(16) NULL,
    version VARCHAR(100) NULL,
    checked_ref VARCHAR(255) NULL,
    release_id CHAR(36) NULL,
    question_id CHAR(36) NULL,
    message_id CHAR(36) NULL,
    body MEDIUMTEXT NOT NULL,
    created_by_id VARCHAR(191) NOT NULL,
    channel VARCHAR(16) NOT NULL,
    created_at VARCHAR(100) NOT NULL,
    INDEX idx_board_evidence_card (card_id, cycle, kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS board_comments (
    id CHAR(36) NOT NULL PRIMARY KEY,
    board_id CHAR(36) NOT NULL,
    card_id CHAR(36) NOT NULL,
    author_id VARCHAR(191) NOT NULL,
    body MEDIUMTEXT NOT NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    channel VARCHAR(16) NOT NULL,
    created_at VARCHAR(100) NOT NULL,
    edited_at VARCHAR(100) NULL,
    INDEX idx_board_comments_card (card_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Addressed questions and decisions. The subject is polymorphic
-- (`subject_kind` card, project, plan_step, plan_decision or another
-- registered kind), so other modules can block their own work on a question.
-- `recommended_choice_id`/`recommended_reason` mark the asker's
-- recommendation; `batch_key`/`batch_title` group questions answered together.
CREATE TABLE IF NOT EXISTS board_questions (
    id CHAR(36) NOT NULL PRIMARY KEY,
    project_id BIGINT UNSIGNED NOT NULL,
    board_id CHAR(36) NULL,
    card_id CHAR(36) NULL,
    subject_kind VARCHAR(16) NOT NULL,
    subject_id VARCHAR(64) NOT NULL,
    author_id VARCHAR(191) NOT NULL,
    kind VARCHAR(12) NOT NULL DEFAULT 'question',
    answer_mode VARCHAR(16) NOT NULL DEFAULT 'text',
    choices JSON NULL,
    recommended_choice_id VARCHAR(64) NULL,
    recommended_reason VARCHAR(1000) NULL,
    batch_key VARCHAR(64) NULL,
    batch_title VARCHAR(255) NULL,
    state VARCHAR(8) NOT NULL DEFAULT 'open',
    outcome VARCHAR(12) NULL,
    outcome_choice_id VARCHAR(64) NULL,
    outcome_note VARCHAR(1000) NULL,
    outcome_by_id VARCHAR(191) NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    channel VARCHAR(16) NOT NULL,
    created_at VARCHAR(100) NOT NULL,
    updated_at VARCHAR(100) NOT NULL,
    closed_at VARCHAR(100) NULL,
    closed_by_id VARCHAR(191) NULL,
    INDEX idx_board_questions_project (project_id, state),
    INDEX idx_board_questions_card (card_id, state),
    INDEX idx_board_questions_subject (subject_kind, subject_id),
    INDEX idx_board_questions_batch (project_id, batch_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS board_question_recipients (
    question_id CHAR(36) NOT NULL,
    recipient_id VARCHAR(191) NOT NULL,
    status VARCHAR(8) NOT NULL DEFAULT 'pending',
    round INT UNSIGNED NOT NULL DEFAULT 1,
    requested_at VARCHAR(100) NOT NULL,
    answered_at VARCHAR(100) NULL,
    answer_message_id CHAR(36) NULL,
    closed_at VARCHAR(100) NULL,
    PRIMARY KEY (question_id, recipient_id),
    INDEX idx_board_question_recipients_recipient (recipient_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS board_question_messages (
    id CHAR(36) NOT NULL PRIMARY KEY,
    question_id CHAR(36) NOT NULL,
    author_id VARCHAR(191) NOT NULL,
    kind VARCHAR(12) NOT NULL,
    body MEDIUMTEXT NOT NULL,
    choice_id VARCHAR(64) NULL,
    target_ids JSON NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    channel VARCHAR(16) NOT NULL,
    created_at VARCHAR(100) NOT NULL,
    edited_at VARCHAR(100) NULL,
    INDEX idx_board_question_messages_question (question_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Explicit read markers (console only); reading through MCP marks nothing.
CREATE TABLE IF NOT EXISTS board_message_reads (
    reader_id VARCHAR(191) NOT NULL,
    message_id CHAR(36) NOT NULL,
    message_revision INT UNSIGNED NOT NULL,
    read_at VARCHAR(100) NOT NULL,
    PRIMARY KEY (reader_id, message_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- How the asker handled an answer, per message revision.
CREATE TABLE IF NOT EXISTS board_answer_handling (
    message_id CHAR(36) NOT NULL,
    message_revision INT UNSIGNED NOT NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    points JSON NOT NULL,
    updated_by_id VARCHAR(191) NULL,
    updated_at VARCHAR(100) NOT NULL,
    PRIMARY KEY (message_id, message_revision)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS board_imports (
    id CHAR(36) NOT NULL PRIMARY KEY,
    kind VARCHAR(16) NOT NULL,
    project_id BIGINT UNSIGNED NOT NULL,
    board_id CHAR(36) NULL,
    status VARCHAR(12) NOT NULL,
    options JSON NULL,
    report JSON NULL,
    created_by_id VARCHAR(191) NOT NULL,
    created_at VARCHAR(100) NOT NULL,
    executed_at VARCHAR(100) NULL,
    INDEX idx_board_imports_project (project_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Export files live under the application storage root (`board-exports/`).
CREATE TABLE IF NOT EXISTS board_exports (
    id CHAR(36) NOT NULL PRIMARY KEY,
    scope VARCHAR(8) NOT NULL,
    project_id BIGINT UNSIGNED NULL,
    created_by_id VARCHAR(191) NOT NULL,
    storage_key VARCHAR(255) NOT NULL,
    size_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0,
    sha256 CHAR(64) NOT NULL,
    counts JSON NULL,
    created_at VARCHAR(100) NOT NULL,
    expires_at VARCHAR(100) NOT NULL,
    INDEX idx_board_exports_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The feed epoch names this data set in every `board_changes_since` cursor: a
-- cursor minted against another data set (a restored or foreign database)
-- carries another epoch and is refused as expired. Written once; INSERT IGNORE
-- keeps the first value on a re-run.
INSERT IGNORE INTO versions (name, version, updated_at)
VALUES ('board_feed_epoch', UUID(), '1970-01-01T00:00:00.000Z');
