/** What the page makes of an answer's parts: which belong together, which document is new, which files there are. */
import type { DocumentRef, FileRef, Message, Mode, Part, ResearchPart } from "../api/chat.ts";

export type CodePart = Extract<Part, { type: "code" }>;
export type Group =
  | { type: "part"; at: number; length: 1; part: Part }
  | { type: "codes"; at: number; length: number; parts: CodePart[] }
  | { type: "files"; at: number; length: number; files: FileRef[] };

/** Programs that ran one after another are one line; files that came together are one set of cards. */
export function groupParts(parts: Part[]): Group[] {
  const groups: Group[] = [];
  parts.forEach((part, at) => {
    const last = groups.at(-1);
    if (part.type === "code") {
      if (last?.type === "codes") { last.parts.push(part); last.length++; }
      else groups.push({ type: "codes", at, length: 1, parts: [part] });
    } else if (part.type === "file") {
      if (last?.type === "files") { last.files.push(part.file); last.length++; }
      else groups.push({ type: "files", at, length: 1, files: [part.file] });
    } else groups.push({ type: "part", at, length: 1, part });
  });
  return groups;
}

export function codeLabel(runs: Array<Pick<CodePart, "state">>): string {
  const running = runs.some((run) => run.state === "running");
  const failed = runs.filter((run) => run.state === "failed").length;
  if (runs.length === 1) return running ? "Running a program" : failed ? "Ran a program: failed" : "Ran a program";
  return `${running ? "Running" : "Ran"} ${runs.length} programs${!running && failed ? `: ${failed} failed` : ""}`;
}

/**
 * The document the running answer brought into the conversation, unless it was offered before. A change of a
 * document an earlier message holds is not a new one.
 */
export function newDocument(messages: Message[], running: string, offered: ReadonlySet<string>): DocumentRef | null {
  const answer = messages.find((m) => m.id === running);
  if (!answer) return null;
  const known = new Set(messages.filter((m) => m.id !== running).flatMap((m) => m.parts.flatMap((p) => (p.type === "document" ? [p.document.id] : []))));
  for (const part of answer.parts) if (part.type === "document" && !known.has(part.document.id) && !offered.has(part.document.id)) return part.document;
  return null;
}

/** Every file of the shown conversation, the newest first, each once. */
export function conversationFiles(messages: Message[]): Array<FileRef & { made: boolean }> {
  const found = new Map<string, FileRef & { made: boolean }>();
  for (const message of messages) {
    for (const file of message.files) found.set(file.id, { ...file, made: false });
    for (const part of message.parts) if (part.type === "file") found.set(part.file.id, { ...part.file, made: true });
  }
  return [...found.values()].reverse();
}

const counted = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** One plain line for where a research stands. `running` false with work left open means it never got there. */
export function researchLine(research: ResearchPart, running: boolean): string {
  if (research.state === "done") return `Done, ${counted(research.sources, "source")}`;
  if (research.state === "failed" || !running) return "Did not finish";
  if (research.state === "planning") return "Planning";
  if (research.state === "writing") return "Writing the report";
  const pages = research.questions.reduce((sum, q) => sum + q.pages, 0);
  return pages ? `Searching, ${counted(pages, "page")} read` : "Searching";
}
export const questionLine = (q: ResearchPart["questions"][number]): string =>
  q.state === "waiting" ? "waiting" : `${counted(q.pages, "page")}, ${counted(q.findings, "finding")}${q.state === "failed" ? ", failed" : ""}`;

/** Asking again for an answer that was a research is a research again. */
export const modeOf = (answer: Pick<Message, "parts"> | undefined): Mode => (answer?.parts.some((p) => p.type === "research") ? "research" : "chat");

export const PANEL_MIN = 360;
/** The panel's width inside `available` pixels: both sides keep their minimum; without a choice it takes half. */
export function panelWidth(wanted: number | null, available: number): number {
  return Math.round(Math.max(PANEL_MIN, Math.min(wanted ?? available / 2, available - PANEL_MIN)));
}
