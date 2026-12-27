import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentPolicyComposition, AgentsDocument } from "#lib/api/types.ts";
import type { SecurityLevels } from "#lib/api/agentPolicyProfiles.ts";
import { changedLevels, deletedBy, rulesKey, storedRules } from "./stored-rules.ts";

const parts = (enabled_modules: string[], custom_instructions: string) =>
  ({ schema_version: 1, template_id: "fleet-standard", template_version: 1, enabled_modules, custom_instructions }) as AgentPolicyComposition;
const catalog = { modules: [{ id: "git", default_enabled: true }, { id: "tests", default_enabled: false }] } as unknown as AgentsDocument["builder_catalog"];

test("the editor opens the newest version, also while hosts are locked to an older one", () => {
  const opened = storedRules({
    revision: "56", content: "# Old\n", builder_state: parts(["git"], "old"),
    newest: { id: 56, sha256: "a", updated_at: null, size_bytes: 6, content: "# New\n", builder_state: parts(["git", "tests"], "new") },
  });
  assert.equal(opened.revision, "56");
  assert.deepEqual(opened.value, { modules: ["git", "tests"], custom: "new", content: "# New\n", composed: "# New\n", built: true });
});

test("a version written by hand becomes the default parts with its text under Custom instructions", () => {
  assert.deepEqual(storedRules({ content: "# House rules\n", builder_state: null, builder_catalog: catalog }).value, {
    modules: ["git"], custom: "# House rules", content: "# House rules\n", composed: "", built: false,
  });
});

test("each mode compares only what it changes", () => {
  const { value } = storedRules({ content: "# Text\n", builder_state: parts(["tests", "git"], "mine") });
  assert.deepEqual(rulesKey(value, false), rulesKey({ ...value, modules: ["git", "tests"] as never, content: "other", composed: "other" }, false));
  assert.notDeepEqual(rulesKey(value, false), rulesKey({ ...value, custom: "theirs" }, false));
  assert.deepEqual(rulesKey(value, true), rulesKey({ ...value, modules: [], custom: "" }, true));
  assert.notDeepEqual(rulesKey(value, true), rulesKey({ ...value, content: "other" }, true));
});

test("a draft of the freedom levels holds only what it changes, so the rest follows what is stored", () => {
  const stored = { autonomy: 2, dependencies: 2, remote_hosts: 2 } as SecurityLevels;
  const draft = changedLevels({ ...stored, autonomy: 3 }, stored);
  assert.deepEqual(draft, { autonomy: 3 });
  // Somebody lowers another area meanwhile: the save must not raise it again.
  assert.deepEqual({ ...stored, dependencies: 1, ...draft }, { autonomy: 3, dependencies: 1, remote_hosts: 2 });
  assert.deepEqual(changedLevels(draft, { ...stored, autonomy: 3 }), {});
});

test("a limit counts every stored version, and 0 deletes none", () => {
  assert.equal(deletedBy(20, 300), 280);
  assert.equal(deletedBy(50, 12), 0);
  assert.equal(deletedBy(0, 300), 0);
});
