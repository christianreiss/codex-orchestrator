import assert from "node:assert/strict";
import { describe, it } from "node:test";

const documentsModule: string = "./documents-model.ts";
const { documentRows, parseKind, readingOf, savedMeanwhile } = (await import(documentsModule)) as typeof import("./documents-model");
const clientModule: string = "#lib/api/client.ts";
const { ApiError } = (await import(clientModule)) as typeof import("#lib/api/client.ts");

const note = { id: 1, header: "Rollout note", body: "Review the runner\n\nbefore widening.", updated_at: "2026-08-02T08:00:00Z" } as never;
const file = { id: 4, stored_name: "docs/rollout.md", description: null, mime_type: "text/markdown", size_bytes: 12, updated_at: "2026-08-03T08:00:00Z" };

describe("a project's documents", () => {
  it("lists notes and files together, newest first, and by kind", () => {
    assert.deepEqual(documentRows([note], [file], "all", "").map((row) => row.key), ["file:4", "note:1"]);
    assert.deepEqual(documentRows([note], [file], "notes", "").map((row) => row.summary), ["Review the runner before widening."]);
    assert.deepEqual(["files", "notes", "other", null].map(parseKind), ["files", "notes", "all", "all"]);
  });

  it("finds a document by name, summary or type", () => {
    assert.deepEqual(documentRows([note], [file], "all", "widening").map((row) => row.key), ["note:1"]);
    assert.deepEqual(documentRows([note], [file], "all", "MARKDOWN").map((row) => row.key), ["file:4"]);
  });

  it("reads Markdown, text and pictures, and says when the server sent something else", () => {
    const stored = (over: object) => readingOf({ ...file, content: "YQ==", content_encoding: "utf8", ...over });
    assert.equal(stored({}), "markdown");
    assert.equal(stored({ stored_name: "openapi.yaml", mime_type: "application/yaml" }), "text");
    assert.equal(stored({ content_encoding: "base64", mime_type: "image/png" }), "image");
    assert.equal(stored({ content_encoding: "base64", mime_type: "image/svg+xml" }), "bytes");
    assert.equal(stored({ content_encoding: "rot13" }), null);
    assert.equal(stored({ content: undefined }), null);
  });

  it("tells a save that came too late from every other refusal, and when the other one was", () => {
    const refusal = (status: number, code: string, body?: unknown) => savedMeanwhile(new ApiError({ status, code, message: "x", body }));
    assert.deepEqual(refusal(409, "project_note_conflict", { updated_at: "2026-08-04T08:00:00Z" }), { at: "2026-08-04T08:00:00Z" });
    assert.deepEqual(refusal(409, "project_file_conflict"), { at: null });
    assert.equal(refusal(404, "note_not_found"), null);
    assert.equal(savedMeanwhile(new Error("offline")), null);
    assert.equal(savedMeanwhile(null), null);
  });
});
