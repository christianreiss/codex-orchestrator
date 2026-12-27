import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  IncompleteAnswerError,
  expectArtifacts,
  expectCommunicatorApi,
  expectCompanionDevices,
  expectConnections,
  expectConnectorConfig,
  expectDaemonHosts,
  expectMessages,
  expectModelDefaults,
  expectModelTiers,
  expectSearchPage,
  expectServerRetention,
  expectSkills,
  expectSpeechInput,
  expectTopology,
} from "./answer-shape.ts";

// Every console section that reads a nested field of its answer checks the
// answer in its query function: an incomplete one becomes the section's error
// state instead of an exception that takes the page down.

const counts = { observed: 1, below_min: 0, below_current: 0, at_current: 1, unreported: 0 };
const complete = {
  topology: { server: { label: "api" }, counts: { agents: 0 }, communicators: [], agents: [], recent_disconnects: [] },
  modelTiers: { levels: [], models: [], updated_at: null },
  speechInput: { engines: { codex: { global: true, override: null, enabled: true } } },
  serverRetention: { policy: { audit_days: 14 }, revision: "r", limits: {}, fixed: { git_days: 7 }, obligations: [], run: null },
  communicatorApi: { api_version: 3, min_api: 2, clients: { hosts: counts, communicators: counts } },
  daemonHosts: { hosts: [] },
  modelDefaults: { engine: "codex", model: "m", reasoning_effort: null, catalog: [] },
  messages: { messages: [] },
  searchPage: { results: [], next_cursor: null, truncated: false, scanned: 0 },
  companionDevices: { devices: [], push_configured: true },
  connectorConfig: { ready: true, policy: { enabled: true, providers: {}, ceiling: { categories: {} } }, hosts: [], projects: [], catalog: [] },
  connections: { connections: [] },
  skills: { skills: [] },
  artifacts: { kind: "command", artifacts: [] },
};
const checks = {
  topology: expectTopology,
  modelTiers: expectModelTiers,
  speechInput: expectSpeechInput,
  serverRetention: expectServerRetention,
  communicatorApi: expectCommunicatorApi,
  daemonHosts: expectDaemonHosts,
  modelDefaults: expectModelDefaults,
  messages: expectMessages,
  searchPage: expectSearchPage,
  companionDevices: expectCompanionDevices,
  connectorConfig: expectConnectorConfig,
  connections: expectConnections,
  skills: expectSkills,
  artifacts: expectArtifacts,
} as const;
// The fields each section dereferences; a nested path removes the leaf only.
const required: Record<keyof typeof checks, string[]> = {
  topology: ["server", "counts", "communicators", "agents", "recent_disconnects"],
  modelTiers: ["levels", "models"],
  speechInput: ["engines", "engines.codex"],
  serverRetention: ["policy", "limits", "fixed"],
  communicatorApi: ["clients", "clients.hosts", "clients.communicators"],
  daemonHosts: ["hosts"],
  modelDefaults: ["catalog"],
  messages: ["messages"],
  searchPage: ["results"],
  companionDevices: ["devices"],
  connectorConfig: ["policy", "policy.providers", "policy.ceiling", "policy.ceiling.categories", "hosts", "projects", "catalog"],
  connections: ["connections"],
  skills: ["skills"],
  artifacts: ["artifacts"],
};

function without(value: unknown, path: string): unknown {
  const copy = structuredClone(value) as Record<string, unknown>;
  const parts = path.split(".");
  let at = copy;
  for (const part of parts.slice(0, -1)) at = at[part] as Record<string, unknown>;
  delete at[parts.at(-1)!];
  return copy;
}

describe("answer shape", () => {
  for (const name of Object.keys(checks) as Array<keyof typeof checks>) {
    it(`${name}: passes a complete answer through unchanged`, () => {
      const answer = complete[name];
      assert.equal(checks[name](answer), answer);
    });
    it(`${name}: refuses an empty answer`, () => {
      assert.throws(() => checks[name]({}), IncompleteAnswerError);
      assert.throws(() => checks[name](null), IncompleteAnswerError);
      assert.throws(() => checks[name]([]), IncompleteAnswerError);
    });
    for (const path of required[name]) {
      it(`${name}: refuses an answer without ${path}`, () => {
        assert.throws(() => checks[name](without(complete[name], path)), (error: unknown) =>
          error instanceof IncompleteAnswerError && error.message.includes(path));
      });
    }
  }

  it("refuses a field of the wrong kind", () => {
    assert.throws(() => expectModelTiers({ levels: [], models: {} }), IncompleteAnswerError);
    assert.throws(() => expectTopology({ ...complete.topology, server: [] }), IncompleteAnswerError);
    assert.throws(() => expectServerRetention({ ...complete.serverRetention, fixed: null }), IncompleteAnswerError);
  });

  it("names the section in its message", () => {
    assert.throws(() => expectCommunicatorApi({}), /communicator API level/);
  });
});
