import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";

// Not global: a /g pattern keeps `lastIndex` between files and would skip matches.
const INTERVAL = /\brefetchInterval(?:InBackground)?\s*:/;

/**
 * Reviewed exceptions (DESIGN.md section 10), each allowed exactly one interval.
 * ProviderLoginFlow (EX-3): an open sign-in dialog reads its attempt every 2 s until the attempt is
 * final. The live event `accounts.login.updated` carries no sign-in link or code by design, and the
 * attempt lives in API memory, not in the database the owner stream reports.
 */
const ALLOWED: Record<string, string> = {
  "src/lib/components/setup/ProviderLoginFlow.svelte": "EX-3: bounded sign-in attempt poll while the dialog is open",
};

// An architectural guard: live state must come from owner events, not a new
// timer quietly bringing database polling back through a view's query options.
it("does not configure periodic server-state refetching", async () => {
  async function inspect(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await inspect(path);
      else if (/\.(ts|svelte)$/.test(entry.name) && !entry.name.endsWith(".test.ts")) {
        const text = await readFile(path, "utf8");
        if (path in ALLOWED) assert.equal(text.match(new RegExp(INTERVAL.source, "g"))?.length ?? 0, 1, `${path}: ${ALLOWED[path]}`);
        else assert.doesNotMatch(text, INTERVAL, path);
      }
    }
  }
  await inspect("src");
});
