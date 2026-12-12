import assert from "node:assert/strict";
import { describe, it } from "node:test";

// See format.test.ts: the variable hides the ".ts" extension from TypeScript.
const cliVersionModule: string = "./cli-version.ts";
const { supportsCli, withCliFloor, blockedModelsNote } = (await import(cliVersionModule)) as typeof import("./cli-version");

describe("supportsCli", () => {
  it("compares each part as a number", () => {
    assert.equal(supportsCli("0.159.0", "0.159.0"), true);
    assert.equal(supportsCli("0.158.9", "0.159.0"), false);
    assert.equal(supportsCli("0.177.10", "0.177.9"), true);
    assert.equal(supportsCli("1.0.0", "0.177.1"), true);
    assert.equal(supportsCli("2.0.999", "2.1.0"), false);
  });

  it("treats a prerelease of the floor as older, a prerelease of a later version as newer", () => {
    assert.equal(supportsCli("0.177.1-alpha.2", "0.177.1"), false);
    assert.equal(supportsCli("0.178.0-alpha.1", "0.177.1"), true);
  });

  it("finds the version inside a CLI's own version line", () => {
    assert.equal(supportsCli("codex-cli 0.177.3", "0.177.1"), true);
    assert.equal(supportsCli("2.1.320 (Claude Code)", "2.1.321"), false);
  });

  it("needs a readable version only when there is a floor", () => {
    assert.equal(supportsCli(null, "0.159.0"), false);
    assert.equal(supportsCli("unknown", "0.159.0"), false);
    assert.equal(supportsCli(null, undefined), true);
  });
});

describe("blocked models", () => {
  const floors: Record<string, string> = { sol: "0.166.0", terra: "0.159.0", astra: "0.177.1" };
  const options = [{ label: "Sol", value: "sol" }, { label: "Terra", value: "terra" }, { label: "Luna", value: "luna" }, { label: "Astra", value: "astra" }];
  const at = (version: string | null) => withCliFloor(options, version, (model) => floors[model]);

  it("names only the models this version cannot run, each with its own floor", () => {
    assert.equal(blockedModelsNote(at("0.159.0"), "Codex CLI"), "Needs a newer Codex CLI than this host reports: Sol (0.166.0), Astra (0.177.1).");
    assert.equal(blockedModelsNote(at("0.170.0"), "Codex CLI"), "Needs a newer Codex CLI than this host reports: Astra (0.177.1).");
    assert.equal(blockedModelsNote(at("0.177.1"), "Codex CLI"), null);
  });

  it("disables exactly the models it names", () => {
    assert.deepEqual(at("0.170.0").filter((option) => option.disabled).map((option) => option.value), ["astra"]);
    assert.deepEqual(at(null).filter((option) => option.disabled).map((option) => option.value), ["sol", "terra", "astra"]);
  });
});
