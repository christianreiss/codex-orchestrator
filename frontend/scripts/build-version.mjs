import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Include the inputs to Vite, SvelteKit and Tailwind. Tailwind reads its
// configuration from src/app.css and scans every file under src, including
// TypeScript test sources.
const configFiles = [
  "package.json",
  "package-lock.json",
  "scripts/build-version.mjs",
  "tsconfig.json",
  "vite.config.ts",
];

// Files outside the console that it bundles (relative to its root). A change in one is a new
// console build; the file must exist, or the build fails on the import anyway.
const sharedFiles = ["../api/src/services/account-view.ts"];

/** @param {string} root */
export function buildVersion(root) {
  const hash = createHash("sha256");
  const files = [...configFiles, ...sharedFiles.filter((path) => existsSync(join(root, path)))];
  /** @param {string} directory */
  function collect(directory) {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      const path = directory + "/" + entry.name;
      if (entry.isDirectory()) collect(path);
      else if (entry.isFile()) files.push(path);
    }
  }
  collect("src");
  collect("static");

  for (const path of files.sort()) {
    const digest = createHash("sha256").update(readFileSync(join(root, path))).digest();
    hash.update(path).update("\0").update(digest);
  }
  return hash.digest("hex");
}
