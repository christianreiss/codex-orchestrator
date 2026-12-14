/**
 * The shared vocabulary (docs/contracts/agent-states.json) carries every code
 * the server can send. The server's codes are TypeScript unions, not runtime
 * values, so they are read from the api source text; each set is asserted
 * non-empty so a moved declaration fails instead of passing vacuously.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const vocabularyModule: string = "./vocabulary.ts";
const { ROOM_RAW_STATUS, VOCABULARY, look, term } = (await import(vocabularyModule)) as typeof import("./vocabulary");

const api = (path: string) => readFileSync(new URL(`../../../../api/src/${path}`, import.meta.url), "utf8");
const deliveryView = api("services/agent-portal/delivery-view.ts");
const owned = api("services/agent-portal/owned.ts");
const remote = api("services/companion/remote.ts");

/** The quoted members of `export type <name> = 'a' | 'b' …;`. */
function union(source: string, name: string): string[] {
  const body = new RegExp(`export type ${name} =([^;]+);`).exec(source)?.[1] ?? "";
  return [...body.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
}
function nonEmpty(values: string[], label: string): string[] {
  assert.ok(values.length > 0, `no ${label} codes found in the api source; update this test's parser`);
  return values;
}
const codes = (group: keyof typeof VOCABULARY) => new Set(Object.keys(VOCABULARY[group]));
const missing = (values: string[], group: keyof typeof VOCABULARY) => values.filter((code) => !codes(group).has(code));

describe("agent-states vocabulary", () => {
  it("covers every S6 delivery state and reason", () => {
    assert.deepEqual(missing(nonEmpty(union(deliveryView, "DeliveryState"), "DeliveryState"), "delivery"), []);
    assert.deepEqual(missing(nonEmpty(union(deliveryView, "DeliveryReason"), "DeliveryReason"), "delivery_reason"), []);
    // Terminal reasons: withdrawn and expired are delivery states, the rest are failure reasons.
    const terminal = nonEmpty([...(/TERMINAL_REASONS = \[([^\]]+)\]/.exec(deliveryView)?.[1] ?? "").matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!), "TERMINAL_REASONS");
    assert.deepEqual(terminal.filter((code) => !codes("delivery").has(code) && !codes("delivery_reason").has(code)), []);
  });

  it("covers every S5 needs kind and every non-live liveness as an agent state", () => {
    const needs = /export function needsOperator\([\s\S]*?\n\}\n/.exec(owned)?.[0] ?? "";
    const kinds = nonEmpty([...needs.matchAll(/'([a-z_]+)' as const/g)].map((m) => m[1]!), "needs_operator.kind");
    assert.deepEqual(missing(kinds, "needs_kind"), []);
    const daemon = /daemonLiveness\([^)]*\): ([^{]+)\{/.exec(remote)?.[1] ?? "";
    const liveness = nonEmpty([...daemon.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!), "liveness");
    assert.ok(liveness.includes("sleeping") && liveness.includes("live"));
    assert.deepEqual(missing(liveness.filter((code) => code !== "live"), "agent_state"), []);
    // The admin snapshot's own ternary: every literal it can emit is a known liveness.
    const snapshot = /\bliveness: (session\.[^,\n]+),/.exec(owned)?.[1] ?? "";
    const emitted = nonEmpty([...snapshot.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!), "snapshot liveness");
    assert.deepEqual(emitted.filter((code) => !liveness.includes(code)), []);
  });

  it("covers the enqueue refusals the composer explains", () => {
    const refusals = ["agent_offline", "agent_queue_full", "agent_relay_not_ready", "agent_session_finished"];
    for (const code of refusals) assert.ok(owned.includes(`'${code}'`) || api("services/agent-portal.ts").includes(`'${code}'`) || api("control-plane/state/owner-liveness.ts").includes(`'${code}'`), `${code} is no longer a server code`);
    assert.deepEqual(missing(refusals, "delivery_reason"), []);
  });

  it("gives every entry four texts, a glyph and a tone, and no hard-wired TTL", () => {
    for (const [group, entries] of Object.entries(VOCABULARY)) {
      for (const [code, entry] of Object.entries(entries as Record<string, Record<string, unknown>>)) {
        for (const field of ["en_short", "en_long", "de_short", "de_long"]) {
          assert.equal(typeof entry[field], "string", `${group}.${code}.${field}`);
          assert.doesNotMatch(entry[field] as string, /24\s*h/, `${group}.${code}.${field}: the TTL is server configuration`);
          for (const [, name] of (entry[field] as string).matchAll(/\{(\w+)\}/g)) {
            assert.ok(["agent", "duration", "attempt", "reason", "time", "host"].includes(name!), `${group}.${code}.${field}: {${name}}`);
          }
        }
        assert.ok("glyph" in entry && "tone" in entry, `${group}.${code}`);
      }
    }
    for (const group of ["agent_state", "delivery", "room_recipient", "needs_kind", "section"] as const) {
      for (const [code, entry] of Object.entries(VOCABULARY[group])) assert.ok(entry.glyph || group === "section", `${group}.${code} has no glyph`);
    }
  });

  it("maps every room raw status onto a room recipient state", () => {
    assert.ok(Object.keys(ROOM_RAW_STATUS).length > 0);
    for (const [raw, state] of Object.entries(ROOM_RAW_STATUS)) assert.ok(codes("room_recipient").has(state), `${raw} → ${state}`);
  });

  it("formats texts with placeholders and falls back instead of showing a raw placeholder", () => {
    assert.equal(term("agent_state", "working", { length: "long", values: { duration: "2m 10s" } }), "Working 2m 10s");
    assert.equal(term("agent_state", "working", { length: "long" }), "Working");
    assert.equal(term("delivery", "waiting", { length: "long", values: { agent: "deploy-bot" } }), "Waiting for deploy-bot · busy, delivers when free");
    assert.equal(term("delivery", "failed", { length: "long", values: { reason: term("delivery_reason", "session_ended") ?? "" } }), "Not delivered: agent ended");
    assert.equal(term("delivery", "expired", { locale: "de" }), "Abgelaufen, nicht zugestellt");
    assert.equal(term("marker", "open_question", { length: "long", values: { agent: "alpha" } }), "Open question · answer when alpha returns");
    assert.equal(term("marker", "not_confirmed", { length: "long" }), "Not confirmed · open to retry");
    assert.equal(term("delivery", "teleported"), null);
    // Busy and an open question nobody can answer now resolve themselves: muted (C1, AGENTS-10/-11).
    assert.deepEqual(look("agent_state", "busy"), { glyph: "outline", tone: "muted" });
    assert.deepEqual(look("marker", "open_question"), { glyph: "question", tone: "muted" });
    assert.deepEqual(look("marker", "not_sent"), { glyph: "alert", tone: "destructive" });
    assert.deepEqual(look("marker", "not_confirmed"), { glyph: "alert", tone: "warning" });
    // A busy agent or a retry resolves by itself: muted, never the warning tone (C1, review 2 P2-17).
    assert.deepEqual(look("delivery", "waiting"), { glyph: "clock", tone: "muted" });
    assert.deepEqual(look("delivery", "retrying"), { glyph: "arrow", tone: "muted" });
    assert.equal(look("agent_state", "nope"), null);
  });
});
