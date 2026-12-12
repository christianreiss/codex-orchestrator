import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

/** The string index just after the bracket that closes the one at `open`. */
function closing(source: string, open: number): number {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "(") depth++;
    else if (source[i] === ")" && --depth === 0) return i + 1;
  }
  return source.length;
}

/** Sanitize calls whose result is edited again as a string. */
function editedAfterSanitize(source: string): string[] {
  const found: string[] = [];
  for (const call of source.matchAll(/DOMPurify\.sanitize\(/g)) {
    const end = closing(source, call.index + call[0].length - 1);
    if (/^\s*\./.test(source.slice(end))) found.push(source.slice(end, end + 30).trim());
    const name = /(?:const|let)\s+(\w+)\s*=\s*$/.exec(source.slice(0, call.index))?.[1];
    if (!name) continue;
    const edit = new RegExp(`\\b${name}\\s*(\\.(replace|replaceAll|split|slice|substring|concat)\\(|\\+)|\\$\\{${name}\\}`);
    const hit = edit.exec(source.slice(end));
    if (hit) found.push(hit[0]);
  }
  return found;
}

test("sanitized HTML is the final string", () => {
  const callers = globSync("src/**/*.{ts,svelte}").filter(
    (file) => !file.endsWith(".test.ts") && readFileSync(file, "utf8").includes("DOMPurify.sanitize("),
  );
  assert.ok(callers.length >= 4, "the scan finds the sanitizer callers");
  for (const file of callers) assert.deepEqual(editedAfterSanitize(readFileSync(file, "utf8")), [], file);
});

test("the scan recognizes an edit after sanitizing", () => {
  assert.equal(editedAfterSanitize("DOMPurify.sanitize(f(x), {}).replace(/a/, b)").length, 1);
  assert.equal(editedAfterSanitize("const s = DOMPurify.sanitize(x); return s.replace(a, b)").length, 1);
  assert.equal(editedAfterSanitize("const s = DOMPurify.sanitize(x.replace(a, b)); return s;").length, 0);
});
