/**
 * Runs the console's rune modules (`*.svelte.ts`) under `node --test`, which knows neither runes nor imports
 * without an extension. Whatever needs a server or a page comes from the test, as the source of a stub.
 * Only tests import this module.
 */
import { readFileSync } from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

const { compileModule } = createRequire(import.meta.url)("svelte/compiler") as typeof import("svelte/compiler");
const LIB = new URL("../", import.meta.url);

/** The file a console import names; a package keeps its name. */
function target(specifier: string, parent: string | URL): string {
  const named = specifier.startsWith("#lib/") ? new URL(specifier.slice(5), LIB) : /^\.{1,2}\//.test(specifier) ? new URL(specifier, parent) : null;
  if (!named) return specifier;
  return /\.(ts|js|json)$/.test(named.pathname) ? named.href : `${named.href}.ts`;
}

/** `stubs`: the module that stands in for each specifier. Call it before the first import of a rune module. */
export function loadRunes(stubs: Record<string, string>): void {
  const standIns = new Map(Object.entries(stubs).map(([specifier, source]) => [target(specifier, LIB), source]));
  registerHooks({
    resolve(specifier, context, next) {
      // Svelte keeps its reactivity in the browser's build.
      const browser = { ...context, conditions: ["browser", ...context.conditions] };
      if (!context.parentURL || context.parentURL.includes("/node_modules/")) return next(specifier, browser);
      const name = target(specifier, context.parentURL);
      return standIns.has(name) ? { url: `stub:${name}`, shortCircuit: true } : next(name, browser);
    },
    load(url, context, next) {
      if (url.startsWith("stub:")) return { format: "module", source: standIns.get(url.slice(5))!, shortCircuit: true };
      if (!url.endsWith(".svelte.ts")) return next(url, context);
      const filename = fileURLToPath(url);
      const source = stripTypeScriptTypes(readFileSync(filename, "utf8"));
      return { format: "module", source: compileModule(source, { filename }).js.code, shortCircuit: true };
    },
  });
}

/** Stands in for the API client: every request waits in `requests` until the test answers or refuses it. */
export const CLIENT_STUB = `
export class ApiError extends Error {
  constructor({ message, status, code }) { super(message); Object.assign(this, { status, code }); }
}
export const requests = [];
const wait = (method) => (path, body) => new Promise((answer, refuse) => requests.push({ method, path, body, answer, refuse }));
export const api = { get: wait("GET"), post: wait("POST") };
`;
