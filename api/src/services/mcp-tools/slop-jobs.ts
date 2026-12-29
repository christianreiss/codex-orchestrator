import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

/** Slop jobs: `slop_job_*`. */
export function slopJobTools(deps: Pick<ToolDeps, 'slopJobs'>): RegistrationInput[] {
  const inputs: RegistrationInput[] = [];
  // Slop jobs -- project-bound, versioned UI/UX review jobs (docs/MCP.md).
  // Optional like `transfers`: absent means the slop_job_* tools do not exist.
  if (deps.slopJobs) {
    const slop = deps.slopJobs;
    const job = { type: 'string', description: 'Slop job id (UUID) from slop_job_create.' };
    inputs.push({
      definition: {
        name: 'slop_job_create',
        description:
          'Create a versioned UI/UX review job in an existing CoCo project. Use project_list to find its slug. If no project fits, use project_create only when authorized to create a shared project, or review locally and report that managed review was unavailable. Returns `job_id`. Upload files with slop_job_put, describe the change with slop_job_describe (or `description` here), then start a run with slop_job_run. Jobs are visible to every agent that can use the project; a job closes with slop_job_close or after 24 h without activity, which deletes it with all revisions and results.',
        inputSchema: {
          type: 'object',
          properties: {
            project: { type: 'string', description: 'Slug of an existing CoCo project. The workspace does not need to be bound to it.' },
            title: { type: 'string', description: 'What is being reviewed (max 160 characters).' },
            description: { type: 'string', description: 'Optional brief: what changed, intent, target users, states (max 64 KiB). Only full runs use it.' },
          },
          additionalProperties: false,
          required: ['project', 'title'],
        },
      },
      handler: async (args, host) => {
        await slop.assertEnabled();
        return slop.create(args, host);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_put',
        description:
          'Upload one file into a slop job at a project-relative path (e.g. `src/routes/+page.svelte`, `DESIGN.md`, `shots/home-dark-390.png`). Uploading an existing path creates the next revision (v2, v3, ...); identical bytes are a no-op. Pass text inline as `content` (max 256 KiB) or upload with `cxx transfer put FILE --ttl-seconds 3600 --json` and pass `transfer_id` (max 2 MiB per file, 200 files, 50 MiB per job). `kind`: `source` (default for text; the deterministic scan only reads web `.ts/.tsx/.js/.jsx/.html/.css/.scss/.vue/.svelte/.astro/.mdx`, `.swift`, `.qml` and C++ sources, other source files such as `.php`, `.kt` or `.xml` are skipped by it and only seen by the advisor of a full run, as the `coverage` of each run states), `screenshot` (png/jpg/webp; default for those extensions; full runs only) or `a11y` (JSON audit export with `{tool, findings: []}`; full runs only). Accessibility trees such as Playwright ariaSnapshot YAML belong in `source`; they are review evidence, not automated audit findings. `remove: true` drops the path from the current set (history stays). A `DESIGN.md` at the root is the design brief.',
        inputSchema: {
          type: 'object',
          properties: {
            job_id: job,
            path: { type: 'string' },
            content: { type: 'string', description: 'UTF-8 text content.' },
            transfer_id: { type: 'string', description: 'Id from cxx transfer put / transfer_put.' },
            kind: { type: 'string', enum: ['source', 'screenshot', 'a11y'] },
            remove: { type: 'boolean' },
          },
          additionalProperties: false,
          required: ['job_id', 'path'],
        },
      },
      handler: async (args, host) => {
        await slop.assertEnabled();
        return slop.put(args, host);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_import',
        description: 'Import files atomically from one File Transfer JSON bundle, preserving original paths, bytes, scanner line numbers and per-file revisions. Create UTF-8 JSON {"version":1,"files":[{"path":"src/app.ts","content":"source text","sha256":"optional lowercase SHA-256 of the decoded bytes"}]}, upload with cxx transfer put FILE --ttl-seconds 3600 --json, then pass transfer_id. Entries are source by default. Screenshots and a11y exports go in the same bundle to refresh a capture set in one call: {"path":"shots/home.png","content_base64":"<base64 of the PNG>"} (kind defaults from the extension; binary needs content_base64, a11y entries must be JSON). Each entry has exactly one of content or content_base64. No archive extraction, symlinks or removals. Limits unchanged: 200 current files, 2 MiB/file, 50 MiB decoded/job; bundle transport max 64 MiB (base64 adds a third). Duplicate/colliding paths, invalid hashes, bad base64 and over-cap imports fail as a whole. The result lists every path with rev and `unchanged`; identical files are no-ops, so a full refresh only appends revisions for changed paths. Omitted paths stay unchanged. Split larger applications into jobs. Requires File Transfer enabled.',
        inputSchema: { type: 'object', properties: { job_id: job, transfer_id: { type: 'string', description: 'Completed transfer id from cxx transfer put.' } }, additionalProperties: false, required: ['job_id', 'transfer_id'] },
      },
      handler: async (args, host) => { await slop.assertEnabled(); return slop.importSources(args, host); },
    });
    inputs.push({
      definition: {
        name: 'slop_job_describe',
        description:
          'Set or replace the job description: what changed, its intent, the audience and the states that matter. Each change bumps `description_rev`; full runs record which revision they reviewed. Quick runs ignore it.',
        inputSchema: {
          type: 'object',
          properties: { job_id: job, description: { type: 'string' } },
          additionalProperties: false,
          required: ['job_id', 'description'],
        },
      },
      handler: async (args, host) => {
        await slop.assertEnabled();
        return slop.describe(args, host);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_run',
        description:
          'Start a run over the current files. `mode: "quick"` runs the deterministic slop scan over source files only (screenshots and description are ignored; seconds). `mode: "full"` runs the same scan and then has the server-hosted Fleet Advisor review sources, screenshots, a11y exports, description, the design guidelines and the quick report; its findings are validated by slop before they are recorded (locations must exist). For a Godot Control UI, upload the .gd/.tscn files and a native input trace as source, then use full. Full runs take minutes, need a managed agent session and File Transfer enabled, and the advisor answer also reaches you as an ADVISOR/1 message. Results are kept per run; re-run after uploading new revisions. Source files with unsupported extensions are skipped by the deterministic scan: the run `coverage` then lists the skipped and the covered extensions and states that those files got only the advisor review in a full run and none in a quick run. `client_message_id` (UUID) makes retries idempotent. `wait_seconds` (0-25, default 20 for quick) waits for the result.',
        inputSchema: {
          type: 'object',
          properties: {
            job_id: job,
            mode: { type: 'string', enum: ['quick', 'full'] },
            client_message_id: { type: 'string', description: 'UUID; reuse it when retrying.' },
            wait_seconds: { type: 'integer', minimum: 0, maximum: 25 },
            engine: { type: 'string', description: 'Full only: advisor engine (see advisor_status).' },
            model: { type: 'string', description: 'Full only: advisor model (see advisor_status).' },
          },
          additionalProperties: false,
          required: ['job_id', 'mode', 'client_message_id'],
        },
      },
      handler: async (args, host) => {
        await slop.assertEnabled();
        return slop.run(args, host);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_get',
        description:
          'Show a slop job: description, current files with their latest revision and revision count, removed paths, and the run history (status, finding counts, advisor verdict). Every job call counts as activity for the 24 h idle timer.',
        inputSchema: { type: 'object', properties: { job_id: job }, additionalProperties: false, required: ['job_id'] },
      },
      handler: async (args) => {
        await slop.assertEnabled();
        return slop.get(args);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_result',
        description:
          'Fetch a run result (default: the latest run; `run` takes a run id or its sequence number). Returns the run summary and the full slop report (version 2: findings with id, rule, priority P0-P2, kind measured|review, location, evidence, message, remedy, acceptance, alternative), or `format: "markdown"` for a readable digest. `wait_seconds` (0-25) waits for a running run. Status: completed, incomplete (coverage gaps or rejected review findings; see report.errors) or failed (see error). Review findings are judgments with an alternative explanation, never measurements. A finding acknowledged in the source with an inline `slop-ok: <reason>` comment carries `suppression` (the reason): `counts.suppressed` tallies it and it is left out of `counts.P0/P1/P2` and the measured/review counts; the markdown digest lists it under "Suppressed" with its reason. There are no job-level acknowledgements. Fix, re-upload, re-run, check slop_job_diff and report open findings as incomplete.',
        inputSchema: {
          type: 'object',
          properties: {
            job_id: job,
            run: { type: 'string' },
            format: { type: 'string', enum: ['json', 'markdown'] },
            wait_seconds: { type: 'integer', minimum: 0, maximum: 25 },
          },
          additionalProperties: false,
          required: ['job_id'],
        },
      },
      handler: async (args) => {
        await slop.assertEnabled();
        return slop.result(args);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_diff',
        description:
          'Diff inside a slop job. With `path`: unified diff between two revisions of that file (`from_rev`/`to_rev`, default previous vs. latest; binary files report hash changes only). With `from_run`/`to_run` (run id or sequence; default the two latest runs): findings that are new, resolved or unchanged, plus files added, removed or changed between the run snapshots. When the runs differ in mode (one is quick), the full run\'s review findings are listed under `findings.not_rechecked` instead of `resolved` (a quick run never reviews; run full again to confirm a fix) and screenshots/a11y exports, which a quick run does not snapshot, are only counted in `files.not_compared`.',
        inputSchema: {
          type: 'object',
          properties: {
            job_id: job,
            path: { type: 'string' },
            from_rev: { type: 'integer' },
            to_rev: { type: 'integer' },
            from_run: { type: 'string' },
            to_run: { type: 'string' },
          },
          additionalProperties: false,
          required: ['job_id'],
        },
      },
      handler: async (args) => {
        await slop.assertEnabled();
        return slop.diff(args);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_list',
        description: 'List the open slop jobs of a CoCo project with their expiry (24 h after the last activity).',
        inputSchema: {
          type: 'object',
          properties: { project: { type: 'string', description: 'CoCo project slug.' } },
          additionalProperties: false,
          required: ['project'],
        },
      },
      handler: async (args) => {
        await slop.assertEnabled();
        return slop.list(args);
      },
    });
    inputs.push({
      definition: {
        name: 'slop_job_close',
        description:
          'Close a slop job: permanently deletes the job, every file revision, every run result and unreferenced file bytes, and stops a running advisor review. There is no restore.',
        inputSchema: { type: 'object', properties: { job_id: job }, additionalProperties: false, required: ['job_id'] },
      },
      handler: async (args) => {
        await slop.assertEnabled();
        return slop.close(args);
      },
    });
  }
  return inputs;
}
