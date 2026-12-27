/**
 * Shape checks for answers whose nested fields a console section reads.
 *
 * A section that dereferences `answer.clients.hosts` throws on an answer
 * without `clients`, and from SvelteKit 3 on the error page replaces the whole
 * page. Each check runs in the section's query function instead: an
 * incomplete answer becomes the query's error, and the section shows its own
 * error state. Only the fields a section dereferences are checked; scalar
 * fields it merely prints are not. Import-free at runtime, so `node --test`
 * loads it.
 */
import type { CommunicatorApiState } from "./communicator-api";
import type { DaemonHost } from "./hostDaemons";
import type { ModelDefaultsValue } from "./types";

/** The server answered without a field the console reads. */
export class IncompleteAnswerError extends Error {
  constructor(what: string, field: string) {
    super(`The server's answer for ${what} is missing ${field}.`);
    this.name = "IncompleteAnswerError";
  }
}

type Kind = "object" | "array";

function kindOf(value: unknown): Kind | null {
  if (Array.isArray(value)) return "array";
  return typeof value === "object" && value !== null ? "object" : null;
}

/** Returns `value` once every path names a value of its kind; `""` is the answer itself. */
function expectFields<T>(value: unknown, what: string, fields: Record<string, Kind>): T {
  for (const [path, kind] of Object.entries(fields)) {
    let at: unknown = value;
    for (const part of path ? path.split(".") : []) at = kindOf(at) === "object" ? (at as Record<string, unknown>)[part] : undefined;
    if (kindOf(at) !== kind) throw new IncompleteAnswerError(what, path || "its fields");
  }
  return value as T;
}

/** `GET /admin/topology`. Typed by the caller: the wire type lives in the API tree. */
export const expectTopology = <T>(value: unknown): T =>
  expectFields<T>(value, "the topology", {
    "": "object",
    server: "object",
    counts: "object",
    communicators: "array",
    agents: "array",
    recent_disconnects: "array",
  });

/** `GET|POST /admin/model-tiers`. */
export const expectModelTiers = <T>(value: unknown): T =>
  expectFields<T>(value, "model tiers", { "": "object", levels: "array", models: "array" });

/** `GET|POST /admin/speech-input`; the global row reads the Codex entry. */
export const expectSpeechInput = <T>(value: unknown): T =>
  expectFields<T>(value, "speech input", { "": "object", engines: "object", "engines.codex": "object" });

/** `GET|POST /admin/server-retention`. */
export const expectServerRetention = <T>(value: unknown): T =>
  expectFields<T>(value, "server retention", { "": "object", policy: "object", limits: "object", fixed: "object" });

/** `GET /admin/communicator/api-version`. */
export const expectCommunicatorApi = (value: unknown): CommunicatorApiState =>
  expectFields(value, "the communicator API level", {
    "": "object",
    clients: "object",
    "clients.hosts": "object",
    "clients.communicators": "object",
  });

/** `GET /admin/host-daemons`. */
export const expectDaemonHosts = (value: unknown): { hosts: DaemonHost[] } =>
  expectFields(value, "host daemons", { "": "object", hosts: "array" });

/** `GET|POST /admin/model-defaults/:engine`. */
export const expectModelDefaults = (value: unknown): ModelDefaultsValue =>
  expectFields(value, "model defaults", { "": "object", catalog: "array" });

/** `GET /admin/agent-messaging/search`. */
export const expectSearchPage = <T>(value: unknown): T =>
  expectFields<T>(value, "the message search", { "": "object", results: "array" });

/** `GET /admin/companion/devices`. */
export const expectCompanionDevices = <T>(value: unknown): T =>
  expectFields<T>(value, "companion devices", { "": "object", devices: "array" });

/** `GET /admin/connectors/config`. */
export const expectConnectorConfig = <T>(value: unknown): T =>
  expectFields<T>(value, "connectors", {
    "": "object",
    policy: "object",
    "policy.providers": "object",
    "policy.ceiling": "object",
    "policy.ceiling.categories": "object",
    hosts: "array",
    projects: "array",
    catalog: "array",
  });

/** `GET /admin/connectors/connections`. */
export const expectConnections = <T>(value: unknown): T =>
  expectFields<T>(value, "connected apps", { "": "object", connections: "array" });

/** The message lists of the delivery log and a conversation's transcript. */
export const expectMessages = <T>(value: unknown): T =>
  expectFields<T>(value, "messages", { "": "object", messages: "array" });

/** `GET /admin/skills`. */
export const expectSkills = <T>(value: unknown): T =>
  expectFields<T>(value, "skills", { "": "object", skills: "array" });

/** `GET /admin/claude/:kind`. */
export const expectArtifacts = <T>(value: unknown): T =>
  expectFields<T>(value, "Claude documents", { "": "object", artifacts: "array" });
