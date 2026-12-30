import assert from "node:assert/strict";
import { describe, it } from "node:test";

const mod: string = "./engine-anchors.ts";
const { tabEngineForHash, isExpertAnchor, movedAnchorTarget } = (await import(mod)) as typeof import("./engine-anchors");

describe("tabEngineForHash", () => {
  it("selects the engine that owns the row or group", () => {
    for (const engine of ["codex", "claude", "grok", "kimi"] as const) {
      for (const part of ["defaults", "model-policy", "version", "advanced", "expert", "native-settings", "danger"]) assert.equal(tabEngineForHash(`#${engine}-${part}`), engine, `${engine}-${part}`);
    }
    assert.equal(tabEngineForHash("grok-defaults"), "grok");
    for (const id of ["claude-client", "claude-auto-compact", "claude-account-dialog", "claude-own-memory", "claude-feedback-survey", "claude-hooks"]) assert.equal(tabEngineForHash(`#${id}`), "claude", id);
    for (const id of ["codex-profile-settings", "codex-async-compaction", "cdx-silent"]) assert.equal(tabEngineForHash(`#${id}`), "codex", id);
  });
  it("keeps the current tab for page-level and unknown anchors", () => {
    for (const hash of ["#engine-state", "#defaults", "#quota-enforcement", "#cxx-rollout", "#nope", ""]) assert.equal(tabEngineForHash(hash), null, hash);
  });
});

describe("isExpertAnchor", () => {
  it("knows the rows of the Expert part", () => {
    for (const engine of ["codex", "claude", "grok", "kimi"]) for (const part of ["expert", "native-settings"]) assert.equal(isExpertAnchor(`#${engine}-${part}`), true, `${engine}-${part}`);
    for (const id of ["codex-profile-settings", "grok-advanced", "kimi-advanced", "claude-env", "claude-hooks", "claude-status-line", "claude-settings-json"]) assert.equal(isExpertAnchor(id), true, id);
  });
  it("leaves the rows everybody uses alone", () => {
    for (const hash of ["#claude-client", "#claude-own-memory", "#claude-feedback-survey", "#claude-permissions", "#claude-auto-compact", "#codex-defaults", "#codex-advanced", "#claude-advanced", "#cdx-silent", ""]) assert.equal(isExpertAnchor(hash), false, hash);
  });
});

describe("movedAnchorTarget", () => {
  it("points moved sections at their new page", () => {
    assert.equal(movedAnchorTarget("#quota-enforcement"), "/limits#quota-enforcement");
    assert.equal(movedAnchorTarget("cxx-rollout"), "/settings#cxx-rollout");
    assert.equal(movedAnchorTarget("#chatty"), "/settings#chatty");
  });
  it("ignores anchors that still live on /engines", () => {
    for (const hash of ["#engine-state", "#codex-defaults", "#codex-danger", ""]) assert.equal(movedAnchorTarget(hash), null, hash);
  });
});
