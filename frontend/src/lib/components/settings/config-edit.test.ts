import assert from "node:assert/strict";
import { describe, it } from "node:test";
const modulePath = "./config-edit.ts";
const { parseNativeSettings, mergeNativeSettings, mergeFormSettings, hasAdvancedHooks, sameSettings, editableProfilesOf, parseNativeProfiles, mergeNativeProfiles, kimiPoolNotes, settingsCount, expertSummary } = await import(modulePath) as typeof import("./config-edit");

describe("Codex profile editing", () => {
  it("creates, edits and removes profiles without touching root or unrelated legacy fields", () => {
    const base = { model: "global", native_settings: { history: {} }, profiles: [{ name: "review", model: "old", native_settings: { service_tier: "priority" }, features: { hooks: true } }, { name: "remove" }] };
    const latest = { ...base, model: "new-global" };
    const draft = parseNativeProfiles('[{"name":"review","model":null,"native_settings":{}},{"name":"new","model_reasoning_effort":"high"}]');
    assert.deepEqual(mergeNativeProfiles(base, latest, draft), { ...latest, profiles: [{ name: "review", model: null, native_settings: {}, features: { hooks: true } }, { name: "new", model_reasoning_effort: "high" }] });
    assert.equal(editableProfilesOf(base)[0].features, undefined);
  });
  it("keeps independent edits and refuses conflicting edits or deletions", () => {
    const base = { profiles: [{ name: "review", model: "a", native_settings: { service_tier: "default" } }] };
    const draft = [{ name: "review", model: "a", native_settings: { service_tier: "priority" } }];
    assert.deepEqual(mergeNativeProfiles(base, { profiles: [{ ...base.profiles[0], model: "b" }] }, draft).profiles, [{ ...draft[0], model: "b" }]);
    assert.throws(() => mergeNativeProfiles(base, { profiles: [] }, draft), /removed elsewhere/);
    assert.throws(() => mergeNativeProfiles(base, { profiles: [{ ...base.profiles[0], model: "b" }] }, []), /changed elsewhere/);
    assert.deepEqual(mergeNativeProfiles(base, { profiles: [] }, editableProfilesOf(base)).profiles, []);
  });
  it("rejects invalid names, duplicate names and misplaced fields", () => {
    for (const value of ['{}', '[{"name":"../bad"}]', '[{"name":"ok"},{"name":"ok"}]', '[{"name":"ok","hooks":{}}]', '[{"name":"ok","native_settings":[]}]']) assert.throws(() => parseNativeProfiles(value));
  });
});

describe("the folded Expert part", () => {
  it("says what is set in there, for the rows the engine has", () => {
    const settings = { model: "x", env: { A: "1", B: "2" }, hooks: { Stop: [] }, statusLine: { type: "command", command: "x" }, profiles: [{ name: "review" }], native_settings: { language: "en" } };
    assert.equal(expertSummary("claude", settings), "2 variables, hooks, status line, 1 native setting");
    assert.equal(expertSummary("codex", settings), "1 profile, 1 native setting");
    assert.equal(expertSummary("grok", settings), "1 native setting");
  });
  it("says so when nothing is set", () => {
    for (const settings of [null, undefined, {}, { native_settings: {}, env: {}, hooks: {}, statusLine: {} }]) assert.equal(expertSummary("claude", settings), "Nothing set");
  });
});

describe("native settings editing", () => {
  it("requires a JSON object without treating parse failures as an empty reset", () => {
    for (const text of ["[]", "null", "42", '"text"', '{"key":']) assert.throws(() => parseNativeSettings(text));
    assert.deepEqual(parseNativeSettings('{"features":{"enabled":false},"zero":0}'), { features: { enabled: false }, zero: 0 });
  });
  it("preserves independently updated models, effort and structured settings", () => {
    const base = { native_settings: { language: "en" }, model: "old" };
    const latest = { ...base, model: "current", effortLevel: "high", permissions: { deny: ["Read(secret)"] } };
    assert.deepEqual(mergeNativeSettings(base, latest, { language: "de" }), { ...latest, native_settings: { language: "de" } });
  });
  it("protects concurrent edits to native settings including missing-config creation", () => {
    assert.throws(() => mergeNativeSettings({}, { native_settings: { language: "fr" } }, { language: "de" }), /changed elsewhere/);
    assert.throws(() => mergeNativeSettings({ native_settings: { language: "en" } }, { native_settings: {} }, { language: "de" }), /changed elsewhere/);
    assert.deepEqual(mergeNativeSettings({}, { native_settings: { language: "de" }, model: "new" }, { language: "de" }), { native_settings: { language: "de" }, model: "new" });
  });
  it("counts the values a document sets", () => {
    assert.equal(settingsCount({}), 0);
    assert.equal(settingsCount({ features: { async_compaction: false, tuning: { size: 1 } }, tui: { notifications: ["a", "b"] }, history: {} }), 4);
  });
  it("supports explicit removal and ignores JSON key order", () => {
    assert.deepEqual(mergeNativeSettings({ native_settings: { language: "en" } }, { native_settings: { language: "en" } }, {}), { native_settings: {} });
    assert.ok(sameSettings({ b: 2, a: { y: false, x: 1 } }, { a: { x: 1, y: false }, b: 2 }));
  });
});
describe("Claude form three-way saves", () => {
  it("preserves native settings, arbitrary structured siblings, rich hooks and newer model defaults", () => {
    const hooks = { Stop: [{ hooks: [{ type: "http", url: "https://example.test/hook" }] }] };
    const base = { env: { OLD: "1" }, native_settings: { theme: "dark" }, hooks, permissionMode: "default", permissions: { allow: ["Read(*)"], additionalDirectories: ["/src"] } };
    const initial = { env: { OLD: "1" }, hooks: { Stop: [] }, permissionMode: "default", permissions: { allow: ["Read(*)"] } };
    const latest = { ...base, model: "current", effortLevel: "high", native_settings: { theme: "light" } };
    const saved = mergeFormSettings(base, latest, initial, { ...initial, env: { NEW: "2" }, permissions: {} });
    assert.deepEqual(saved, { ...latest, env: { NEW: "2" }, permissions: { additionalDirectories: ["/src"] } });
  });
  it("preserves a concurrently added env key when deleting the previously last key", () => {
    assert.deepEqual(mergeFormSettings({ env: { A: "1" } }, { env: { A: "1", B: "2" } }, { env: { A: "1" } }, {}), { env: { B: "2" } });
  });
  it("rejects conflicting field edits while permitting unrelated fields in the same object", () => {
    const base = { env: { A: "1", B: "2" } };
    assert.deepEqual(mergeFormSettings(base, { env: { A: "1", B: "new" } }, base, { env: { A: "edit", B: "2" } }), { env: { A: "edit", B: "new" } });
    assert.throws(() => mergeFormSettings(base, { env: { A: "new", B: "2" } }, base, { env: { A: "edit", B: "2" } }), /env.A changed elsewhere/);
  });
  it("removes intentionally cleared form-owned blocks", () => {
    const base = { advisorModel: "opus", env: { A: "1" }, model: "current" };
    assert.deepEqual(mergeFormSettings(base, base, { advisorModel: "opus", env: { A: "1" } }, {}), { model: "current" });
  });
  it("does not flatten hooks with non-command types, timeouts or richer metadata", () => {
    for (const hooks of [
      { Stop: [{ hooks: [{ type: "http", url: "https://example.test" }] }] },
      { Stop: [{ hooks: [{ type: "command", command: "true", timeout: 20 }] }] },
      { Stop: [{ matcher: "*", once: true, hooks: [] }] },
    ]) assert.equal(hasAdvancedHooks(hooks), true);
    assert.equal(hasAdvancedHooks({ Stop: [{ hooks: [{ type: "command", command: "true" }] }] }), false);
    assert.equal(hasAdvancedHooks({ Stop: [{ commands: ["true"] }] }), false);
  });
});
describe("Kimi subagent pool notes", () => {
  const notes = (secondary_model: unknown) => kimiPoolNotes({ secondary_model });
  const ignoredModel = /default_model .*ignores it beside models or providers/, ignoredEffort = /default_effort/, choice = /names no model/;
  it("names the older keys Kimi Code 2.11 ignores", () => {
    const both = notes({ default_model: "a", default_effort: "high", models: { a: "" } });
    assert.equal(both.length, 2);
    assert.match(both[0]!, ignoredModel);
    assert.match(both[1]!, ignoredEffort);
    assert.match(notes({ default_model: "a", providers: ["p"] })[0]!, ignoredModel);
    assert.match(notes({ default_model: "a", default_effort: "high" })[0]!, ignoredEffort);
  });
  it("warns once a subagent has more than one model to choose from", () => {
    for (const pool of [{ models: { a: "", b: { effort: "high" } } }, { models: { a: "" }, follow_main: true }, { providers: ["p"] }, { default_model: "a", follow_main: true }])
      assert.match(notes(pool).at(-1)!, choice, JSON.stringify(pool));
  });
  it("stays silent for one model, no pool and malformed drafts", () => {
    for (const pool of [{ default_model: "a" }, { models: { a: "" } }, { follow_main: true }, {}, undefined, [], "x", { models: ["a", "b"], providers: "p" }])
      assert.deepEqual(notes(pool), [], JSON.stringify(pool));
    assert.deepEqual(kimiPoolNotes({}), []);
  });
});
