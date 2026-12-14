/**
 * Project coordination ("CoCo") admin API.
 *
 * Thin functional wrappers around the typed `api.*` client; query and mutation
 * builders to be used with `@tanstack/svelte-query`.
 */
import { api } from "./client";
import type {
  ProjectAbout,
  ProjectAssistResponse,
  ProjectChangesResponse,
  ProjectDetailResponse,
  ProjectFeedback,
  ProjectFeedbackStatus,
  ProjectFeedbackType,
  ProjectFile,
  ProjectFileMetadata,
  ProjectListResponse,
  ProjectModuleState,
  ProjectNote,
  ProjectSummary,
  ProjectSummaryResponse,
  BoardResponse,
  BoardCard,
  BoardColumn,
  ProjectBoardModuleState,
} from "./types";

const BASE = "/admin/projects";

const encodeSlug = (slug: string): string => encodeURIComponent(slug);

// ─────────────────────────── Module state ──────────────────────────────

export const fetchProjectsState = (): Promise<ProjectModuleState> =>
  api.get<ProjectModuleState>(`${BASE}/state`);

export const updateProjectsState = (enabled: boolean): Promise<ProjectModuleState> =>
  api.post<ProjectModuleState>(`${BASE}/state`, { enabled });

// ─────────────────────────── List / Create / Delete ─────────────────────

export const fetchProjects = (): Promise<ProjectListResponse> =>
  api.get<ProjectListResponse>(BASE);

export interface CreateProjectPayload {
  slug: string;
  about?: ProjectAbout | null;
  roster_markdown?: string;
}

export const createProject = (payload: CreateProjectPayload): Promise<ProjectDetailResponse> =>
  api.post<ProjectDetailResponse>(BASE, payload);

export const deleteProject = (slug: string): Promise<{ deleted: string }> =>
  api.delete<{ deleted: string }>(`${BASE}/${encodeSlug(slug)}`);

// ─────────────────────────── Detail / Identity ──────────────────────────

export const fetchProject = (slug: string): Promise<ProjectDetailResponse> =>
  api.get<ProjectDetailResponse>(`${BASE}/${encodeSlug(slug)}`);

/**
 * The counts strip without the project's contents. `fetchProject` carries every
 * file body, and the detail layout runs on every tab — 597 KB on one live
 * project, fetched again for Activity and again for Feedback.
 */
export const fetchProjectSummary = (slug: string): Promise<ProjectSummaryResponse> =>
  api.get(`${BASE}/${encodeSlug(slug)}/summary`);

export const updateAbout = (
  slug: string,
  about: ProjectAbout,
): Promise<{ project: ProjectSummary; about: ProjectAbout | null }> =>
  api.post(`${BASE}/${encodeSlug(slug)}/about`, { about });

export const updateRoster = (
  slug: string,
  roster_markdown: string,
): Promise<{ project: ProjectSummary; roster_markdown: string }> =>
  api.post(`${BASE}/${encodeSlug(slug)}/roster`, { roster_markdown });

export const assistProject = (slug: string): Promise<ProjectAssistResponse> =>
  api.post<ProjectAssistResponse>(`${BASE}/${encodeSlug(slug)}/assist`, {});

// ─────────────────────────── Changes ────────────────────────────────────

export const fetchChanges = (slug: string, since = 0): Promise<ProjectChangesResponse> => {
  const qs = since > 0 ? `?since=${encodeURIComponent(String(since))}` : "";
  return api.get<ProjectChangesResponse>(`${BASE}/${encodeSlug(slug)}/changes${qs}`);
};

// ─────────────────────────── Notes ──────────────────────────────────────

export const fetchNotes = (slug: string): Promise<{ project: string; notes: ProjectNote[] }> =>
  api.get(`${BASE}/${encodeSlug(slug)}/notes`);

export interface NotePayload {
  header: string;
  body: string;
}

export const createNote = (slug: string, payload: NotePayload) =>
  api.post<{ project: string; note: ProjectNote }>(`${BASE}/${encodeSlug(slug)}/notes`, payload);

export const updateNote = (slug: string, id: number, payload: NotePayload) =>
  api.post<{ project: string; note: ProjectNote }>(
    `${BASE}/${encodeSlug(slug)}/notes/${id}`,
    payload,
  );

export const deleteNote = (slug: string, id: number) =>
  api.delete<{ project: string; deleted: number }>(`${BASE}/${encodeSlug(slug)}/notes/${id}`);

// ─────────────────────────── Board ──────────────────────────────────────
//
// The module switch lives outside `/admin/projects/…` because that tree routes
// `/admin/projects/{slug}` and a project named `board` would shadow it.

export const fetchBoard = (slug: string): Promise<BoardResponse> =>
  api.get(`${BASE}/${encodeSlug(slug)}/board`);

export const fetchBoardState = (): Promise<ProjectBoardModuleState> =>
  api.get("/admin/project-board/state");

export const setBoardEnabled = (enabled: boolean): Promise<ProjectBoardModuleState> =>
  api.post("/admin/project-board/state", { enabled });

/** Fleet switch for slop jobs (default on); outside /admin/projects/… for the same reason as the board's. */
export interface SlopModuleState {
  enabled: boolean;
  jobs: number;
  updated_at: string | null;
}

export const fetchSlopState = (): Promise<SlopModuleState> => api.get("/admin/slop-jobs/state");

export const setSlopEnabled = (enabled: boolean): Promise<SlopModuleState> =>
  api.post("/admin/slop-jobs/state", { enabled });

/** Fleet switch for the project changelog (default on); outside /admin/projects/… because `changelog` there would be a slug. */
export interface ChangelogModuleState {
  enabled: boolean;
  updated_at: string | null;
}

export const CHANGELOG_KINDS = ["feature", "fix", "change", "decision", "ops", "note"] as const;
export type ChangelogKind = (typeof CHANGELOG_KINDS)[number];

/** One agent- or operator-written changelog entry (docs/interface-api.md#project-changelog). */
export interface ChangelogEntry {
  id: number;
  project: string;
  card_id: string | null;
  kind: ChangelogKind | string;
  title: string;
  body: string;
  body_truncated?: boolean;
  tags: string[];
  author_host_id: number | null;
  created_at: string;
  updated_at: string;
  score?: number;
  /** Number and title of the card `card_id` names; only the cross-project timeline fills it. */
  card?: { number: number; title: string } | null;
}

export interface ChangelogListResponse {
  project?: string | null;
  entries: ChangelogEntry[];
  next_before_id: number | null;
}

export interface ChangelogFilters {
  project?: string;
  card_id?: string;
  kind?: string;
  tag?: string;
  q?: string;
  limit?: number;
  before_id?: number;
  payloads?: "full" | "preview";
}

export interface ChangelogPayload {
  title?: string;
  body?: string;
  kind?: string;
  card_id?: string | null;
  tags?: string[];
}

const changelogQuery = (filters: ChangelogFilters): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
};

export const fetchChangelogState = (): Promise<ChangelogModuleState> => api.get("/admin/project-changelog/state");

export const setChangelogEnabled = (enabled: boolean): Promise<ChangelogModuleState> =>
  api.post("/admin/project-changelog/state", { enabled });

/** Cross-project timeline; bodies are previews unless `payloads: "full"`. */
export const fetchFleetChangelog = (filters: ChangelogFilters = {}): Promise<ChangelogListResponse> =>
  api.get(`/admin/project-changelog${changelogQuery(filters)}`);

export const fetchChangelog = (slug: string, filters: Omit<ChangelogFilters, "project"> = {}): Promise<ChangelogListResponse> =>
  api.get(`${BASE}/${encodeSlug(slug)}/changelog${changelogQuery(filters)}`);

export const createChangelogEntry = (slug: string, payload: ChangelogPayload) =>
  api.post<{ project: string; entry: ChangelogEntry }>(`${BASE}/${encodeSlug(slug)}/changelog`, payload);

export const updateChangelogEntry = (slug: string, id: number, payload: ChangelogPayload) =>
  api.post<{ project: string; entry: ChangelogEntry }>(`${BASE}/${encodeSlug(slug)}/changelog/${id}`, payload);

export const deleteChangelogEntry = (slug: string, id: number) =>
  api.delete<{ project: string; deleted: number }>(`${BASE}/${encodeSlug(slug)}/changelog/${id}`);

export interface CardPayload {
  title: string;
  detail?: string;
  column?: string;
  labels?: string[];
  priority?: number;
}

export const createCard = (slug: string, payload: CardPayload) =>
  api.post<{ project: string; card: BoardCard }>(`${BASE}/${encodeSlug(slug)}/board/cards`, payload);

export const updateCard = (
  slug: string,
  id: string,
  payload: Partial<CardPayload> & {
    blocked_reason?: string | null;
    due_at?: string | null;
    depends_on?: number[] | null;
  },
) =>
  api.post<{ project: string; card: BoardCard }>(
    `${BASE}/${encodeSlug(slug)}/board/cards/${encodeURIComponent(id)}`,
    payload,
  );

export const moveCard = (slug: string, id: string, column: string, note?: string) =>
  api.post<{ project: string; card: BoardCard; advisories: { code: string; message: string }[] }>(
    `${BASE}/${encodeSlug(slug)}/board/cards/${encodeURIComponent(id)}/move`,
    note ? { column, note } : { column },
  );

/** Takes a claim back on the operator's behalf; it does not move the card. */
export const releaseCard = (slug: string, id: string, reason?: string) =>
  api.post<{ released: boolean; project: string; card: BoardCard }>(
    `${BASE}/${encodeSlug(slug)}/board/cards/${encodeURIComponent(id)}/release`,
    reason ? { reason } : {},
  );

export const deleteCard = (slug: string, id: string) =>
  api.delete<{ project: string; deleted: number }>(
    `${BASE}/${encodeSlug(slug)}/board/cards/${encodeURIComponent(id)}`,
  );

// ─────────────────────────── Files ──────────────────────────────────────

export const fetchFiles = (slug: string): Promise<{ project: string; files: ProjectFileMetadata[] }> =>
  api.get(`${BASE}/${encodeSlug(slug)}/files?projection=metadata`);

export interface FilePayload {
  encoding?: "utf8" | "base64";
  stored_name: string;
  mime_type?: string | null;
  description?: string | null;
  content: string;
}

/**
 * One file, body included. The editor used to read `content` straight out of
 * `fetchFiles`, which meant the list response had to carry every body — 347 KB
 * on one live project — to open one for editing.
 */
export const fetchFile = (slug: string, id: number): Promise<{ project: string; file: ProjectFile }> =>
  api.get(`${BASE}/${encodeSlug(slug)}/files/${id}`);

export const upsertFile = (slug: string, payload: FilePayload) =>
  api.post<{ project: string; file: ProjectFile }>(`${BASE}/${encodeSlug(slug)}/files`, payload);

export const deleteFile = (slug: string, id: number) =>
  api.delete<{ project: string; deleted: number }>(`${BASE}/${encodeSlug(slug)}/files/${id}`);

// ─────────────────────────── Feedback ───────────────────────────────────

export const fetchFeedback = (
  slug: string,
): Promise<{ project: string | null; feedback: ProjectFeedback[] }> =>
  api.get(`${BASE}/${encodeSlug(slug)}/feedback`);

export interface FeedbackPayload {
  type: ProjectFeedbackType;
  title: string;
  body: string;
}

export const createFeedback = (slug: string, payload: FeedbackPayload) =>
  api.post<{ project: string; feedback: ProjectFeedback }>(
    `${BASE}/${encodeSlug(slug)}/feedback`,
    payload,
  );

export const updateFeedback = (
  slug: string,
  id: number,
  payload: Partial<FeedbackPayload> & { status?: ProjectFeedbackStatus },
) =>
  api.post<{ project: string; feedback: ProjectFeedback }>(
    `${BASE}/${encodeSlug(slug)}/feedback/${id}`,
    payload,
  );

// ─────────────────────────── Slop jobs (read-only) ──────────────────────

export interface SlopRunSummary {
  run_id: string;
  seq: number;
  mode: "quick" | "full";
  status: "scanning" | "reviewing" | "validating" | "completed" | "incomplete" | "failed";
  exit_code: number | null;
  findings: number | null;
  counts: Record<string, number> | null;
  errors: number | null;
  verdict: { verdict?: string; summary?: string } | null;
  slop_version: string | null;
  error: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface SlopJobSummary {
  job_id: string;
  title: string;
  status: string;
  description_rev: number;
  has_description: boolean;
  runs: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  last_activity_at: string;
  expires_at: string;
  files: number;
  revisions: number;
  latest_run: SlopRunSummary | null;
}

export interface SlopFinding {
  id: string;
  rule: string;
  priority: "P0" | "P1" | "P2";
  kind: "measured" | "review";
  location: string;
  evidence: string;
  message: string;
  remedy: string;
  acceptance: string;
  alternative?: string;
}

export interface SlopJobDetail {
  job: Omit<SlopJobSummary, "files" | "revisions" | "latest_run"> & { description: string | null };
  files: Array<{ path: string; kind: string; rev: number; revisions: number; sha256: string | null; size_bytes: number; removed: boolean; updated_at: string }>;
  runs: Array<SlopRunSummary & { report: { findings: SlopFinding[]; errors: string[]; coverage: string[] } | null }>;
}

export const fetchSlopJobs = (slug: string): Promise<{ project: string; idle_hours: number; jobs: SlopJobSummary[] }> =>
  api.get(`${BASE}/${encodeSlug(slug)}/slop-jobs`);

export const fetchSlopJob = (slug: string, id: string): Promise<SlopJobDetail> =>
  api.get(`${BASE}/${encodeSlug(slug)}/slop-jobs/${encodeURIComponent(id)}`);

// ─────────────────────────── Archive ────────────────────────────────────

export const archiveProject = (slug: string) =>
  api.post<{ project: ProjectSummary; archived_at: string | null }>(
    `${BASE}/${encodeSlug(slug)}/archive`,
    {},
  );

export const unarchiveProject = (slug: string) =>
  api.post<{ project: ProjectSummary; archived_at: string | null }>(
    `${BASE}/${encodeSlug(slug)}/unarchive`,
    {},
  );

// ─────────────────────────── Query key factory ──────────────────────────

export const projectKeys = {
  state: ["projects", "state"] as const,
  list: ["projects"] as const,
  detail: (slug: string) => ["project", slug] as const,
  // Deliberately under the detail prefix, so every websocket event that
  // invalidates ["project", slug] refreshes the header and tiles too.
  summary: (slug: string) => ["project", slug, "summary"] as const,
  notes: (slug: string) => ["project", slug, "notes"] as const,
  // Matches the key `projectDetailSubKey` builds for every project.card.* and
  // project.board.* websocket event; a mismatch here silently stops the board
  // updating when another agent moves a card.
  board: (slug: string) => ["project", slug, "board"] as const,
  boardState: ["projects", "board", "state"] as const,
  slopState: ["projects", "slop", "state"] as const,
  // Matches the "settings.changed" / "project_changelog.module_toggled" entries in ws/events.ts.
  changelogState: ["projects", "changelog-state"] as const,
  // Under ["projects"], which every project.changelog.* event invalidates.
  fleetChangelog: (filters: ChangelogFilters) => ["projects", "changelog", filters] as const,
  // Matches `projectDetailSubKey` for project.changelog.* websocket events.
  changelog: (slug: string, filters: object = {}) => ["project", slug, "changelog", filters] as const,
  files: (slug: string) => ["project", slug, "files"] as const,
  feedback: (slug: string) => ["project", slug, "feedback"] as const,
  changes: (slug: string) => ["project", slug, "changes"] as const,
  // Matches `projectDetailSubKey` for project.slop.* websocket events.
  slop: (slug: string) => ["project", slug, "slop"] as const,
  slopJob: (slug: string, id: string) => ["project", slug, "slop", id] as const,
};
