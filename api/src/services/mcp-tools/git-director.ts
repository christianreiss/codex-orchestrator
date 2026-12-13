import { ServiceUnavailableError } from '../../http/errors.js';
import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

/**
 * Mirrors `secretCapabilities`: an agent must be able to tell "the Director is
 * off" from "the Director is on and nobody has registered yet" without guessing
 * from an empty list.
 */
function gitDirectorCapabilities(enabled: boolean): Record<string, boolean> {
  return {
    register: enabled,
    list: enabled,
    join: enabled,
    merge_request: enabled,
    merge_status: enabled,
    release: enabled,
    enforce_merges: false,
  };
}

/** Git Director: `git_*`. */
export function gitDirectorTools(deps: Pick<ToolDeps, 'gitDirector'>): RegistrationInput[] {
  const inputs: RegistrationInput[] = [];
  // Git Director — clone/worktree registry and the advisory merge arbiter.
  // Optional like `secrets`: absent means the git_* tools are neither listed nor
  // callable. The runtime switch is separate — `git_director_enabled` gates what
  // the service will serve, this only decides whether the tools exist at all.
  if (deps.gitDirector) {
    const director = deps.gitDirector;
    const directorStatus = async (): Promise<Record<string, unknown>> => {
      const enabled = await director.getEnabled();
      return {
        status: enabled ? 'available' : 'disabled',
        capabilities: gitDirectorCapabilities(enabled),
      };
    };
    const requireEnabled = async (): Promise<void> => {
      if (!(await director.getEnabled())) {
        throw new ServiceUnavailableError(
          'The Git Director is not enabled for this fleet. An operator turns it on in the console under Git Director.',
          'git_director_disabled',
        );
      }
    };

    inputs.push({
      definition: {
        name: 'git_register',
        description:
          'Announce that you are working in a git worktree, BEFORE you start changing files. Gather the facts with `git rev-parse --path-format=absolute --show-toplevel --git-common-dir`, `git branch --show-current` and `git rev-parse HEAD` and `git remote get-url origin`, then pass them here. Every linked worktree of one clone registers against the same clone, so this is how you find out who else is already in your checkout — the reply lists them. Call again from the owning session to refresh its registration. A live registration held by another session keeps exclusion. Native registrations follow the authenticated connection. The Director never reads your worktree: the branch and head_sha you pass are stored as a reported snapshot (listed with head_observed_at), so refresh them with git_list(worktree_path, head_sha, branch) after you commit or switch. For a linked worktree of the bound clone, pass its actual clone_dir and task branch and first claim the exact worktree path (a kind path resource; a git resource\'s path field does not count) and that branch (kind git with common_dir and branch). Registration leaves the parent binding in place. A separate repository nested inside the bound checkout, such as a submodule, registers directly with its own clone_dir. For any other checkout, use agent_context_update first. A remote_url naming a different repository than the one recorded for a clone that has live registrations is refused (git_director_remote_mismatch), so a typo cannot re-home the clone.',
        inputSchema: {
          type: 'object',
          properties: {
            worktree_path: { type: 'string', description: 'Absolute checkout root: `git rev-parse --path-format=absolute --show-toplevel`.' },
            clone_dir: {
              type: 'string',
              description:
                'Absolute `git rev-parse --path-format=absolute --git-common-dir` (usually <toplevel>/.git), NOT the toplevel. Merge guards match resource claims on this value: a git claim\'s common_dir must equal it.',
            },
            repo_root: { type: 'string' },
            remote_url: { type: 'string', description: 'Output of `git remote get-url origin`.' },
            branch: { type: 'string' },
            head_sha: { type: 'string' },
            username: { type: 'string' },
            engine: { type: 'string' },
          },
          required: ['worktree_path'],
        },
      },
      handler: async (args, host, engine) => {
        await requireEnabled();
        return await director.register({ ...args, engine: engine ?? args['engine'] }, host);
      },
    });

    inputs.push({
      definition: {
        name: 'git_list',
        description:
          'See registered worktrees and merge coordination, not an agent count: one path has one registration. Before edits, also call agent_list(scope="checkout", online=true); isolate in a task worktree when another session occupies that checkout or coverage is unknown, then commit and merge back under a lease. Host-scoped by default — the clones on this machine, the worktrees registered in each, what each agent said it is doing, and any live merge lease or queue. Pass scope "clone" with a worktree_path to narrow to one checkout, or scope "fleet" to see every host. Always pass your own worktree_path once you have registered, at any scope: it tells the Director you are still here, so polling this while you work keeps your registration alive instead of letting it expire out from under you. Call this before creating a worktree or picking up work, so you find out about a peer in the same clone before you collide with them rather than after. The `stale` list on each clone is agents that were reclaimed — a session the fleet saw end, or one that went quiet — so a worktree missing from `worktrees` but present there was abandoned rather than never used. Each worktree\'s `branch` and `head_sha` are what its agent last reported, never a live read (the Director has no access to any worktree), and `head_observed_at` says when that HEAD was reported; a heartbeat alone advances `heartbeat_at` but not the HEAD. From an authenticated native session each worktree also carries `owned_by_you`: true marks your own registration (a native child sees its parent\'s as its own), false a peer\'s. Check live state with `git rev-parse HEAD`, and pass your current `head_sha` (and `branch`) together with your registered worktree_path to update the recorded snapshot. The default reply is a compact summary page (default 20 clones, your own checkout first when worktree_path is registered): per clone the registered worktrees with task clipped, live leases without reason/overlap, and `worktree_count`/`lease_count`/`stale_count`. When `truncated` is true, call again with `offset` = `next_offset`. Pass detail "full" for the complete entries (declared paths, lease reasons and overlap, stale rows); scope "clone" returns full entries by default. On a busy host, narrow the page to your repository with remote_url (any spelling of `git remote get-url origin`; matches every clone of that repository in the scope) and/or clone_dir (your `--git-common-dir`); both work before you register. Clones with no active or uncertain registration, no live lease and no registration retired in the last 24 hours are omitted (counted in `idle_omitted`); pass include_idle true to list them. Clones dormant past the archive window (default 14 days: nobody registered, no open merge request, no activity) are archived and hidden even from include_idle (counted in `archived_omitted`); pass include_archived true to list them. Archiving deletes nothing, and git_register on an archived clone revives the same clone (`clone_unarchived: true`). An uncertain registration whose owner stays offline for 5 minutes, or whose session ended, is abandoned automatically and frees its path.',
        inputSchema: {
          type: 'object',
          properties: {
            scope: { type: 'string', enum: ['host', 'clone', 'fleet'] },
            remote_url: { type: 'string', description: 'Only clones of this repository (normalized: ssh/https spellings match).' },
            clone_dir: { type: 'string', description: 'Only the clone with this absolute git common dir.' },
            worktree_path: { type: 'string' },
            head_sha: { type: 'string' },
            branch: { type: 'string' },
            detail: { type: 'string', enum: ['summary', 'full'] },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
            offset: { type: 'integer', minimum: 0 },
            include_idle: { type: 'boolean', description: 'Also list clones nobody is registered in (history only).' },
            include_archived: { type: 'boolean', description: 'Also list archived clones (dormant for 14+ days; entries carry archived_at).' },
          },
        },
      },
      handler: async (args, host) => {
        const state = await directorStatus();
        if (state['status'] === 'disabled') return { ...state, clones: [], count: 0 };
        return { ...state, ...(await director.list(args, host)) };
      },
    });

    inputs.push({
      definition: {
        name: 'git_join',
        description:
          'Declare what you are about to do in a worktree you have already registered: the task, the branch you intend to merge into, and the paths you expect to write. Registration is where you are; this is what you plan to change. The paths matter — they are what lets the Director tell a later requester exactly which files you are both touching instead of just making them wait. Called by the owning session on a registration that went uncertain (orchestrator restart or dropped connection), it restores it and reports restored_registration with the previous status. peer_overlap names live peers whose declared paths overlap yours; stale_peer_overlap names uncertain registrations whose owner is not attached (for example right after an orchestrator restart) — possibly stale, advisory only. own_overlap names other registrations of your own session whose declarations overlap; they are not peers.',
        inputSchema: {
          type: 'object',
          properties: {
            worktree_path: { type: 'string' },
            task: { type: 'string' },
            target_branch: { type: 'string' },
            paths: { type: 'array', items: { type: 'string' } },
          },
          required: ['worktree_path'],
        },
      },
      handler: async (args, host) => {
        await requireEnabled();
        return await director.join(args, host);
      },
    });

    inputs.push({
      definition: {
        name: 'git_merge_request',
        description:
          'Ask permission to merge into a shared branch, and honor the answer. Pass changed_paths from `git diff --name-only base...head` — without it the Director can only tell you to wait, with it the answer names the files you and the holder both touch. Verdicts are "allow" (you hold the lease; call git_release when done), "wait" (retry with git_merge_status; the reason names who holds it and why) or "deny". client_request_id must be a value you generate once per real request and reuse on any retry, so a retried call returns the original verdict instead of queueing you twice.',
        inputSchema: {
          type: 'object',
          properties: {
            worktree_path: { type: 'string' },
            target_branch: { type: 'string' },
            client_request_id: { type: 'string' },
            base_sha: { type: 'string' },
            head_sha: { type: 'string' },
            changed_paths: { type: 'array', items: { type: 'string' } },
          },
          required: ['worktree_path', 'target_branch', 'client_request_id'],
        },
      },
      handler: async (args, host) => {
        await requireEnabled();
        return await director.requestMerge(args, host);
      },
    });

    inputs.push({
      definition: {
        name: 'git_merge_status',
        description:
          'Poll a waiting request or inspect a merge grant. Current owner-mode grants expire after 15 minutes and status does not extend them; an expired grant requires a new request. Waiting requests retain their request_id and are re-evaluated when relevant state changes. Legacy timed deployments may renew an unexpired grant.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { request_id: { type: 'string' } },
          required: ['request_id'],
        },
      },
      handler: async (args, host) => {
        await requireEnabled();
        return await director.mergeStatus(args, host);
      },
    });

    inputs.push({
      definition: {
        name: 'git_release',
        description:
          'Give back a merge lease as soon as the merge is done or abandoned, so whoever is waiting can proceed — a lease you forget about blocks the branch until its TTL runs out. Pass request_id to release one request, or worktree_path to drop everything outstanding for that worktree. Optionally report outcome merged|aborted|unknown; a reported outcome requires request_id plus matching worktree_path and merged requires a prior grant plus target_head_sha (40-64 lowercase hex, the full `git rev-parse` output; a short hash padded with zeros is refused). This is an agent report, never server-verified merge proof. To correct a completed merged report, pass a stable correction_id UUID and correction_reason with the replacement target_head_sha; this appends an audit record, preserves the original report and never reactivates the lease. Do not combine correction with deregister. Add deregister:true when you are finished in that directory entirely, and do that rather than simply stopping: the Director will eventually reclaim an abandoned registration, but until it does your peers are queued behind an agent that is never coming back.',
        inputSchema: {
          type: 'object',
          properties: {
            request_id: { type: 'string' },
            worktree_path: { type: 'string' },
            deregister: { type: 'boolean' },
            outcome: { type: 'string', enum: ['merged', 'aborted', 'unknown'] },
            target_head_sha: { type: 'string' },
            correction_id: { type: 'string', format: 'uuid' },
            correction_reason: { type: 'string' },
          },
        },
      },
      handler: async (args, host) => {
        await requireEnabled();
        return await director.release(args, host);
      },
    });
  }
  return inputs;
}
