import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const modulePath: string = "./claim-words.ts";
const { claimedThings, claimHolder, claimWord } = (await import(modulePath)) as typeof import("./claim-words");
const fixturesPath: string = "../../agents/test-fixtures.ts";
const { agent } = (await import(fixturesPath)) as typeof import("../../agents/test-fixtures");

describe("a resource claim in words", () => {
  it("names each kind of thing and which one is held", () => {
    assert.deepEqual(claimedThings([
      { kind: "path", host_id: 3, path: "/srv/app" },
      { kind: "git", host_id: 3, common_dir: "/srv/app/.git", branch: "main" },
      { kind: "git", host_id: 3, common_dir: "/srv/other/.git" },
      { kind: "service", host_id: 3, service: "nginx" },
      { kind: "remote", fqdn: "lab.example.test", service: "vm:debian" },
    ]), [
      { kind: "Folder", target: "/srv/app" },
      { kind: "Repository", target: "/srv/app/.git, main" },
      { kind: "Repository", target: "/srv/other/.git" },
      { kind: "Service", target: "nginx" },
      { kind: "Remote service", target: "vm:debian on lab.example.test" },
    ]);
  });

  it("keeps a kind it does not know and drops what names nothing", () => {
    assert.deepEqual(claimedThings([{ kind: "disk", path: "/dev/sda" }, { kind: "path" }, null, "x"]), [{ kind: "disk", target: "/dev/sda" }]);
    assert.deepEqual(claimedThings(null), []);
  });

  it("names the holder, also one that has gone, and its host where the room does not", () => {
    const sessions = [agent("a", { launch_name: "Raffaela" }), agent("b", { launch_name: "Britta", host: undefined, host_id: 7, ended_at: "2026-10-11T12:00:00Z" })];
    assert.equal(claimHolder("a", sessions, "project"), "Raffaela on build-02");
    assert.equal(claimHolder("a", sessions, "host"), "Raffaela");
    assert.equal(claimHolder("b", sessions, "project"), "Britta on host 7");
    assert.equal(claimHolder("unknown", sessions, "project"), "");
  });

  it("says the state in a word, also one it does not know", () => {
    assert.equal(claimWord("active"), "Held");
    assert.equal(claimWord("uncertain"), "Unclear");
    assert.equal(claimWord("being_moved"), "Being moved");
  });
});
