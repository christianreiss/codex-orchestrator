import assert from "node:assert/strict";
import { it } from "node:test";

const modulePath: string = "./settings-anchors.ts";
const { SETTINGS_ANCHOR_IDS, SETTINGS_GROUPS, isSettingsGroup, settingsGroupForHash } = await import(modulePath) as typeof import("./settings-anchors");

it("maps every row to the group that now holds it", () => {
  const cases: Record<string, string> = {
    "#hosts": "hosts", "#reverse-dns": "hosts", "#host-spawn": "hosts",
    "#host-lifecycle": "hosts", "#prune-policy": "hosts",
    "#agents": "agents", "#agent-sessions": "agents", "#calls": "agents", "#api-keys-in-chat": "agents", "#model-tier-check": "agents",
    "#subagent-model-selection": "agents", "#model-tiers": "agents", "#authorization": "agents", "#agent-coordination": "agents", "#agent-supervisor": "agents", "#chatty": "agents",
    "#launch-picker": "terminal", "#rtk": "terminal", "#speech-input": "terminal",
    "#auto-update": "rollout", "#cxx-rollout": "rollout", "#host-agent-levels": "rollout",
    "#retention": "retention", "#session-housekeeping": "retention",
  };
  for (const [hash, group] of Object.entries(cases)) assert.equal(settingsGroupForHash(hash), group, hash);
});

it("opens the group that held a row which is gone, without claiming that the row exists", () => {
  assert.equal(settingsGroupForHash("#insecure-approval"), "hosts");
  assert.ok(!SETTINGS_ANCHOR_IDS.includes("insecure-approval"));
});

it("keeps the current tab for unknown, empty and prototype-named hashes", () => {
  for (const hash of ["", "#", "#nope", "#constructor", "#__proto__", "#%E0%A4%A"]) {
    assert.doesNotThrow(() => settingsGroupForHash(hash));
  }
  assert.equal(settingsGroupForHash("#nope"), null);
  assert.equal(settingsGroupForHash("#constructor"), null);
});

it("recognises only its own groups", () => {
  assert.deepEqual([...SETTINGS_GROUPS], ["hosts", "agents", "terminal", "rollout", "retention"]);
  assert.equal(isSettingsGroup("agents"), true);
  assert.equal(isSettingsGroup("engines"), false);
  assert.equal(isSettingsGroup(null), false);
});
