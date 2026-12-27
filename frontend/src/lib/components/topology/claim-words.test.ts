import assert from "node:assert/strict";
import { describe, it } from "node:test";

const modulePath: string = "./claim-words.ts";
const { claimedThings, claimWord } = (await import(modulePath)) as typeof import("./claim-words");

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

  it("says the state in a word, also one it does not know", () => {
    assert.equal(claimWord("active"), "Held");
    assert.equal(claimWord("uncertain"), "Unclear");
    assert.equal(claimWord("being_moved"), "Being moved");
  });
});
