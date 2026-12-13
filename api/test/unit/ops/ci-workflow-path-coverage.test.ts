import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import yaml from 'js-yaml';

/**
 * CI runs a suite only when a path it depends on changed, and
 * `.github/ci-paths.json` holds those paths. The api suite is not confined to
 * `api/`: the doc-truth scans open the markdown under `docs/`, the wrapper
 * contracts parse Go sources, the invalidation coverage reads
 * `frontend/src/lib/ws/events.ts`, `runner-request-contract` reads
 * `runner/app.py` and `boot-migrations` greps `scripts/deploy.sh`. A path
 * missing from the map means the drift these suites exist to catch ships
 * unseen.
 *
 * So the map is held against the suite itself: every quoted path literal under
 * `api/test` that resolves outside `api/` has to be covered by the `api`
 * entries. The scan is deliberately literal — a path spelled in code counts,
 * even where it is only an allowlist value naming a consumer — because an extra
 * entry costs one CI job and a missing one costs the guarantee.
 *
 * The second half checks how `ci.yml` uses the map and reports its result.
 */

const ROOT = resolve(import.meta.dirname, '../../../..');
const API = resolve(ROOT, 'api');
const TESTS = resolve(API, 'test');
const PATHS = '.github/ci-paths.json';
const CI = '.github/workflows/ci.yml';
const NIGHTLY = '.github/workflows/nightly.yml';
const NIGHTLY_SCRIPT = '.github/scripts/nightly-install.sh';

/**
 * Top-level segments a path literal names without the suite depending on the
 * tree. Empty today — every segment the scan finds is something an api test
 * opens or points at. An entry belongs here only for a literal that is not a
 * repo path at all, and has to name why.
 */
const ALLOWED: Record<string, string> = {};

/**
 * A quoted literal that spells a path: `'../../../../runner/app.py'`, or the
 * root-relative `'docs/MCP.md'` these suites hand to `resolve(ROOT, …)`. A
 * bare filename is not one — `'README.md'` in a fixture names a document, not
 * a tree — and excluding `$` keeps interpolated templates out.
 */
const PATH_LITERAL = /(['"`])((?:\.{1,2}\/|[\w@.-]+\/)[\w@./-]*)\1/g;

/**
 * Comments only, so that prose about a file is never mistaken for a read; a
 * block comment keeps its newlines so the line numbers below stay true. The
 * `[^:'"`]` guard keeps a `://` inside a URL from eating its own line.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/gm, '$1');
}

/** Every `*.test.ts` under `api/test`, named from the repo root. */
function testFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.test.ts')) found.push(relative(ROOT, path).replace(/\\/g, '/'));
    }
  };
  walk(TESTS);
  return found.sort();
}

interface Reference {
  /** The repo-root-relative top-level segment, e.g. `docs`. */
  segment: string;
  /** The whole repo-root-relative path. */
  path: string;
  /** `api/test/unit/ops/x.test.ts:12 docs/MCP.md` */
  where: string;
}

/**
 * A literal written relative resolves against its own file; anything else
 * resolves against the repo root, which is how these suites spell it once they
 * hold a `ROOT`. A resolution that does not exist is not a repo path — an
 * allowlist key like `'src/routes/cli-auth/index.ts'` is api-relative prose —
 * so it drops out.
 */
function referencesOutsideApi(files: string[]): Reference[] {
  const found: Reference[] = [];
  for (const file of files) {
    const path = resolve(ROOT, file);
    stripComments(readFileSync(path, 'utf8'))
      .split('\n')
      .forEach((line, index) => {
        for (const match of line.matchAll(PATH_LITERAL)) {
          const literal = match[2];
          if (!literal) continue;
          const absolute = literal.startsWith('.') ? resolve(dirname(path), literal) : resolve(ROOT, literal);
          if (!relative(API, absolute).startsWith('..')) continue;
          const fromRoot = relative(ROOT, absolute);
          if (!fromRoot || fromRoot.startsWith('..')) continue;
          if (!existsSync(absolute)) continue;
          const segment = fromRoot.split(sep)[0];
          if (!segment) continue;
          found.push({ segment, path: fromRoot.split(sep).join('/'), where: `${file}:${index + 1} ${literal}` });
        }
      });
  }
  return found;
}

/** An entry ending in `/` covers a directory, anything else one exact file. */
function covered(entries: string[], path: string): boolean {
  return entries.some((entry) => (entry.endsWith('/') ? `${path}/`.startsWith(entry) : entry === path));
}

interface Job {
  needs?: string | string[];
  if?: string;
  uses?: string;
  steps?: { run?: string; env?: Record<string, string> }[];
}

const FILES = testFiles();
const REFERENCES = referencesOutsideApi(FILES);
const SUITES = JSON.parse(readFileSync(resolve(ROOT, PATHS), 'utf8')) as Record<string, string[]>;
const ci = yaml.load(readFileSync(resolve(ROOT, CI), 'utf8')) as {
  jobs: Record<string, Job>;
};

describe('api entries in the CI path map', () => {
  it('reads the map and the suite it guards', () => {
    // A walk, a map or a pattern that quietly matched nothing would pass
    // everything below.
    expect(FILES.length).toBeGreaterThan(100);
    expect(FILES).toContain('api/test/unit/ops/ci-workflow-path-coverage.test.ts');
    expect(covered(SUITES.api!, 'api/src/server.ts')).toBe(true);
    expect(covered(['docs/'], 'docs')).toBe(true);
    expect(covered(['docs/'], 'docs-old/x.md')).toBe(false);
    expect(covered(['docs/a.md'], 'docs/a.mdx')).toBe(false);

    const literals = (text: string): string[] =>
      [...text.matchAll(PATH_LITERAL)].map((match) => match[2] ?? '');
    expect(literals("readFileSync(resolve(ROOT, 'docs/MCP.md'))")).toEqual(['docs/MCP.md']);
    expect(literals("resolve(import.meta.dirname, '../../../../runner/app.py')")).toEqual([
      '../../../../runner/app.py',
    ]);
    // A URL, a bare filename and an interpolated template are not path reads.
    expect(literals("const issuer = 'https://auth.example.com/token';")).toEqual([]);
    expect(literals("expect(entry.name).toBe('README.md');")).toEqual([]);
    expect(literals('readFileSync(`${ROOT}/docs/MCP.md`)')).toEqual([]);
    // Prose naming a file is not a read of it.
    expect(stripComments("/**\n * `docs/MCP.md`\n */\nconst DOC = 'docs/MCP.md';\n")).toContain(
      "const DOC = 'docs/MCP.md';",
    );
    expect(stripComments('/** `caddy/Caddyfile` */\n')).not.toContain('caddy/Caddyfile');
  });

  it('finds the trees the cross-package suites are known to read', () => {
    const segments = [...new Set(REFERENCES.map((reference) => reference.segment))].sort();
    expect(segments).toEqual(
      expect.arrayContaining(['docs', 'frontend', 'public', 'runner', 'scripts', 'wrappers']),
    );
  });

  it('covers every path the api suite reads', () => {
    const uncovered = REFERENCES.filter(
      ({ segment, path }) => !(segment in ALLOWED) && !covered(SUITES.api!, path),
    );
    expect(
      [...new Set(uncovered.map(({ where, path }) => `${where} — ${path} is missing from "api" in ${PATHS}`))].sort(),
    ).toEqual([]);
  });

  it('keeps no stale allowlist entries', () => {
    const found = new Set(REFERENCES.map((reference) => reference.segment));
    expect(Object.keys(ALLOWED).filter((segment) => !found.has(segment))).toEqual([]);
  });
});

describe('every suite in the CI path map', () => {
  const names = Object.keys(SUITES);

  it.each(names)('%s lists existing paths, and ci.yml runs it exactly when selected', (name) => {
    for (const entry of SUITES[name]!) expect(existsSync(resolve(ROOT, entry)), entry).toBe(true);
    expect(ci.jobs[name]).toEqual({
      needs: 'changes',
      if: `\${{ contains(fromJSON(needs.changes.outputs.suites), '${name}') }}`,
      uses: `./.github/workflows/${name}.yml`,
    });
    const reusable = yaml.load(readFileSync(resolve(ROOT, `.github/workflows/${name}.yml`), 'utf8')) as {
      on: Record<string, unknown>;
    };
    // A trigger of its own would be a second, unaggregated run.
    expect(Object.keys(reusable.on)).toEqual(['workflow_call']);
  });

  it('has no reusable workflow that the map forgot', () => {
    const called = Object.entries(ci.jobs).filter(([, job]) => job.uses).map(([name]) => name);
    expect(called.sort()).toEqual([...names].sort());
    expect(readdirSync(resolve(ROOT, '.github/workflows')).sort()).toEqual(
      [...names.map((name) => `${name}.yml`), 'ci.yml', 'nightly.yml', 'release.yml'].sort(),
    );
  });

  // The one workflow besides ci.yml and release.yml with triggers of its own:
  // it installs main on a fresh machine every night. It must stay off pushes
  // and pull requests, where it would be a second, unaggregated result, and it
  // must need no secret, so that any fork can run it.
  it('runs the nightly install on a schedule only, without secrets', () => {
    const text = readFileSync(resolve(ROOT, NIGHTLY), 'utf8');
    const nightly = yaml.load(text) as {
      on: Record<string, unknown>;
      permissions: Record<string, string>;
      jobs: Record<string, { steps: { run?: string }[] }>;
    };
    expect(Object.keys(nightly.on).sort()).toEqual(['schedule', 'workflow_dispatch']);
    expect(nightly.permissions).toEqual({ contents: 'read' });
    expect(text).not.toMatch(/secrets\./);
    const runs = Object.values(nightly.jobs).flatMap((job) => job.steps.map((step) => step.run ?? ''));
    for (const phase of ['server', 'host', 'update']) {
      expect(runs).toContain(`${NIGHTLY_SCRIPT} ${phase}`);
    }
    expect(existsSync(resolve(ROOT, NIGHTLY_SCRIPT))).toBe(true);
  });

  it('is judged by all-green', () => {
    const job = ci.jobs['all-green']!;
    expect([...(job.needs as string[])].sort()).toEqual(['changes', ...names].sort());
    expect(job.if).toBe('${{ always() }}');
    const script = job.steps![0]!.run!;
    const verdict = (results: Record<string, string>, selected: string[] | null) => {
      const needs = Object.fromEntries(
        ['changes', ...names].map((name) => [name, {
          result: results[name] ?? (name === 'changes' || selected?.includes(name) ? 'success' : 'skipped'),
          outputs: name === 'changes' && selected ? { suites: JSON.stringify(selected) } : {},
        }]),
      );
      return spawnSync('bash', ['-e', '-c', script], { env: { ...process.env, NEEDS: JSON.stringify(needs) } }).status;
    };
    expect(verdict({}, names)).toBe(0);
    expect(verdict({}, [])).toBe(0);
    expect(verdict({}, ['runner'])).toBe(0);
    expect(verdict({ runner: 'failure' }, ['runner'])).not.toBe(0);
    expect(verdict({ runner: 'cancelled' }, ['runner'])).not.toBe(0);
    expect(verdict({ runner: 'skipped' }, ['runner'])).not.toBe(0);
    expect(verdict({ changes: 'failure' }, null)).not.toBe(0);
  });
});

describe('changed-suites.py', () => {
  const select = (...files: string[]) => {
    const r = spawnSync('python3', ['-c', `import importlib.util, json, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('changed', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
print(json.dumps(m.select(sys.argv[2:])))`, resolve(ROOT, 'scripts/changed-suites.py'), ...files], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout) as string[];
  };

  it('selects the suites that depend on a changed path', () => {
    expect(select('mobile/android/app/New.kt')).toEqual(['android']);
    expect(select('docs/auth-runner.md')).toEqual(['api', 'images', 'runner']);
    expect(select('docs/auth-runner.md.orig')).toEqual(['api', 'images']);
    expect(select('LICENSE')).toEqual([]);
    expect(select('.github/workflows/android.yml')).toEqual(['api', 'android']);
  });

  it('selects everything when the selection itself changed', () => {
    for (const file of [PATHS, CI, 'scripts/changed-suites.py']) expect(select(file)).toEqual(Object.keys(SUITES));
  });
});

/** A disposable repository with a bare `origin`. */
function withRepo(run: (repo: string, remote: string, git: (cwd: string, ...args: string[]) => string, env: NodeJS.ProcessEnv) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-workflow-'));
  try {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
    const repo = join(dir, 'repo');
    const remote = join(dir, 'remote.git');
    const git = (cwd: string, ...args: string[]) => {
      const r = spawnSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    git(dir, 'init', '--bare', '-b', 'main', remote);
    git(dir, 'init', '-b', 'main', repo);
    git(repo, 'remote', 'add', 'origin', remote);
    run(repo, remote, git, env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the changes job', () => {
  it('compares main with the last green commit and a pull request with its base', () => {
    withRepo((repo, _remote, git, env) => {
      const script = ci.jobs.changes!.steps!.find((step) => step.run)!.run!;
      for (const path of [PATHS, 'scripts/changed-suites.py']) cpSync(resolve(ROOT, path), join(repo, path));
      const commit = (path: string) => {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), 'x');
        git(repo, 'add', '.');
        git(repo, 'commit', '-m', path);
      };
      const suites = (event: string) => {
        const output = join(repo, '..', 'output');
        writeFileSync(output, '');
        const r = spawnSync('bash', ['-e', '-c', script], { cwd: repo, env: { ...env, EVENT: event, GITHUB_OUTPUT: output }, encoding: 'utf8' });
        expect(r.status, r.stderr).toBe(0);
        return JSON.parse(readFileSync(output, 'utf8').replace(/^suites=/, '')) as string[];
      };
      const all = Object.keys(SUITES);

      commit('LICENSE');
      expect(suites('push')).toEqual(all); // no stable yet
      git(repo, 'update-ref', 'refs/remotes/origin/stable', 'HEAD');
      expect(suites('push')).toEqual(all); // a re-run of a green commit

      commit('mobile/android/New.kt');
      expect(suites('push')).toEqual(['android']);
      // android was red; this push alone would select only the plasmoid, pass,
      // and promote the broken commit along with it.
      commit('plasmoid/new.md');
      expect(suites('push')).toEqual(['plasmoid', 'android']);
      expect(suites('workflow_dispatch')).toEqual(all);

      git(repo, 'checkout', '-b', 'feature');
      commit('website/new.html');
      git(repo, 'checkout', 'main');
      commit('mobile/android/Other.kt');
      git(repo, 'merge', '--no-ff', '-m', 'pull request', 'feature');
      expect(suites('pull_request')).toEqual(['website']);

      git(repo, 'commit', '--allow-empty', '-m', 'nothing');
      git(repo, 'update-ref', 'refs/remotes/origin/stable', 'HEAD^');
      expect(suites('push')).toEqual([]);
    });
  });
});

describe('promote-stable.sh', () => {
  it('moves stable forward only', () => {
    withRepo((repo, remote, git, env) => {
      const commit = (message: string) => {
        git(repo, 'commit', '--allow-empty', '-m', message);
        return git(repo, 'rev-parse', 'HEAD');
      };
      const promote = (sha: string) =>
        spawnSync('bash', [resolve(ROOT, 'scripts/promote-stable.sh'), sha], { cwd: repo, env, encoding: 'utf8' });
      const stable = () => git(remote, 'rev-parse', 'stable');

      const [first, second] = [commit('first'), commit('second')];
      expect(promote(first).status).toBe(0);
      expect(stable()).toBe(first);
      expect(promote(second).status).toBe(0);
      expect(stable()).toBe(second);
      // An older run that finishes late.
      expect(promote(first).status).toBe(0);
      expect(stable()).toBe(second);
      git(repo, 'checkout', '-b', 'other', first);
      expect(promote(commit('diverged')).status).not.toBe(0);
      expect(stable()).toBe(second);
    });
  });
});

describe('release-notes.py', () => {
  it('lists what the changelog gained since the previous tag', () => {
    withRepo((repo, _remote, git) => {
      cpSync(resolve(ROOT, 'scripts/release-notes.py'), join(repo, 'scripts/release-notes.py'));
      const write = (text: string) => {
        writeFileSync(join(repo, 'CHANGELOG.md'), text);
        git(repo, 'add', '.');
        git(repo, 'commit', '-m', 'changelog');
      };
      write('# 2026-01-01\n\n- Old.\n');
      git(repo, 'tag', 'v1');
      write('# 2026-01-02\n\n- Newest.\n\n# 2026-01-01\n\n- Same day, after the tag.\n- Old.\n');
      const r = spawnSync('python3', [join(repo, 'scripts/release-notes.py'), 'v1', 'v2'], { encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('## 2026-01-02\n\n- Newest.\n\n## 2026-01-01\n\n- Same day, after the tag.');
      expect(r.stdout).not.toContain('- Old.');
      expect(r.stdout).toContain('/compare/v1...v2');
    });
  });
});
