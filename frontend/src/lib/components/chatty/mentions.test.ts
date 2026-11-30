import assert from "node:assert/strict";
import { describe, it } from "node:test";

const modulePath: string = "./mentions.ts";
const { activeMentions, insertMention, mentionMatches, mentionPayload, mentionToken, removeMention, MAX_MENTIONS } = (await import(modulePath)) as typeof import("./mentions");

const hosts = [
  { kind: "host" as const, id: "8", label: "web01.example.org" },
  { kind: "host" as const, id: "9", label: "web012.example.org" },
  { kind: "host" as const, id: "3", label: "build-web01" },
  { kind: "account" as const, id: "4", label: "Claude Max" },
];

describe("Chatty mentions", () => {
  it("finds the @ token at the caret, only at a word start", () => {
    assert.deepEqual(mentionToken("Is @web0", 8), { start: 3, query: "web0" });
    assert.deepEqual(mentionToken("@", 1), { start: 0, query: "" });
    assert.equal(mentionToken("mail me@example.org", 19), null);
    assert.equal(mentionToken("@web01 is ", 10), null);
  });
  it("puts the nearest match first and reports what is cut off", () => {
    assert.deepEqual(mentionMatches("web01", hosts).items.map((m) => m.id), ["8", "9", "3"]);
    assert.deepEqual(mentionMatches("claude", hosts).items.map((m) => m.id), ["4"]);
    const many = Array.from({ length: 12 }, (_, i) => ({ kind: "host" as const, id: String(i), label: `h${i}` }));
    assert.deepEqual([mentionMatches("h", many).items.length, mentionMatches("h", many).more], [8, 4]);
  });
  it("inserts, tracks and removes mentions in the draft", () => {
    const token = mentionToken("Check @web0 now", 11)!;
    const { text, caret } = insertMention("Check @web0 now", token, "web01.example.org");
    assert.equal(text, "Check @web01.example.org now");
    assert.equal(caret, "Check @web01.example.org ".length);
    const chosen = [hosts[0]!, hosts[0]!, hosts[3]!];
    assert.deepEqual(activeMentions(text, chosen).map((m) => m.id), ["8"]);
    assert.equal(removeMention(text, hosts[0]!), "Check now");
    assert.deepEqual(mentionPayload([hosts[0]!]), [{ kind: "host", id: "8" }]);
    const six = Array.from({ length: 6 }, (_, i) => ({ kind: "host" as const, id: String(i), label: `h${i}` }));
    assert.equal(activeMentions(six.map((m) => `@${m.label}`).join(" "), six).length, MAX_MENTIONS);
  });
});
