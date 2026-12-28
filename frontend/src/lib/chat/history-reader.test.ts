import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { arrayElements, chatgptConversation, claudeConversation, conversationSources, parts, readExport, zipEntries } from "./history-reader.ts";

/** A ZIP as an archiver writes it; `zip64` puts sizes and offsets into the ZIP64 records. */
function zip(files: Array<[string, string]>, { stored = false, zip64 = false } = {}): Blob {
  const chunks: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  const u = (bytes: number, value: number) => { const b = Buffer.alloc(bytes); if (bytes === 8) b.writeBigUInt64LE(BigInt(value)); else b.writeUIntLE(value, 0, bytes); return b; };
  for (const [name, content] of files) {
    const plain = Buffer.from(content), data = stored ? plain : deflateRawSync(plain), label = Buffer.from(name), method = stored ? 0 : 8;
    const local = Buffer.concat([u(4, 0x04034b50), u(2, 45), u(2, 0), u(2, method), u(4, 0), u(4, crc32(plain)), u(4, data.length), u(4, plain.length), u(2, label.length), u(2, 0), label]);
    const extra = zip64 ? Buffer.concat([u(2, 1), u(2, 24), u(8, plain.length), u(8, data.length), u(8, offset)]) : Buffer.alloc(0);
    const size = (value: number) => u(4, zip64 ? 0xffffffff : value);
    central.push(Buffer.concat([u(4, 0x02014b50), u(2, 45), u(2, 45), u(2, 0), u(2, method), u(4, 0), u(4, crc32(plain)), size(data.length), size(plain.length), u(2, label.length), u(2, extra.length), u(2, 0), u(2, 0), u(2, 0), u(4, 0), size(offset), label, extra]));
    chunks.push(local, data);
    offset += local.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end: Buffer[] = [];
  if (zip64) end.push(u(4, 0x06064b50), u(8, 44), u(2, 45), u(2, 45), u(4, 0), u(4, 0), u(8, files.length), u(8, files.length), u(8, directory.length), u(8, offset), u(4, 0x07064b50), u(4, 0), u(8, offset + directory.length), u(4, 1));
  end.push(u(4, 0x06054b50), u(2, 0), u(2, 0), u(2, zip64 ? 0xffff : files.length), u(2, zip64 ? 0xffff : files.length), u(4, zip64 ? 0xffffffff : directory.length), u(4, zip64 ? 0xffffffff : offset), u(2, 0));
  return new Blob([Buffer.concat([...chunks, directory, ...end])]);
}
const stream = (text: string, chunk: number) => {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({ start(c) { for (let at = 0; at < bytes.length; at += chunk) c.enqueue(bytes.slice(at, at + chunk)); c.close(); } });
};
const all = async <T>(items: AsyncIterable<T>) => { const out: T[] = []; for await (const item of items) out.push(item); return out; };

const claude = {
  uuid: "c-1", name: "Backups", created_at: "2025-03-01T10:00:00.000000Z", updated_at: "2025-03-02T10:00:00Z",
  chat_messages: [
    { sender: "human", created_at: "2025-03-01T10:00:00Z", content: [{ type: "text", text: "How? \"quoted\" ] } , \\ ü" }], attachments: [{ file_name: "a.log", extracted_content: "line" }, { file_name: "b.png" }] },
    { sender: "assistant", content: [{ type: "thinking", thinking: "hidden" }, { type: "tool_use", name: "x" }, { type: "text", text: "Like this." }, { type: "tool_result" }] },
  ],
};
const node = (parent: string | null, children: string[], role: string, content: object, extra: object = {}) => ({ parent, children, message: { author: { role }, create_time: 1_700_000_000, content, recipient: "all", ...extra } });
const text = (value: string) => ({ content_type: "text", parts: [value] });
const chatgpt = {
  conversation_id: "g-1", title: "Lisbon", create_time: 1_700_000_000.5, update_time: 1_700_000_100, is_archived: true, current_node: "f",
  mapping: {
    root: { parent: null, children: ["s"] },
    s: node("root", ["a"], "system", text("system prompt")),
    a: node("s", ["old", "b"], "user", { content_type: "multimodal_text", parts: [{ asset_pointer: "x" }, "Plan a trip"] }),
    old: node("a", [], "assistant", text("an answer that was replaced")),
    b: node("a", ["c"], "assistant", text("search()"), { recipient: "browser" }),
    c: node("b", ["d"], "tool", text("tool output")),
    d: node("c", ["e"], "assistant", { content_type: "thoughts", thoughts: [] }),
    e: node("d", ["f"], "assistant", { content_type: "code", text: "print(1)" }),
    f: node("e", [], "assistant", text("Go in May.\ue200cite\ue202turn0\ue201")),
  },
};

test("cuts the array into elements whatever the chunks are", async () => {
  const items = [{ a: 'x " ] } , \\', b: [1, [2]] }, { c: "ü€😀" }, 7, "s,]"];
  for (const chunk of [1, 2, 3, 7, 1000]) assert.deepEqual((await all(arrayElements(stream(`\ufeff  ${JSON.stringify(items, null, 1)}\n`, chunk)))).map((x) => JSON.parse(x)), items);
  assert.deepEqual(await all(arrayElements(stream("[]", 1))), []);
  await assert.rejects(all(arrayElements(stream('[{"a":1},{"b"', 4))), /ends in the middle/);
  await assert.rejects(all(arrayElements(stream('{"a":1}', 4))), /not an export/);
  await assert.rejects(all(arrayElements(stream('["aaaaaaaaaaaa"]', 4), 5)), /too large/);
});

test("reads deflated, stored and ZIP64 archives and finds the conversation files", async () => {
  for (const options of [{}, { stored: true }, { zip64: true }]) {
    const file = zip([["users.json", "[]"], ["data/conversations-001.json", JSON.stringify([{ ...chatgpt, conversation_id: "g-2" }])], ["data/conversations-000.json", JSON.stringify([chatgpt])]], options);
    assert.equal((await zipEntries(file)).length, 3);
    assert.equal((await conversationSources(file)).length, 2);
    assert.deepEqual((await all(readExport(file))).map((r) => r.conversation.key), ["g-1", "g-2"]);
  }
  await assert.rejects(all(readExport(zip([["memories.json", "[]"]]))), /no conversations\.json/);
  await assert.rejects(all(readExport(new Blob(['[{"other":1}]']))), /No conversations/);
  await assert.rejects(all(readExport(new Blob(["[{nope}]"]))), /not valid JSON/);
});

test("claude.ai: text blocks and attachments with text, nothing else", () => {
  const found = claudeConversation(claude)!;
  assert.equal(found.created_at, "2025-03-01T10:00:00.000Z");
  assert.deepEqual(found.messages.map((m) => [m.role, m.text]), [["user", "How? \"quoted\" ] } , \\ ü"], ["assistant", "Like this."]]);
  assert.deepEqual(found.messages[0]!.files, [{ name: "a.log", text: "line" }]);
  assert.equal(claudeConversation({ uuid: "c-2", chat_messages: [] }), null);
});

test("ChatGPT: the shown branch, without system, tools, thoughts and citation marks", () => {
  const found = chatgptConversation(chatgpt)!;
  assert.deepEqual(found.messages.map((m) => [m.role, m.text]), [["user", "Plan a trip"], ["assistant", "```\nprint(1)\n```"], ["assistant", "Go in May."]]);
  assert.equal(found.archived, true);
  assert.equal(found.created_at, new Date(1_700_000_000_500).toISOString());
  // Without a current node the newest leaf counts.
  const leaf = chatgptConversation({ ...chatgpt, current_node: undefined, mapping: { ...chatgpt.mapping, f: { ...chatgpt.mapping.f, message: { ...chatgpt.mapping.f.message, create_time: 1_800_000_000 } } } })!;
  assert.equal(leaf.messages.at(-1)!.text, "Go in May.");
  // A loop in the parents ends.
  assert.ok(chatgptConversation({ id: "g", current_node: "a", mapping: { a: node("a", [], "user", text("hi")) } }));
});

test("keeps the server's limits", async () => {
  const long = claudeConversation({ uuid: "c", name: "n".repeat(600), chat_messages: [{ sender: "human", text: "x".repeat(200_001) }] })!;
  assert.equal(long.title.length, 500);
  assert.equal(long.messages[0]!.text.length, 200_000);
  const of = (key: string, size: number) => ({ key, title: "t", created_at: "", updated_at: "", messages: [{ role: "user" as const, text: "x".repeat(size) }] });
  const skipped: string[] = [];
  async function* items() { yield of("1", 100); yield of("2", 100); yield of("big", 2000); yield of("3", 100); yield of("4", 600); }
  const sent = await all(parts(items(), (c) => skipped.push(c.key), { conversations: 2, bytes: 800 } as never));
  assert.deepEqual(sent.map((part) => part.map((c) => c.key)), [["1", "2"], ["3"], ["4"]]);
  assert.deepEqual(skipped, ["big"]);
});

test("says when something was cut to the server's limits, and only then", async () => {
  const chat = (uuid: string, text: string) => ({ uuid, name: uuid, chat_messages: [{ sender: "human", text, created_at: "2026-01-01T00:00:00Z" }] });
  const file = new Blob([JSON.stringify([chat("long", "a".repeat(200_001)), chat("short", "hello")])]);
  const read: Array<[string, boolean]> = [];
  for await (const { conversation, shortened } of readExport(file)) read.push([conversation.key, shortened]);
  assert.deepEqual(read, [["long", true], ["short", false]]);
});
