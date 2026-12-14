/**
 * One icon per tone (DESIGN.md VRD-1, VIS-4): the console draws the contract's three status glyphs
 * (docs/contracts/status-terms.json `glyphs`) with one Lucide shape each, chosen in tone-icons.ts,
 * and no component imports another status shape (the triangle that meant danger in one place and
 * warning in another).
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../../", import.meta.url));
const source = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) return source(path);
  return /\.(svelte|ts)$/.test(name) && !name.endsWith(".test.ts") ? [path] : [];
});
const contract = JSON.parse(readFileSync(new URL("../../../../docs/contracts/status-terms.json", import.meta.url), "utf8")) as {
  glyphs: Record<string, { tone: string }>;
  groups: Record<string, Record<string, { glyph: string | null; tone: string | null }>>;
};

describe("one icon per tone", () => {
  it("maps each contract glyph's tone to one circled Lucide shape", () => {
    const table = readFileSync(new URL("./tone-icons.ts", import.meta.url), "utf8");
    const imports = Object.fromEntries([...table.matchAll(/import (\w+) from "@lucide\/svelte\/icons\/([\w-]+)";/g)].map((m) => [m[1], m[2]]));
    const mapped = Object.fromEntries([...(/TONE_ICON = \{([^}]+)\}/.exec(table)?.[1] ?? "").matchAll(/(\w+): (\w+)/g)].map((m) => [m[1], imports[m[2]!]]));
    assert.deepEqual(mapped, { success: "circle-check", warning: "circle-alert", danger: "circle-x", info: "info" });
    assert.deepEqual(Object.fromEntries(Object.entries(contract.glyphs).map(([name, glyph]) => [name, glyph.tone])), { tick: "success", warning: "warning", cross: "danger" });
  });
  it("gives every contract term the glyph of its tone", () => {
    const glyphOf: Record<string, string> = { success: "tick", warning: "warning", danger: "cross" };
    for (const [group, terms] of Object.entries(contract.groups)) {
      for (const [key, term] of Object.entries(terms)) {
        if (term.glyph) assert.equal(term.glyph, glyphOf[term.tone ?? ""], `${group}.${key}: glyph ${term.glyph} with tone ${term.tone}`);
      }
    }
  });
  it("leaves no other status shape in the console", () => {
    const stray = source(SRC).filter((path) => !path.endsWith("tone-icons.ts"))
      .filter((path) => /@lucide\/svelte\/icons\/(triangle-alert|alert-triangle|alert-circle|circle-alert|circle-x|x-circle|octagon-alert|shield-alert)"/.test(readFileSync(path, "utf8")))
      .map((path) => path.slice(SRC.length));
    assert.deepEqual(stray, [], "status icons come from lib/verdict/tone-icons.ts");
  });
});
