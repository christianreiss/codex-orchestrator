import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * CI runs a suite only when a path it depends on changed, and
 * `.github/ci-paths.json` holds those paths. The frontend suite is not confined
 * to `frontend/`: `auth/capability-parity.test.ts` reads the capability
 * vocabulary out of the api to pin the SPA's copy against it. A path missing
 * from the map means such a drift ships unseen.
 *
 * So the map is held against the suite itself: every quoted path literal under
 * `frontend/src` that resolves outside `frontend/` has to be covered by the
 * `frontend` entries. The scan is deliberately literal — a path spelled in code
 * counts — because an extra entry costs one CI job and a missing one costs the
 * guarantee the test was written for.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const FRONTEND = resolve(ROOT, "frontend");
const SRC = resolve(FRONTEND, "src");
const PATHS = ".github/ci-paths.json";

/** The cross-package read this guard was written for, named from the root. */
const PARITY_TEST = "frontend/src/lib/auth/capability-parity.test.ts";

/**
 * Top-level segments a path literal names without the suite depending on the
 * tree. Empty today — the one segment the scan finds is a file a frontend test
 * opens. An entry belongs here only for a literal that is not a repo path at
 * all, and has to name why.
 */
const ALLOWED: Record<string, string> = {};

/**
 * A quoted literal that spells a path: `"../../../../api/src/security/capabilities.ts"`,
 * or a root-relative `"docs/MCP.md"`. A bare filename is not one, an endpoint
 * is not one either — every route in this suite starts with `/` — and
 * excluding `$` keeps interpolated templates out.
 */
const PATH_LITERAL = /(['"`])((?:\.{1,2}\/|[\w@.-]+\/)[\w@./-]*)\1/g;

/**
 * Comments only, so that prose about a file is never mistaken for a read; a
 * block comment keeps its newlines so the line numbers below stay true. The
 * `[^:'"`]` guard keeps a `://` inside a URL from eating its own line.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/gm, "$1");
}

/** Every `*.test.ts` under `frontend/src`, named from the repo root. */
function testFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".test.ts")) found.push(relative(ROOT, path).replace(/\\/g, "/"));
    }
  };
  walk(SRC);
  return found.sort();
}

interface Reference {
  /** The repo-root-relative top-level segment, e.g. `api`. */
  segment: string;
  /** The whole repo-root-relative path. */
  path: string;
  /** `frontend/src/lib/auth/capability-parity.test.ts:30 ../../../../api/src/security/capabilities.ts` */
  where: string;
}

/**
 * A literal written relative resolves against its own file; anything else
 * resolves against the repo root. A resolution that does not exist is not a
 * repo path — `"application/json"` is a media type, `"@tanstack/svelte-query"`
 * a package the mocks name — so it drops out.
 */
function referencesOutsideFrontend(files: string[]): Reference[] {
  const found: Reference[] = [];
  for (const file of files) {
    const path = resolve(ROOT, file);
    stripComments(readFileSync(path, "utf8"))
      .split("\n")
      .forEach((line, index) => {
        for (const match of line.matchAll(PATH_LITERAL)) {
          const literal = match[2];
          if (!literal) continue;
          const absolute = literal.startsWith(".")
            ? resolve(dirname(path), literal)
            : resolve(ROOT, literal);
          if (!relative(FRONTEND, absolute).startsWith("..")) continue;
          const fromRoot = relative(ROOT, absolute);
          if (!fromRoot || fromRoot.startsWith("..")) continue;
          if (!existsSync(absolute)) continue;
          const segment = fromRoot.split(sep)[0];
          if (!segment) continue;
          found.push({ segment, path: fromRoot.split(sep).join("/"), where: `${file}:${index + 1} ${literal}` });
        }
      });
  }
  return found;
}

/** An entry ending in `/` covers a directory, anything else one exact file. */
function covered(entries: string[], path: string): boolean {
  return entries.some((entry) => (entry.endsWith("/") ? `${path}/`.startsWith(entry) : entry === path));
}

const FILES = testFiles();
const REFERENCES = referencesOutsideFrontend(FILES);
const ENTRIES = (JSON.parse(readFileSync(resolve(ROOT, PATHS), "utf8")) as Record<string, string[]>).frontend ?? [];

describe("frontend entries in the CI path map", () => {
  it("reads the map and the suite it guards", () => {
    // A walk, a map or a pattern that quietly matched nothing would pass
    // everything below.
    assert.ok(FILES.length > 20, `only ${FILES.length} test files found under ${SRC}`);
    assert.ok(FILES.includes("frontend/src/lib/ci-workflow-paths.test.ts"), FILES.join(" "));
    assert.ok(covered(ENTRIES, "frontend/src/app.html"), `no frontend/ entry in ${PATHS}`);
    assert.ok(!covered(["api/"], "api-old"));

    const literals = (text: string): string[] =>
      [...text.matchAll(PATH_LITERAL)].map((match) => match[2] ?? "");
    assert.deepEqual(literals('resolve(HERE, "../../../../api/src/security/capabilities.ts")'), [
      "../../../../api/src/security/capabilities.ts",
    ]);
    assert.deepEqual(literals('readFileSync(resolve(ROOT, "api/src/server.ts"))'), [
      "api/src/server.ts",
    ]);
    // A URL, an endpoint, a bare filename and an interpolated template are not
    // path reads.
    assert.deepEqual(literals('const issuer = "https://auth.example.com/token";'), []);
    assert.deepEqual(literals('assert.equal(request.url, "/admin/api/hosts");'), []);
    assert.deepEqual(literals('assert.equal(entry.name, "README.md");'), []);
    assert.deepEqual(literals("readFileSync(`${ROOT}/api/src/server.ts`)"), []);
    // Prose naming a file is not a read of it. The fixtures below stay inside
    // `api/` for the same reason the map lists it: a literal spelled here
    // is a reference like any other.
    assert.ok(
      stripComments('/**\n * `api/src/server.ts`\n */\nconst SERVICE = "api/src/server.ts";\n').includes(
        'const SERVICE = "api/src/server.ts";',
      ),
    );
    assert.ok(!stripComments("/** `api/src/env.ts` */\n").includes("api/src/env.ts"));
  });

  it("finds the api service the parity test is known to read", () => {
    // Likewise: a scan that stopped seeing the one cross-package read this
    // guard was written for has nothing left to guard.
    assert.ok(
      REFERENCES.some(({ segment, where }) => segment === "api" && where.startsWith(`${PARITY_TEST}:`)),
      `no api read found in ${PARITY_TEST}: ${JSON.stringify(REFERENCES)}`,
    );
  });

  it("covers every path the frontend suite reads", () => {
    const uncovered = REFERENCES.filter(
      ({ segment, path }) => !(segment in ALLOWED) && !covered(ENTRIES, path),
    );
    assert.deepEqual(
      [
        ...new Set(
          uncovered.map(({ where, path }) => `${where} — ${path} is missing from "frontend" in ${PATHS}`),
        ),
      ].sort(),
      [],
    );
  });

  it("keeps no stale allowlist entries", () => {
    const found = new Set(REFERENCES.map((reference) => reference.segment));
    assert.deepEqual(
      Object.keys(ALLOWED).filter((segment) => !found.has(segment)),
      [],
    );
  });
});

/**
 * The browser tests run on their own (`e2e` in the map), so that a change to
 * the api does not start five browser jobs for a console it cannot touch.
 * They run the built console against mocked routes, so what they depend on
 * outside `frontend/` is what the console, the Playwright specs and what they
 * import read or import — and, for a file of the api, what that file imports
 * in turn. Every such path has to be covered by the `e2e` entries.
 */
const E2E_ENTRIES = (JSON.parse(readFileSync(resolve(ROOT, PATHS), "utf8")) as Record<string, string[]>).e2e ?? [];

/** Literals that name a repo path without the browser tests reading it, and why. */
const E2E_NOT_READ: Record<string, string> = {
  "api/src": "frontend/e2e/admin-fixtures.ts: the declared_paths value of a mocked agent session",
};

/** Where the scan starts: the console, the Playwright specs and fixtures, and the configs. */
function e2eRoots(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (CODE.test(entry.name) && !/\.test\.(ts|mjs)$/.test(entry.name)) found.push(path);
    }
  };
  walk(SRC);
  walk(resolve(FRONTEND, "e2e"));
  for (const file of readdirSync(FRONTEND)) {
    if (/\.config\.(ts|js|mjs)$/.test(file)) found.push(resolve(FRONTEND, file));
  }
  return found;
}

const CODE = /\.(ts|js|mjs|svelte)$/;

/** A module specifier as the bundler resolves it: as written, with `.ts`, or `.js` written for `.ts`. */
function moduleFile(absolute: string): string | null {
  for (const candidate of [absolute, `${absolute}.ts`, absolute.replace(/\.js$/, ".ts"), join(absolute, "index.ts")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return existsSync(absolute) ? absolute : null;
}

const RELATIVE_IMPORT = /(?:\bfrom|\bimport)\s*\(?\s*(['"])(\.{1,2}\/[^'"]+)\1/g;
const fromRoot = (path: string): string => relative(ROOT, path).split(sep).join("/");

/** Every repo path outside `frontend/` the browser tests depend on, with where it came from. */
function e2eDependencies(): Map<string, string> {
  const found = new Map<string, string>();
  const frontendQueue = e2eRoots();
  const seen = new Set(frontendQueue);
  const apiQueue: string[] = [];
  const add = (absolute: string, where: string): void => {
    const file = moduleFile(absolute);
    if (!file) return;
    if (!relative(FRONTEND, file).startsWith("..")) {
      // A module of the frontend that a spec or the console imports, such as
      // a screenshot helper under scripts/.
      if (CODE.test(file) && !file.includes(`${sep}node_modules${sep}`) && !seen.has(file)) {
        seen.add(file);
        frontendQueue.push(file);
      }
      return;
    }
    const path = fromRoot(file);
    if (!path || path.startsWith("..") || path in E2E_NOT_READ || found.has(path)) return;
    found.set(path, where);
    if (path.endsWith(".ts")) apiQueue.push(file);
  };
  for (let file = frontendQueue.shift(); file; file = frontendQueue.shift()) {
    const path = file;
    stripComments(readFileSync(path, "utf8"))
      .split("\n")
      .forEach((line, index) => {
        for (const match of line.matchAll(PATH_LITERAL)) {
          const literal = match[2];
          if (literal) add(literal.startsWith(".") ? resolve(dirname(path), literal) : resolve(ROOT, literal), `${fromRoot(path)}:${index + 1}`);
        }
      });
  }
  // What an api file the console imports imports in turn.
  for (let file = apiQueue.shift(); file; file = apiQueue.shift()) {
    for (const match of stripComments(readFileSync(file, "utf8")).matchAll(RELATIVE_IMPORT)) {
      if (match[2]) add(resolve(dirname(file), match[2]), fromRoot(file));
    }
  }
  return found;
}

describe("e2e entries in the CI path map", () => {
  const dependencies = e2eDependencies();

  it("follows the imports it is known to need", () => {
    // A scan that stopped seeing these would pass everything below.
    assert.ok(covered(E2E_ENTRIES, "frontend/src/app.html"), `no frontend/ entry under "e2e" in ${PATHS}`);
    assert.ok(dependencies.has("api/src/services/manual-articles.ts"), JSON.stringify([...dependencies]));
    // Only an import of manual-articles.ts reaches this one.
    assert.equal(dependencies.get("api/src/util/timestamp.ts"), "api/src/services/manual-articles.ts");
  });

  it("covers every path the browser tests depend on", () => {
    const uncovered = [...dependencies]
      .filter(([path]) => !covered(E2E_ENTRIES, path))
      .map(([path, where]) => `${where} — ${path} is missing from "e2e" in ${PATHS}`);
    assert.deepEqual(uncovered.sort(), []);
  });

  it("keeps no stale exceptions", () => {
    const literals = e2eRoots().flatMap((file) =>
      [...stripComments(readFileSync(file, "utf8")).matchAll(PATH_LITERAL)].map((match) => match[2] ?? ""),
    );
    assert.deepEqual(Object.keys(E2E_NOT_READ).filter((path) => !literals.includes(path)), []);
  });
});
