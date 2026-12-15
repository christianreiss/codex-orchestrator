import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The console is built inside Docker (`Dockerfile`, stage `frontend-build`), and
 * that stage sees only what it copies: `frontend/` plus a few named files from
 * outside it. A runtime import of a file outside `frontend/` that the stage does
 * not copy builds fine in a checkout and fails only in the image build, as the
 * status-terms contract did on 2026-12-15.
 *
 * So every value import under `frontend/src` that resolves outside `frontend/`
 * must be covered by a COPY in that stage. Type-only imports and exports are
 * erased by the compiler and need no copy.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const FRONTEND = resolve(ROOT, "frontend");
const SRC = resolve(FRONTEND, "src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    if (!/\.(ts|svelte)$/.test(entry.name) || /\.test\.ts$/.test(entry.name)) return [];
    return [path];
  });
}

/** Value imports and re-exports: `import x from "…"`, `import "…"`, `export { x } from "…"`; not `import type` / `export type`. */
const IMPORT = /^\s*(?:import|export)\s+(?!type\b)(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gm;

function outsideImports(): Array<{ file: string; target: string }> {
  const found: Array<{ file: string; target: string }> = [];
  for (const file of sources(SRC)) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(IMPORT)) {
      const spec = match[1];
      if (!spec.startsWith(".")) continue;
      const target = resolve(dirname(file), spec);
      if (target === FRONTEND || target.startsWith(FRONTEND + sep)) continue;
      found.push({ file: relative(ROOT, file), target: relative(ROOT, target) });
    }
  }
  return found;
}

/** Repo paths the `frontend-build` stage copies, from `COPY <src> …` lines up to the next FROM. */
function copiedInBuildStage(): string[] {
  const lines = readFileSync(resolve(ROOT, "Dockerfile"), "utf8").split("\n");
  const start = lines.findIndex((line) => /^FROM\s+\S+\s+AS\s+frontend-build\b/i.test(line));
  assert.ok(start >= 0, "Dockerfile has a frontend-build stage");
  const copies: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^FROM\s/i.test(line)) break;
    const copy = /^COPY\s+(?!--from)(?:--\S+\s+)*(.+)$/i.exec(line.trim());
    if (!copy) continue;
    const parts = copy[1].split(/\s+/);
    copies.push(...parts.slice(0, -1).map((part) => part.replace(/\/$/, "")));
  }
  return copies;
}

describe("Docker console build inputs", () => {
  it("finds the known imports from outside frontend/", () => {
    const targets = outsideImports().map(({ target }) => target);
    assert.ok(targets.includes("docs/contracts/status-terms.json"), targets.join(", "));
  });

  it("copies every file the console imports from outside frontend/", () => {
    const copied = copiedInBuildStage();
    const missing = outsideImports().filter(({ target }) =>
      !copied.some((path) => target === path || target.startsWith(path + "/")));
    assert.deepEqual(missing, [], "add a COPY for each to the frontend-build stage of the Dockerfile");
  });
});
