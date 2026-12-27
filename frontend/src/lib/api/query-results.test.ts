import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// svelte-query only re-exports the core here; its own entry point also exports `.svelte` files node cannot load.
const core = import.meta.resolve("@tanstack/query-core", import.meta.resolve("@tanstack/svelte-query"));
registerHooks({
  resolve(specifier, context, next) {
    return specifier === "@tanstack/svelte-query" ? { url: core, shortCircuit: true } : next(specifier, context);
  },
});
const { QueryClient, QueryObserver } = (await import(core)) as typeof import("@tanstack/svelte-query");
await import("./query-results.ts");

/** What the library's adapter does for a component: one observer, its copy of the result, renewed when told. */
function reader() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const observer = new QueryObserver<string>(client, { queryKey: ["state"], queryFn: () => new Promise<string>(() => {}) });
  const seen = { told: 0, result: observer.trackResult(observer.getCurrentResult()) };
  const stop = observer.subscribe((result) => { seen.told += 1; seen.result = observer.trackResult(result); });
  return { client, seen, stop: () => { stop(); client.clear(); } };
}

test("a field read for the first time after the answer came has the value of now", () => {
  const { client, seen, stop } = reader();
  assert.equal(seen.result.error, null);
  const before = seen.told;
  client.setQueryData(["state"], "on");
  assert.equal(seen.told, before, "nothing this page has read changed, so it was not told");
  assert.equal(seen.result.isLoading, false);
  assert.equal(seen.result.data, "on");
  stop();
});

test("a field is announced once it was read late", () => {
  const { client, seen, stop } = reader();
  assert.equal(seen.result.error, null);
  client.setQueryData(["state"], "on");
  assert.equal(seen.result.data, "on");
  client.setQueryData(["state"], "off");
  assert.equal(seen.result.data, "off");
  stop();
});
