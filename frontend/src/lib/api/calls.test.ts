import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./client" || specifier === "@tanstack/svelte-query" || specifier === "svelte/store" || specifier === "#lib/stores/auth.ts")
      return { url: "data:text/javascript,export const api = {}, createQuery = () => {}, fromStore = () => {}, authStore = {};", shortCircuit: true };
    return next(specifier, context);
  },
});
const { callsMissing } = await import("./calls.ts");

test("says why nobody can be called, and nothing while it is off or works", () => {
  assert.equal(callsMissing({ enabled: false, voice: "off", phones: 0 }), null);
  assert.match(callsMissing({ enabled: true, voice: "off", phones: 0 })!, /^Speaking is switched off/);
  assert.match(callsMissing({ enabled: true, voice: "missing", phones: 1 })!, /^The voice is not downloaded yet/);
  assert.match(callsMissing({ enabled: true, voice: "unreachable", phones: 1 })!, /^The voice service does not answer/);
  assert.match(callsMissing({ enabled: true, voice: "ready", phones: 0 })!, /^No phone can be called yet/);
  assert.equal(callsMissing({ enabled: true, voice: "ready", phones: 1 }), null);
});
