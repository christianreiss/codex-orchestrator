import type { WorkflowDocument, WorkflowRun } from "../../api/workflows";
export const statusLabel = (value: string | null | undefined) => value ? value.replaceAll("_", " ").replace(/^./, c => c.toUpperCase()) : "Not recorded";
/** An agent of a run as people know it: its name, its engine and where it runs. */
export function memberOf(run: Pick<WorkflowRun, "members">, addressId: string): { name: string; engine?: string; host?: string } {
  const member = run.members.find((entry) => entry.address_id === addressId);
  return { name: member?.name ?? member?.display_name ?? member?.agent_address ?? `agent:${addressId}`, engine: member?.engine, host: member?.fqdn ?? undefined };
}
/** Mirrors the server's `WORKFLOW_LIMITS` and field limits (api/src/services/workflows/contract.ts). */
export const WORKFLOW_LIMITS = { tasks: 200, knowledge: 100, inputs: 64, criteria: 100, options: 100, name: 255, textBytes: 64 * 1024, documentBytes: 512 * 1024, uri: 2048 } as const;
/** The server's create rule (`api/src/services/workflows/contract.ts`), which the wrapper's tool schema repeats. */
export const WORKFLOW_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const bytes = (value: string) => new TextEncoder().encode(value).length;
/** True when `value` is an http(s) URL with a host, as the server insists. */
function webUriParses(value: string) { try { return Boolean(new URL(value).hostname); } catch { return false; } }
/** One item per line: a trailing or empty line is not an item. */
export const nonBlankLines = (items: string[]) => items.filter(line => line.trim() !== "");
/** Drops blank lines from the line-per-item fields before the draft is checked or sent. */
export function dropBlankLines(document: WorkflowDocument) {
  for (const task of document.tasks) task.acceptance_criteria = nonBlankLines(task.acceptance_criteria);
  for (const input of document.inputs) if (input.options) input.options = nonBlankLines(input.options);
}
export function formatDuration(seconds: number) {
  const total = Math.max(0, Math.floor(seconds)), h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  return h ? `${h} h ${m} min` : m >= 10 ? `${m} min` : m ? `${m} min ${s} sec` : `${s} sec`;
}
/**
 * One look at the earliest future instant in `dueAts` (D-20): a coordinator's
 * absence turns into an operator task by time alone, which no event reports.
 * Not a poll: nothing is scheduled without such an instant. Returns the cleanup.
 */
export function recheckAt(dueAts: readonly (string | null | undefined)[] | undefined, refetch: () => unknown, now = Date.now()): (() => void) | undefined {
  const due = (dueAts ?? []).map((at) => (at ? Date.parse(at) : NaN)).filter((at) => Number.isFinite(at) && at > now);
  if (!due.length) return undefined;
  const timer = setTimeout(() => void refetch(), Math.min(...due) - now + 1_000);
  return () => clearTimeout(timer);
}
/** A run canceled before execution (D-21): completed, outcome canceled, never started. */
export const canceledBeforeExecution = (run: { status: string; outcome: string | null; started_at?: string | null }): boolean =>
  run.status === "completed" && run.outcome === "canceled" && !run.started_at;
const issueLabel = (seg: string[]) => {
  const n = Number(seg[1]) + 1;
  if (seg[0] === "tasks" && seg.length > 2) return `Task ${n} ${seg[2].replaceAll("_", " ")}`;
  if (seg[0] === "inputs" && seg.length > 2) return `Input ${n} ${seg[2]}`;
  if (seg[0] === "knowledge" && seg.length > 2) return `Source ${n} ${seg.slice(2).join(" ").replaceAll("_", " ")}`;
  return seg.join(" ").replaceAll("_", " ");
};
/**
 * Maps the server's "document.<path>: <message>; …" validation message onto the editor's field ids,
 * so each correction sits beside its field. Issues without a field stay in the save error.
 */
export function mapServerIssues(message: string, document: WorkflowDocument): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of message.split("; ")) {
    const match = /^([A-Za-z0-9_.-]+): (.+)$/.exec(part);
    if (!match) continue;
    const [, path, text] = match, seg = path.split(".");
    let key: string | undefined;
    if (seg[0] === "slug" || seg[0] === "reason") key = seg[0];
    else if (seg[0] === "document") {
      const [, area, index, field] = seg, i = Number(index);
      if (area === "title" || area === "summary") key = area;
      else if (area === "goal") key = field === "statement" || index === "statement" ? "goal" : "criteria";
      else if (area === "tasks") key = document.tasks[i] ? `task-${document.tasks[i].id}` : "tasks";
      else if (area === "inputs") key = `input-${field === "label" ? "label" : field === "options" ? "options" : field === "default" ? "default" : "key"}-${i}`;
      else if (area === "knowledge") key = `source-${field === "reference" ? "uri" : field === "required_check" ? "applicability" : "title"}-${i}`;
      if (key && !out[key]) out[key] = `${statusLabel(issueLabel(seg.slice(1)))}: ${text}`;
      continue;
    }
    if (key && !out[key]) out[key] = `${statusLabel(seg[0])}: ${text}`;
  }
  return out;
}
/** What to tell the operator when a run control or recovery is refused. */
export function controlErrorText(code: string | undefined, message: string) {
  const advice = (() => {
    switch (code) {
      case "workflow_run_version_conflict": return "The run changed while you were looking at it. Reload the run, review it and repeat the control.";
      case "agent_messaging_binding_stale": return "That agent is not connected now. Pick a connected agent.";
      case "workflow_wrapper_outdated": return "That agent needs a cxx update before it can take part in workflows. Pick another agent or update it.";
      case "workflow_binding_changed": return "That agent started a new session since you picked it. Reload the run and pick it again.";
      case "workflow_member_has_claims": return "An earlier process of that agent is still connected and holds a task claim. Wait until it disconnects, or pick another agent.";
      case "workflow_target_unavailable": return "That agent cannot receive the message right now. Pick a connected agent.";
      default: return "";
    }
  })();
  return advice ? `${message.replace(/\.$/, "")}. ${advice}` : message;
}
export function safeWorkflowUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (/^\/admin(?:\/|\?|$)/.test(value)) return value;
  try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) ? url.href : null; } catch { return null; }
}
/** The look of a link that stands alone: under a finger its area is 44 px high, and nothing around it moves. */
export const LONE_LINK = "link relative inline-grid [overflow-wrap:anywhere] pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-3";
/** An answer as people say it. */
export const answerWords = (value: unknown) => (value === undefined || value === null || value === "" ? "Not answered" : typeof value === "boolean" ? (value ? "Yes" : "No") : typeof value === "object" ? JSON.stringify(value, null, 2) : String(value));
export const displayValue = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "Not recorded";
export const factLabel = (key: string) => key.replaceAll("_", " ").replace(/^./, c => c.toUpperCase()).replace(/\b(fqdn|ip|ipam|os|ipa|mac|dns|ram|ssh|url|uuid|id|ipv6|vcpus|gib|sha256)\b/gi, word => ({ vcpus: "vCPUs", ipv6: "IPv6", gib: "GiB" }[word.toLowerCase()] ?? word.toUpperCase()));
export const newWorkflowDocument = (): WorkflowDocument => ({ schema_version: 1, title: "", summary: "", goal: { statement: "", success_criteria: [{ id: "criterion-1", text: "" }] }, inputs: [], tasks: [{ id: "task-1", title: "", instructions: "", acceptance_criteria: [""], depends_on: [], knowledge_ids: [] }], knowledge: [] });
/** A commit or another digest: hexadecimal, too long to be a word, with letters and digits in it. */
export const isHash = (value: unknown): boolean => typeof value === "string" && /^(?=.*\d)(?=.*[a-f])[\da-f]{7,64}$/.test(value);
/** What kind of answer a question takes, for people. */
export const INPUT_WORDS = { string: "Text", number: "Number", boolean: "Yes or no", enum: "One of a list" } as const;
/** When a task is done if its author says nothing else; the server wants at least one criterion. */
export const TASK_DONE = "Everything the instructions ask for is done.";
/** What a task waits for, by the numbers beside the tasks: "after 2 and 3". The first one, and one that follows the task above it, need no words. */
export function afterWords(tasks: readonly { id: string; depends_on?: string[] }[], index: number): string {
  const numbers = (tasks[index]?.depends_on ?? []).map((id) => tasks.findIndex((task) => task.id === id) + 1).filter((n) => n > 0).sort((a, b) => a - b);
  if (!numbers.length) return index === 0 ? "" : "can start right away";
  if (numbers.length === 1 && numbers[0] === index) return "";
  return `after ${numbers.length > 1 ? `${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)}` : numbers[0]}`;
}
/** A slug from a title: what the author would type, within the server's rule. */
export const slugFrom = (title: string) => title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64).replace(/-+$/, "");
export function moveTask(document: WorkflowDocument, index: number, delta: number): WorkflowDocument {
  const tasks = [...document.tasks], other = index + delta;
  if (other < 0 || other >= tasks.length) return document;
  [tasks[index], tasks[other]] = [tasks[other], tasks[index]];
  return { ...document, tasks };
}
export function validateDraft(document: WorkflowDocument): Record<string, string> {
  const errors: Record<string, string> = {};
  const L = WORKFLOW_LIMITS;
  if (!document.title.trim()) errors.title = "Enter a workflow title.";
  else if (document.title.length > L.name) errors.title = `Keep the title within ${L.name} characters.`;
  if (bytes(document.summary) > L.textBytes) errors.summary = "Keep the summary within 64 KiB.";
  if (!document.goal.statement.trim()) errors.goal = "Describe the one goal this workflow achieves.";
  else if (bytes(document.goal.statement) > L.textBytes) errors.goal = "Keep the goal within 64 KiB.";
  if (!document.goal.success_criteria.length || document.goal.success_criteria.some(c => !c.text.trim())) errors.criteria = "Describe at least one verifiable success criterion.";
  else if (document.goal.success_criteria.length > L.criteria) errors.criteria = `Use at most ${L.criteria} success criteria.`;
  else if (document.goal.success_criteria.some(c => bytes(c.text) > L.textBytes)) errors.criteria = "Keep each success criterion within 64 KiB.";
  if (!document.tasks.length) errors.tasks = "Add at least one task.";
  else if (document.tasks.length > L.tasks) errors.tasks = `Use at most ${L.tasks} tasks.`;
  if (document.inputs.length > L.inputs) errors.inputs = `Use at most ${L.inputs} questions.`;
  if (document.knowledge.length > L.knowledge) errors.knowledge = `Use at most ${L.knowledge} knowledge sources.`;
  const ids = new Set(document.tasks.map(t => t.id));
  if (ids.size !== document.tasks.length) errors.tasks = "Task IDs must be unique.";
  const visiting = new Set<string>(), visited = new Set<string>();
  const walk = (id: string): boolean => {
    if (visiting.has(id)) return false;
    if (visited.has(id)) return true;
    visiting.add(id);
    for (const dep of document.tasks.find(t => t.id === id)?.depends_on ?? []) if (!ids.has(dep) || !walk(dep)) return false;
    visiting.delete(id); visited.add(id); return true;
  };
  if (document.tasks.some(t => !walk(t.id))) errors.tasks = "Dependencies must refer to existing tasks and cannot form a cycle.";
  for (const task of document.tasks) {
    const problems: string[] = [];
    if (!task.title.trim()) problems.push("Enter a title.");
    else if (task.title.length > L.name) problems.push(`Keep the title within ${L.name} characters.`);
    if (!task.instructions.trim()) problems.push("Enter instructions.");
    else if (bytes(task.instructions) > L.textBytes) problems.push("Keep the instructions within 64 KiB.");
    if (!task.acceptance_criteria.length || task.acceptance_criteria.some(c => !c.trim())) problems.push("Enter at least one acceptance criterion, without empty lines.");
    else if (task.acceptance_criteria.length > L.criteria) problems.push(`Use at most ${L.criteria} acceptance criteria.`);
    else if (task.acceptance_criteria.some(c => bytes(c) > L.textBytes)) problems.push("Keep each acceptance criterion within 64 KiB.");
    if (problems.length) errors[`task-${task.id}`] = `Task “${(task.title.trim() || task.id).slice(0, 40)}”: ${problems.join(" ")}`;
  }
  const keys = new Set<string>();
  document.inputs.forEach((input, i) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(input.key) || keys.has(input.key)) errors[`input-key-${i}`] = "Input keys must be unique identifiers (up to 64 letters, digits, underscores or hyphens).";
    keys.add(input.key);
    if (!input.label.trim()) errors[`input-label-${i}`] = "Enter a label for this input.";
    else if (input.label.length > L.name) errors[`input-label-${i}`] = `Keep the question within ${L.name} characters.`;
    if (input.type === "enum" && (!input.options?.length || input.options.some(o => !o.trim()))) errors[`input-options-${i}`] = "Enter one nonempty choice per line.";
    else if (input.type === "enum" && (input.options?.length ?? 0) > L.options) errors[`input-options-${i}`] = `Use at most ${L.options} choices.`;
    if (input.default !== undefined && (input.type === "enum" ? !input.options?.includes(String(input.default)) : typeof input.default !== input.type)) errors[`input-default-${i}`] = "The default must match the input type and its choices.";
  });
  const knowledgeIds = new Set<string>();
  document.knowledge.forEach((source, i) => {
    if (knowledgeIds.has(source.id)) errors[`source-title-${i}`] = "Knowledge IDs must be unique.";
    knowledgeIds.add(source.id);
    if (source.required_check && !source.required_check.applicability.trim()) errors[`source-applicability-${i}`] = "Describe the scope and operating system this source must apply to.";
    if (!source.title.trim()) errors[`source-title-${i}`] = "Enter a knowledge source title.";
    else if (source.title.length > L.name) errors[`source-title-${i}`] = `Keep the title within ${L.name} characters.`;
    if (source.reference && source.reference.uri.length > L.uri) errors[`source-uri-${i}`] = `Keep the URI within ${L.uri} characters.`;
    else if (source.reference && /^https?:/.test(source.reference.uri) && !webUriParses(source.reference.uri)) errors[`source-uri-${i}`] = "Enter a complete http:// or https:// address with a host name.";
    else if (source.reference && (!/^(shared:\/\/[^\s]+|project:\/\/[^\s]+\/(memory|files)\/[^\s]+|skill:\/\/[^\s]+|https?:\/\/[^\s]+)$/.test(source.reference.uri) || /[\u0000-\u0020]/.test(source.reference.uri))) errors[`source-uri-${i}`] = "Use shared://, project:// with memory/files, skill://, https:// or http://. Host-local memory references are unavailable to other agents.";
  });
  if (!Object.keys(errors).length && bytes(JSON.stringify(document)) > L.documentBytes) errors.document = "The workflow is larger than 512 KiB. Shorten the instructions or notes.";
  return errors;
}

export function preparationErrors(document: WorkflowDocument, inputs: Record<string, unknown>, questions: { id: string; question: string; answer?: string }[]): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const input of document.inputs) {
    const value = inputs[input.key];
    if (value === undefined) { if (input.required) errors[`run-input-${input.key}`] = `Answer “${input.label}” before reviewing.`; }
    else if ((input.type === "enum" ? typeof value !== "string" || !input.options?.includes(value) : typeof value !== input.type)
      || (input.type === "number" && !Number.isFinite(value)) || (input.required && typeof value === "string" && !value.trim()))
      errors[`run-input-${input.key}`] = `Enter a valid answer for “${input.label}”.`;
  }
  for (const question of questions) if (!question.answer?.trim()) errors[`followup-answer-${question.id}`] = `Answer “${question.question}” before reviewing.`;
  return errors;
}
