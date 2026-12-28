import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, statSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');

/**
 * Rules that must hold for every image this repository builds.
 *
 * Each one is a defect that shipped: `npm install` in the image re-resolved
 * semver ranges so two builds of one commit produced different trees; the
 * runtime stage ran as root under a read-only filesystem that hid the fact;
 * and `FROM node:22-alpine` meant "whatever that tag pointed at this morning".
 */
const DOCKERFILES = ['Dockerfile', 'api/Dockerfile', 'runner/Dockerfile'] as const;
/** Every service image: a Dockerfile in the root or in a top-level directory. */
const IMAGE_DOCKERFILES = ['.', ...readdirSync(REPO_ROOT)]
  .map((directory) => join(directory, 'Dockerfile'))
  .filter((rel) => existsSync(resolve(REPO_ROOT, rel)))
  .sort();
const NODE_DOCKERFILES = ['Dockerfile', 'api/Dockerfile'] as const;

describe('runtime artifacts from restricted checkouts', () => {
  it.each(NODE_DOCKERFILES)('%s makes mode-0600 migrations/assets readable without granting write access', (rel) => {
    const lines = instructions(read(rel));
    const user = lines.findLastIndex((line) => /^USER /.test(line));
    const normalize = lines.findIndex((line) => line.startsWith('RUN chmod -R a+rX '));
    expect(normalize).toBeGreaterThan(lines.findLastIndex((line) => /^COPY /.test(line)));
    expect(normalize).toBeLessThan(user);
    const directory = mkdtempSync(resolve(tmpdir(), 'cxx-artifact-modes-'));
    try {
      const args = lines[normalize]!.slice('RUN '.length).split(' ');
      const paths = args.slice(3).map((path) => resolve(directory, path.slice(1)));
      for (const path of paths) {
        mkdirSync(path, { recursive: true });
        chmodSync(path, 0o700);
        writeFileSync(resolve(path, 'artifact.sql'), 'SELECT 1;', { mode: 0o600 });
      }
      execFileSync(args[0]!, [...args.slice(1, 3), ...paths]);
      for (const path of paths) {
        expect(statSync(path).mode & 0o777).toBe(0o755);
        expect(statSync(resolve(path, 'artifact.sql')).mode & 0o777).toBe(0o644);
        expect(readFileSync(resolve(path, 'artifact.sql'), 'utf8')).toBe('SELECT 1;');
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});

function read(rel: string): string {
  return readFileSync(resolve(REPO_ROOT, rel), 'utf8');
}

function instructions(text: string): string[] {
  // Fold `\`-continued shell lines into one, drop comments and blanks.
  return text
    .replace(/\\\r?\n/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

function buildArgs(text: string): Record<string, string | undefined> {
  const args: Record<string, string | undefined> = {};
  for (const line of instructions(text)) {
    const match = /^ARG\s+([A-Za-z_]\w*)(?:=(.*))?$/.exec(line);
    if (match?.[1]) args[match[1]] = match[2];
  }
  return args;
}

function fromImages(text: string): string[] {
  const args = buildArgs(text);
  return instructions(text)
    .map((line) => /^FROM\s+(\S+)/.exec(line)?.[1])
    .filter((image): image is string => image !== undefined)
    .map((image) => {
      const arg = /^\$\{([A-Za-z_]\w*)\}$/.exec(image)?.[1];
      return arg ? (args[arg] ?? image) : image;
    });
}

describe('every image is built from a pinned base', () => {
  it('finds the service images', () => {
    expect(IMAGE_DOCKERFILES).toEqual(expect.arrayContaining([...DOCKERFILES]));
    expect(IMAGE_DOCKERFILES.length).toBeGreaterThan(DOCKERFILES.length);
  });

  it.each(IMAGE_DOCKERFILES)('%s pins each FROM by digest', (rel) => {
    const images = fromImages(read(rel));
    expect(images.length).toBeGreaterThan(0);
    const unpinned = images.filter((image) => !image.includes('@sha256:') && !isStageName(image));
    expect(unpinned, `${rel} has unpinned base images`).toEqual([]);
  });

  it('pins the same Node base everywhere it is used', () => {
    const pins = new Set(
      NODE_DOCKERFILES.flatMap((rel) =>
        fromImages(read(rel)).filter((image) => image.includes('node:')),
      ),
    );
    expect(pins.size, `Node base drifted between Dockerfiles: ${[...pins].join(' vs ')}`).toBe(1);
  });
});

/** Later stages are referenced by name, not by image reference. */
function isStageName(image: string): boolean {
  return !image.includes(':') && !image.includes('/');
}

describe('node images install deterministically', () => {
  it.each(NODE_DOCKERFILES)('%s never runs npm install', (rel) => {
    const offenders = instructions(read(rel)).filter((line) =>
      /\bnpm\s+install\b/.test(line) && !/\bnpm\s+install\s+-g\b/.test(line),
    );
    expect(offenders, `${rel} must use npm ci so the lockfile decides the tree`).toEqual([]);
  });

  it.each(NODE_DOCKERFILES)('%s copies a lockfile before installing', (rel) => {
    const lines = instructions(read(rel));
    const firstInstall = lines.findIndex((line) => /\bnpm\s+ci\b/.test(line));
    expect(firstInstall, `${rel} runs no npm ci at all`).toBeGreaterThan(-1);
    const copiedLockBefore = lines
      .slice(0, firstInstall)
      .some((line) => /^COPY\b/.test(line) && /package-lock\.json/.test(line));
    expect(copiedLockBefore, `${rel} installs before any package-lock.json is present`).toBe(true);
  });

  it.each(NODE_DOCKERFILES)('%s copies the lockfile without a wildcard', (rel) => {
    // `package-lock.json*` silently tolerates the file being absent, which is
    // exactly the case `npm ci` exists to refuse.
    const optional = instructions(read(rel)).filter((line) =>
      /^COPY\b/.test(line) && /package-lock\.json\*/.test(line),
    );
    expect(optional, `${rel} makes the lockfile optional`).toEqual([]);
  });

  it.each(NODE_DOCKERFILES)('%s installs production dependencies with --omit=dev', (rel) => {
    const text = read(rel);
    expect(text).toMatch(/npm ci --omit=dev/);
  });
});

describe('the console is built inside the image', () => {
  const runtime = (): string[] => {
    const lines = instructions(read('Dockerfile'));
    return lines.slice(lines.findLastIndex((line) => /^FROM /.test(line)));
  };
  const stage = (name: string): string[] => {
    const lines = instructions(read('Dockerfile'));
    const start = lines.findIndex((line) => new RegExp(`^FROM .* AS ${name}$`).test(line));
    expect(start, `no ${name} stage`).toBeGreaterThan(-1);
    const end = lines.findIndex((line, index) => index > start && /^FROM /.test(line));
    return lines.slice(start, end === -1 ? undefined : end);
  };
  /** What copy-build.mjs leaves alone; everything else in public/admin is generated. */
  const preserved = (): string[] => {
    const list = /const PRESERVED = new Set\(\[([^\]]*)\]\)/.exec(read('frontend/scripts/copy-build.mjs'))?.[1];
    return [...(list ?? '').matchAll(/"([^"]+)"/g)].map((match) => match[1]!).sort();
  };

  it('serves the output of the frontend stage next to the tracked files', () => {
    expect(stage('frontend-build').some((line) => /^RUN npm run build\b/.test(line))).toBe(true);
    expect(runtime()).toContain('COPY --from=frontend-build --chown=root:root /app/public/admin /app/public/admin');
    expect(runtime()).toContain('COPY --chown=root:root public /app/public');
  });

  it('builds the console and typechecks the api one after the other', () => {
    // Together they need about 4 GB of memory, which small hosts do not have.
    const build = stage('build');
    const wait = build.findIndex((line) => line.startsWith('COPY --from=frontend-build '));
    expect(wait).toBeGreaterThan(-1);
    expect(wait).toBeLessThan(build.findIndex((line) => /npm run typecheck/.test(line)));
  });

  it('keeps the manual out of the frontend stage', () => {
    expect(stage('frontend-build').filter((line) => /^COPY .*public/.test(line))).toEqual([]);
  });

  it.each(['.gitignore', '.dockerignore'])('%s ignores everything but the preserved files', (rel) => {
    const rules = read(rel).split(/\r?\n/).map((line) => line.trim().replace(/^(!?)\//, '$1').replace(/\/$/, ''));
    expect(preserved().length).toBeGreaterThan(0);
    expect(rules).toContain('public/admin/*');
    expect(rules.filter((line) => line.startsWith('!public/')).sort())
      .toEqual(preserved().map((name) => `!public/admin/${name}`));
  });
});

describe('a rebuild reuses the expensive layers', () => {
  it.each(NODE_DOCKERFILES)('%s declares the commit after every install and typecheck', (rel) => {
    // A build argument invalidates each RUN below it, and the commit is new on every deploy.
    const lines = instructions(read(rel));
    const build = lines.slice(lines.findIndex((line) => / AS build$/.test(line)));
    const declared = build.findIndex((line) => line.startsWith('ARG ORCHESTRATOR_BUILD_COMMIT'));
    expect(declared).toBeGreaterThan(build.findIndex((line) => /npm ci/.test(line)));
    expect(declared).toBeGreaterThan(build.findIndex((line) => /npm run typecheck/.test(line)));
    expect(build.findIndex((line) => line.startsWith('COPY docs '))).toBeGreaterThan(build.findIndex((line) => /npm run typecheck/.test(line)));
  });
});

/**
 * chat-sandbox keeps root for its supervisor, with six capabilities and nothing else
 * (container-confinement.test.ts): only root can give every program a user of its own.
 * The programs themselves run without any right, which selftest.py proves in the image.
 */
const ROOT_SUPERVISOR = 'chat-sandbox/Dockerfile';

describe('images drop root', () => {
  it('has one image whose supervisor stays root, and that one starts every job as another user', () => {
    expect(IMAGE_DOCKERFILES).toContain(ROOT_SUPERVISOR);
    expect(instructions(read(ROOT_SUPERVISOR)).filter((line) => /^USER\s+/.test(line))).toEqual([]);
    const supervisor = read('chat-sandbox/supervisor.py');
    expect(supervisor.match(/subprocess\.(run|Popen)\(/g)).toHaveLength(2);
    expect(supervisor.match(/user=(self\.)?uid, group=(self\.)?uid,\s+extra_groups=\[\]/g)).toHaveLength(2);
  });

  it.each(IMAGE_DOCKERFILES.filter((rel) => rel !== ROOT_SUPERVISOR))('%s ends as an unprivileged user', (rel) => {
    const users = instructions(read(rel))
      .filter((line) => /^USER\s+/.test(line))
      .map((line) => line.replace(/^USER\s+/, '').trim());
    expect(users.length, `${rel} never drops root`).toBeGreaterThan(0);
    const last = users[users.length - 1];
    expect(last).not.toBe('root');
    expect(last).not.toBe('0');
  });

  it.each(NODE_DOCKERFILES)('%s runs as a fixed uid:gid', (rel) => {
    const users = instructions(read(rel))
      .filter((line) => /^USER\s+/.test(line))
      .map((line) => line.replace(/^USER\s+/, '').trim());
    expect(users[users.length - 1]).toMatch(/^\d+:\d+$/);
  });
});

describe('CI pins the actions it runs', () => {
  const workflowDir = resolve(REPO_ROOT, '.github/workflows');
  const workflows = readdirSync(workflowDir).filter((name) => name.endsWith('.yml'));

  it('has workflows to check', () => {
    expect(workflows.length).toBeGreaterThan(0);
  });

  it.each(workflows)('%s pins every third-party action to a full commit SHA', (name) => {
    const uses = readFileSync(resolve(workflowDir, name), 'utf8')
      .split(/\r?\n/)
      .map((line) => /^\s*-?\s*uses:\s*(\S+)/.exec(line)?.[1])
      .filter((ref): ref is string => ref !== undefined)
      // A local composite action (`./.github/actions/x`) has no ref to pin.
      .filter((ref) => !ref.startsWith('./'));
    expect(uses.length).toBeGreaterThan(0);
    const floating = uses.filter((ref) => !/@[0-9a-f]{40}$/.test(ref));
    expect(
      floating,
      `a tag can be moved onto different code after review: ${floating.join(', ')}`,
    ).toEqual([]);
  });
});

describe('the base-image pins have a maintained update path', () => {
  const script = 'scripts/update-base-images.sh';

  it('ships the refresh script the Dockerfiles point at', () => {
    expect(existsSync(resolve(REPO_ROOT, script))).toBe(true);
  });

  it.each(IMAGE_DOCKERFILES)('repins every base image argument of %s', (rel) => {
    const text = read(script);
    const pins = Object.entries(buildArgs(read(rel))).filter(([, value]) => value?.includes('@sha256:'));
    expect(pins.length, `${rel} declares no pinned base image argument`).toBeGreaterThan(0);
    for (const [name, value] of pins) {
      const image = value!.split('@')[0]!;
      expect(text, `${script} does not update ${name} in ${rel}`).toContain(`repin_image ${rel} ${name} "${image}" `);
    }
  });
});
