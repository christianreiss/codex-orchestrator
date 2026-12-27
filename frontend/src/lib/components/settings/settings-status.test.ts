import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import type { SettingsReads } from "./settings-status";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".svelte")) return { format: "module", shortCircuit: true, source: "export default function () {}" };
    return nextLoad(url, context);
  },
});
const modulePath: string = "./settings-status.ts";
const { settingsStatus } = (await import(modulePath)) as typeof import("./settings-status");
const navPath: string = "../../nav.ts";
const { SETTINGS_SECTIONS } = (await import(navPath)) as typeof import("../../nav");

const fleet = (...enabled: boolean[]) => ({ rows: enabled.map((on, i) => ({ engine: ["codex", "claude", "grok", "kimi"][i], enabled: on })) }) as unknown as SettingsReads["engines"];
const status = (reads: Record<string, unknown>) => settingsStatus({ engines: fleet(), ...reads } as SettingsReads);

describe("how a settings page stands", () => {
  it("says it in a few words", () => {
    assert.equal(status({ engines: fleet(true, true, true, true) }).engines, "All on");
    assert.equal(status({ engines: fleet(true, true, true, false) }).engines, "3 of 4 on");
    assert.equal(status({ engines: fleet(false, false) }).engines, "All off");
    assert.equal(status({ limits: { hard_fail: true, limit_percent: 95 } }).limits, "Stops Codex at 95%");
    assert.equal(status({ limits: { hard_fail: false, limit_percent: 80 } }).limits, "Warns at 80%");
    assert.equal(status({ updates: { enabled: true } })["settings-rollout"], "Automatic");
    assert.equal(status({ updates: { enabled: false } })["settings-rollout"], "Off");
    assert.equal(status({ connectors: { policy: { enabled: true } } }).connectors, "On");
    assert.equal(status({ connectors: { policy: { enabled: false } } }).connectors, "Off");
    assert.equal(status({ clients: { clients: [] } })["external-clients"], "None");
    assert.equal(status({ clients: { clients: [{}, {}] } })["external-clients"], "2 clients");
    assert.equal(status({ me: "Ada" }).account, "Ada");
  });

  it("counts only who can sign in and the keys that are in use, over every API", () => {
    assert.equal(status({ users: [{ active: true }, { active: false }] }).people, "1 person");
    assert.equal(status({ users: [{ active: true }, { active: true }, { active: true }] }).people, "3 people");
    assert.equal(status({ apis: { surfaces: [{ key_count: 2 }, { key_count: 0 }, { key_count: 1 }] } })["api-keys"], "3 in use");
    assert.equal(status({ apis: { surfaces: [{ key_count: 0 }] } })["api-keys"], "None in use");
  });

  it("says nothing about what the server has not said", () => {
    assert.deepEqual(Object.values(status({})).filter((value) => value !== undefined), []);
    assert.deepEqual(Object.values(status({ limits: {}, updates: {}, users: [], apis: {}, clients: {} })).filter((value) => value !== undefined), []);
  });

  it("gives every row of the index either a value or a line of at most four words", () => {
    const entries = SETTINGS_SECTIONS.flatMap((section) => section.entries);
    const stated = Object.keys(status({}));
    for (const id of stated) assert.ok(entries.some((entry) => entry.id === id), `${id} is no entry of the settings menu`);
    for (const entry of entries) if (!stated.includes(entry.id)) assert.ok(entry.description.split(" ").length <= 4, `${entry.id}: ${entry.description}`);
  });
});
