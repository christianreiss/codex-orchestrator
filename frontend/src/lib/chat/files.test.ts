import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Message, Part } from "../api/chat";

const files = "./files.ts";
const parts = "./parts.ts";
const { documentLanguage, guessKind, isolated, languageOf, sealsPreview } = (await import(files)) as typeof import("./files");
const markdown = "./markdown.ts";
const { renderBlock } = (await import(markdown)) as typeof import("./markdown");
const { codeLabel, conversationFiles, groupParts, modeOf, newDocument, panelWidth, questionLine, researchLine } = (await import(parts)) as typeof import("./parts");

const code = (id: string, state: "ok" | "failed" | "running" = "ok"): Part => ({ type: "code", id, language: "python", code: "x", output: null, state });
const file = (id: string) => ({ id, name: `${id}.csv`, media_type: "text/csv", size_bytes: 1, kind: "table" as const });
const doc = (id: string): Part => ({ type: "document", document: { id, title: id, kind: "markdown", language: null, version: 1 } });
const message = (id: string, list: Part[], attached: ReturnType<typeof file>[] = []) => ({ id, parts: list, files: attached }) as unknown as Message;

describe("parts", () => {
  it("groups programs and files that came together", () => {
    const groups = groupParts([code("a"), code("b"), { type: "text", text: "t" }, { type: "file", file: file("f") }, { type: "file", file: file("g") }, code("c")]);
    assert.deepEqual(groups.map((g) => [g.type, g.at, g.length]), [["codes", 0, 2], ["part", 2, 1], ["files", 3, 2], ["codes", 5, 1]]);
  });

  it("says what ran and how it went", () => {
    assert.equal(codeLabel([{ state: "running" }]), "Running a program");
    assert.equal(codeLabel([{ state: "failed" }]), "Ran a program: failed");
    assert.equal(codeLabel([{ state: "ok" }, { state: "running" }]), "Running 2 programs");
    assert.equal(codeLabel([{ state: "ok" }, { state: "failed" }]), "Ran 2 programs: 1 failed");
  });

  it("finds a document that is new to the conversation and was not offered before", () => {
    const messages = [message("1", [doc("old")]), message("2", [doc("old"), doc("new")])];
    assert.equal(newDocument(messages, "2", new Set())?.id, "new");
    assert.equal(newDocument(messages, "2", new Set(["new"])), null);
    assert.equal(newDocument(messages, "gone", new Set()), null);
  });

  it("lists every file once, the newest first", () => {
    const found = conversationFiles([message("1", [], [file("mine")]), message("2", [{ type: "file", file: file("made") }, { type: "file", file: file("made") }])]);
    assert.deepEqual(found.map((f) => [f.id, f.made]), [["made", true], ["mine", false]]);
  });

  it("keeps the panel and the conversation usable", () => {
    assert.equal(panelWidth(null, 1200), 600);
    assert.equal(panelWidth(2000, 1200), 840);
    assert.equal(panelWidth(10, 1200), 360);
    assert.equal(panelWidth(500, 500), 360);
  });
});

describe("research", () => {
  const question = (state: "waiting" | "running" | "done" | "failed", pages: number) => ({ question: "q", state, pages, findings: 1 });
  const part = (state: "planning" | "searching" | "writing" | "done" | "failed", pages = [9, 5]) =>
    ({ type: "research" as const, id: "r", title: "t", state, sources: 23, questions: pages.map((n) => question("running", n)) });

  it("says where it stands in one line", () => {
    assert.equal(researchLine(part("planning", []), true), "Planning");
    assert.equal(researchLine(part("searching"), true), "Searching, 14 pages read");
    assert.equal(researchLine(part("searching", [1]), true), "Searching, 1 page read");
    assert.equal(researchLine(part("writing"), true), "Writing the report");
    assert.equal(researchLine(part("done"), false), "Done, 23 sources");
    assert.equal(researchLine(part("searching"), false), "Did not finish");
    assert.equal(researchLine(part("failed"), true), "Did not finish");
    assert.equal(questionLine(question("waiting", 0)), "waiting");
    assert.equal(questionLine(question("failed", 2)), "2 pages, 1 finding, failed");
  });

  it("is asked again as a research", () => {
    assert.equal(modeOf({ parts: [part("done")] }), "research");
    assert.equal(modeOf({ parts: [] }), "chat");
    assert.equal(modeOf(undefined), "chat");
  });

  it("raises its citations and keeps the address on hover", () => {
    const html = renderBlock("Fast [\\[3\\]](<https://example.org/a>) and [a link](https://example.org/b).").html;
    assert.match(html, /<sup class="chat-cite"><a href="https:\/\/example\.org\/a" title="https:\/\/example\.org\/a"[^>]*>\[3\]<\/a><\/sup>/);
    assert.equal(html.match(/<sup/g)?.length, 1);
  });
});

describe("files", () => {
  it("guesses a kind until the server has said it", () => {
    assert.equal(guessKind("a.PNG", "image/png"), "image");
    assert.equal(guessKind("data.csv", ""), "table");
    assert.equal(guessKind("run.sh", ""), "text");
    assert.equal(guessKind("x.bin", "application/octet-stream"), "other");
  });

  it("knows the language to colour and which documents are isolated", () => {
    assert.equal(languageOf("main.py"), "python");
    assert.equal(languageOf("notes"), "");
    assert.equal(documentLanguage("code", "Python"), "python");
    assert.equal(documentLanguage("react", null), "javascript");
    assert.deepEqual(["markdown", "code", "html", "svg", "react", "mermaid"].map((k) => isolated(k as never)), [false, false, true, true, true, true]);
  });

  it("knows which browser keeps a preview from the network", () => {
    const chromium = (version: string) => ({ navigator: { userAgentData: { brands: [{ brand: "Not_A Brand", version: "999" }, { brand: "Chromium", version }] } } });
    assert.deepEqual([{}, { navigator: {} }, chromium("151"), chromium("152"), { ConnectionAllowlistViolationReportBody: 1 }].map((scope) => sealsPreview(scope)), [false, false, false, true, true]);
  });
});
